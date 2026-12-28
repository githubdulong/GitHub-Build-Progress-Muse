// 项目构建进度 — 只读监控 GitHub Actions 与 Codemagic 全部项目构建。
// 按用户上传脱敏源码（README + 复刻说明）移植到全栈空间，并自查修复原包问题：
// - GitHub 仓库分页不再封顶 3 页（原包 300 个仓库后静默截断）；
// - Codemagic 应用/团队按 page 分页、团队构建按 cursor 分页（原包只拉第一页，
//   构建多的账号会漏项目/漏历史），并合并各团队应用（/user/apps 可能只含个人应用）；
// - 令牌验证不止 /user：GitHub 还验仓库列表与 Actions 读取权限，避免
//   没给 Actions 权限的令牌"保存成功"后只看到空列表；
// - 单仓库/单团队失败不再静默吞掉，汇总成 warning 显示；全部失败才报错，
//   且有缓存时返回缓存并标 stale（原包无缓存兜底）；
// - 主构建优先正在进行的（同项目旧构建还在跑、新构建已结束时不藏起在跑的）；
// - waiting 显示「等待批准」、action_required 显示「需要批准」，不混成排队/已结束；
// - 排队与构建耗时拆分（job runner/步骤判定是否拿到机器，沿用上一版实测口径）；
// - 服务端缓存约 20 秒 + 并发去重，手动刷新可绕过（3 秒内防连点）；
// - 令牌与界面偏好（平台分页/自动刷新间隔）存服务端 DB，不靠浏览器缓存；
//   GitHub 令牌沿用旧版键 github_token，用户已填令牌不丢。
// 只发 GET 到两个平台，永不触发、永不取消构建。令牌永不回传前端，只报末 4 位。

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { eq } from "drizzle-orm";
import * as schema from "./schema";

const TITLE = "项目构建进度";
const HISTORY_COUNT = 8;
const CACHE_MS = 20_000;
const FORCE_MIN_MS = 3_000;
const DEADLINE_MS = 28_000;

const GH_TOKEN_KEY = "github_token"; // 沿用旧版，用户已填令牌保留
const CM_TOKEN_KEY = "codemagic_token";
const PREFS_KEY = "ui_prefs_v1";
const CACHE_KEYS = { github: "builds_cache_gh_v6", codemagic: "builds_cache_cm_v6" } as const;

type Platform = "github" | "codemagic";
type Phase = "queued" | "building" | "success" | "failed" | "cancelled" | "other";
const isActive = (p: Phase) => p === "queued" || p === "building";

// ---------- 数据形状 ----------

const phaseSchema = z.enum(["queued", "building", "success", "failed", "cancelled", "other"]);

const stepSchema = z.object({
  name: z.string(),
  phase: phaseSchema,
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
});
type Step = z.infer<typeof stepSchema>;

const buildSchema = z.object({
  id: z.string(),
  title: z.string(),
  workflow: z.string(),
  branch: z.string(),
  phase: phaseSchema,
  phaseLabel: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  url: z.string(),
  attempt: z.number().nullable(),
  event: z.string().nullable(),
  queueSec: z.number().nullable(),
  buildSec: z.number().nullable(),
});
type Build = z.infer<typeof buildSchema>;

const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  fullName: z.string(),
  url: z.string(),
  latest: buildSchema,
  history: z.array(buildSchema),
  steps: z.array(stepSchema).nullable(),
  stepsError: z.string().nullable(),
  queueSec: z.number().nullable(),
  buildSec: z.number().nullable(),
  newerFinished: z.boolean(),
  // 图标三级回退：项目图标 > 仓库用户头像 > 平台标志（前端画）。前两级是
  // 服务端下载存 blobs 后的自有地址，拿不到为 null。
  iconUrl: z.string().nullable(),
  ownerAvatarUrl: z.string().nullable(),
});
type Project = z.infer<typeof projectSchema>;

const platformSchema = z.object({
  state: z.enum(["ok", "no-token", "error"]),
  error: z.string().nullable(),
  warning: z.string().nullable(),
  projects: z.array(projectSchema),
  fetchedAt: z.string().nullable(),
  stale: z.boolean(),
  quotaRemaining: z.number().nullable(),
  truncated: z.boolean(),
});
type PlatformData = z.infer<typeof platformSchema>;

const tokenStateSchema = z.object({
  configured: z.boolean(),
  last4: z.string().nullable(),
});

const overviewResponse = z.object({
  title: z.string(),
  isOwner: z.boolean(),
  fetchedAt: z.string(),
  github: platformSchema,
  codemagic: platformSchema,
  tokens: z.object({ github: tokenStateSchema, codemagic: tokenStateSchema }),
  prefs: z.object({
    tab: z.enum(["github", "codemagic"]),
    intervalSec: z.number(),
  }),
});
type Overview = z.infer<typeof overviewResponse>;

const emptyPlatform = (state: PlatformData["state"], error: string | null = null): PlatformData => ({
  state,
  error,
  warning: null,
  projects: [],
  fetchedAt: null,
  stale: false,
  quotaRemaining: null,
  truncated: false,
});

// ---------- settings 存取 ----------

async function getSetting(ctx: Ctx, key: string): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.settings).where(eq(schema.settings.key, key)).limit(1);
  return rows[0]?.value ?? null;
}
async function setSetting(ctx: Ctx, key: string, value: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.settings)
    .values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: new Date() } });
}
async function deleteSetting(ctx: Ctx, key: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db.delete(schema.settings).where(eq(schema.settings.key, key));
}
const isOwner = (ctx: Ctx): boolean => ctx.viewer?.isOwner === true;

async function getToken(ctx: Ctx, platform: Platform): Promise<string | null> {
  const t = await getSetting(ctx, platform === "github" ? GH_TOKEN_KEY : CM_TOKEN_KEY);
  return t?.trim() ? t.trim() : null;
}

type Prefs = Overview["prefs"];
async function getPrefs(ctx: Ctx): Promise<Prefs> {
  const raw = await getSetting(ctx, PREFS_KEY).catch(() => null);
  if (raw) {
    try {
      const p = JSON.parse(raw) as Partial<Prefs>;
      return {
        tab: p.tab === "codemagic" ? "codemagic" : "github",
        intervalSec: [0, 15, 30, 60].includes(p.intervalSec ?? -1) ? (p.intervalSec as number) : 30,
      };
    } catch {
      // 坏数据走默认
    }
  }
  return { tab: "github", intervalSec: 30 };
}

// ---------- HTTP ----------

class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function getJSON(
  url: string,
  headers: Record<string, string>,
): Promise<{ data: unknown; remaining: number | null }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12_000);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "build-progress-space", ...headers },
      signal: ctrl.signal,
    });
  } catch (e) {
    throw new ApiError(0, e instanceof Error && e.name === "AbortError" ? "请求超时" : "网络请求失败");
  } finally {
    clearTimeout(timer);
  }
  const remainingRaw = res.headers.get("x-ratelimit-remaining");
  const remaining = remainingRaw == null ? null : Number(remainingRaw);
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const body = (data ?? {}) as Record<string, unknown>;
    const msg =
      (typeof body.message === "string" && body.message) ||
      (typeof body.error === "string" && body.error) ||
      (typeof body.detail === "string" && body.detail) ||
      text.slice(0, 160) ||
      res.statusText;
    if (res.status === 403 && /rate limit/i.test(String(msg))) {
      throw new ApiError(403, "GitHub 接口额度用完了（限流），等一会儿再刷新");
    }
    if (res.status === 401) throw new ApiError(401, `令牌无效或已过期（${msg}）`);
    throw new ApiError(res.status, `${res.status} ${msg}`);
  }
  return { data, remaining: remaining == null || Number.isNaN(remaining) ? null : remaining };
}

const GH = "https://api.github.com";
const CM = "https://codemagic.io/api/v3";
const ghHeaders = (token: string) => ({
  Authorization: `Bearer ${token}`,
  "X-GitHub-Api-Version": "2022-11-28",
});
const cmHeaders = (token: string) => ({ "x-auth-token": token });

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};
const arr = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
const parseTime = (iso: string | null): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};

const safeUrl = (v: unknown): string => {
  const u = str(v);
  return u && /^https:\/\//i.test(u) ? u : "";
};

// ---------- 项目图标（项目图标 > 仓库用户头像 > 平台标志） ----------
// GitHub 仓库没有官方「项目图标」字段：扫默认分支文件树，按文件名/路径打分
// 挑最像应用图标的图片（assets/icon.png、AppIcon.appiconset、ic_launcher
// 等，截图/徽章/横幅类排除），挑不到用仓库 owner 头像，再没有前端画
// GitHub 标志。图片字节下载存 ctx.blobs（私有仓库也能读、不直链远程图）；
// 解析结果按仓库 pushed_at 缓存在 settings，仓库没新推送不重复扫树。
// Codemagic 同理：应用自带图标字段优先，其次其 GitHub 仓库 owner 头像。

const ICON_CACHE_KEYS = {
  github: "project_icons_gh_v1",
  codemagic: "project_icons_cm_v1",
} as const;
const ICON_MAX_BYTES = 2_000_000;
const ICON_CACHE_TTL_MS = 30 * 24 * 3600_000;

type IconCacheEntry = { sig: string; blobKey: string | null; checkedAt: number };
type IconCache = Record<string, IconCacheEntry>;

async function loadIconCache(ctx: Ctx, platform: Platform): Promise<IconCache> {
  const raw = await getSetting(ctx, ICON_CACHE_KEYS[platform]).catch(() => null);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as IconCache) : {};
  } catch {
    return {};
  }
}

async function saveIconCache(ctx: Ctx, platform: Platform, cache: IconCache): Promise<void> {
  const cutoff = Date.now() - 90 * 24 * 3600_000;
  const pruned: IconCache = {};
  for (const [k, v] of Object.entries(cache)) {
    if (v && typeof v.checkedAt === "number" && v.checkedAt > cutoff) pruned[k] = v;
  }
  await setSetting(ctx, ICON_CACHE_KEYS[platform], JSON.stringify(pruned)).catch(() => {});
}

const iconCacheHit = (cache: IconCache, id: string, sig: string): IconCacheEntry | null => {
  const e = cache[id];
  return e && e.sig === sig && Date.now() - e.checkedAt < ICON_CACHE_TTL_MS ? e : null;
};

const fnv = (s: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
};

const EXT_CONTENT_TYPE: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
};
const extContentType = (path: string): string =>
  EXT_CONTENT_TYPE[path.split(".").pop()?.toLowerCase() ?? ""] ?? "";

async function downloadImage(
  url: string,
  headers: Record<string, string>,
  fallbackType: string,
): Promise<{ bytes: ArrayBuffer; contentType: string } | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "build-progress-space", ...headers },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    if (Number(res.headers.get("content-length") ?? 0) > ICON_MAX_BYTES) return null;
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > ICON_MAX_BYTES) return null;
    const ct = (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    const contentType = ct.startsWith("image/") ? ct : fallbackType;
    if (!contentType.startsWith("image/")) return null;
    return { bytes, contentType };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function storeIcon(
  ctx: Ctx,
  cache: IconCache,
  cacheId: string,
  sig: string,
  blobKey: string,
  img: { bytes: ArrayBuffer; contentType: string },
): Promise<string> {
  await ctx.blobs.put(blobKey, img.bytes, { contentType: img.contentType });
  cache[cacheId] = { sig, blobKey, checkedAt: Date.now() };
  return ctx.blobs.getUrl(blobKey);
}

// 文件树里挑项目图标：文件名先过关（icon/logo/appicon 类），再按路径、
// 尺寸提示、格式打分；截图/徽章/横幅等一律排除。分数不够视为没有图标，
// 回退 owner 头像，好过把截图当图标显示。
type TreeEntry = { path: string; size: number };

function iconScore({ path, size }: TreeEntry): number {
  const lower = path.toLowerCase();
  const base = lower.split("/").pop() ?? "";
  const m = base.match(/^(.+)\.(png|jpe?g|webp|gif|svg|ico)$/);
  if (!m || size <= 0 || size > ICON_MAX_BYTES) return -1;
  const name = m[1] ?? "";
  const ext = m[2] ?? "";
  const bad = [
    "screenshot", "banner", "preview", "badge", "shield", "demo", "sample",
    "example", "test", "fixture", "mock", "placeholder", "sponsor", "donate",
    "wechat", "alipay", "social", "og-image", "opengraph", "open-graph",
    "cover", "hero", "wallpaper", "background", "qrcode", "qr-code",
    "star-history", "contributor",
  ];
  if (bad.some((w) => lower.includes(w))) return -1;
  let score = 0;
  if (/^(app[-_]?icon|icon|logo|ic_launcher|launcher[-_]?icon)([-_@]?\d{2,4}(x\d{2,4})?|@\dx)?$/.test(name)) {
    score += 60;
  } else if (/(^|[-_])(app[-_]?icon|icon|logo)([-_]|$)/.test(name)) {
    score += 40;
  } else if (name.includes("appicon") || name.includes("icon") || name.includes("logo")) {
    score += 25;
  } else if (name === "favicon") {
    score += 10;
  } else {
    return -1;
  }
  if (/(dark|white|black|mono)/.test(name)) score -= 5;
  const depth = lower.split("/").length - 1;
  if (depth === 0) score += 15;
  else if (/^(assets|resources|resource|icon|icons|images|img|public|static|\.github)\//.test(lower)) score += 12;
  if (lower.includes("appicon.appiconset")) score += 25;
  if (lower.includes("mipmap-xxxhdpi") || lower.includes("mipmap-xxhdpi")) score += 15;
  if (lower.includes("xcassets")) score += 8;
  score -= Math.min(depth * 2, 12);
  const dim = name.match(/(\d{2,4})(?:x\d{2,4})?$/);
  if (dim) {
    const d = Number(dim[1]);
    if (d >= 180) score += 10;
    else if (d <= 64) score -= 15;
  }
  if (ext === "png" || ext === "webp") score += 5;
  if (ext === "svg") score += 3;
  if (ext === "ico") score -= 10;
  if (size < 1024) score -= 10;
  if (size > 1_000_000) score -= 10;
  return score;
}

function pickIconPath(entries: TreeEntry[]): TreeEntry | null {
  let best: TreeEntry | null = null;
  let bestScore = 39; // 至少 40 分才算项目图标
  for (const e of entries) {
    const s = iconScore(e);
    if (s > bestScore) {
      bestScore = s;
      best = e;
    }
  }
  return best;
}

// owner 头像：缓存命中直接用；下载失败不缓存负结果，下次刷新再试。
async function resolveOwnerAvatar(
  ctx: Ctx,
  cache: IconCache,
  login: string,
  avatarSig: string,
  downloadUrl: string,
): Promise<{ url: string | null; dirty: boolean }> {
  const id = `owner:${login}`;
  const hit = iconCacheHit(cache, id, avatarSig);
  if (hit?.blobKey) return { url: await ctx.blobs.getUrl(hit.blobKey), dirty: false };
  const img = await downloadImage(downloadUrl, {}, "image/png");
  if (!img) return { url: null, dirty: false };
  const url = await storeIcon(
    ctx, cache, id, avatarSig,
    `project-icons/owner-${login.replace(/[^\w-]/g, "")}-${fnv(avatarSig)}`,
    img,
  );
  return { url, dirty: true };
}

// ---------- 状态归一 ----------

function ghPhase(status: string | null, conclusion: string | null): { phase: Phase; label: string } {
  if (status === "waiting") return { phase: "queued", label: "等待批准" };
  if (status === "queued" || status === "requested" || status === "pending")
    return { phase: "queued", label: "排队中" };
  if (status === "in_progress") return { phase: "building", label: "构建中" };
  switch (conclusion) {
    case "success":
      return { phase: "success", label: "成功" };
    case "failure":
      return { phase: "failed", label: "失败" };
    case "timed_out":
      return { phase: "failed", label: "超时" };
    case "startup_failure":
      return { phase: "failed", label: "启动失败" };
    case "cancelled":
      return { phase: "cancelled", label: "已取消" };
    case "skipped":
      return { phase: "cancelled", label: "已跳过" };
    case "action_required":
      return { phase: "other", label: "需要批准" };
    case "neutral":
      return { phase: "other", label: "中性完成" };
    case "stale":
      return { phase: "other", label: "已过期" };
    default:
      return { phase: "other", label: "已结束" };
  }
}

function cmPhase(status: unknown): { phase: Phase; label: string } {
  const s = String(status ?? "").toLowerCase();
  if (["queued", "waiting", "preparing"].includes(s)) return { phase: "queued", label: "排队中" };
  if (["building", "initializing", "fetching", "testing", "publishing", "finishing"].includes(s))
    return { phase: "building", label: "构建中" };
  if (["finished", "success", "succeeded"].includes(s)) return { phase: "success", label: "成功" };
  if (["failed", "failure"].includes(s)) return { phase: "failed", label: "失败" };
  if (s === "timeout") return { phase: "failed", label: "超时" };
  if (s === "error") return { phase: "failed", label: "出错" };
  if (["canceled", "cancelled"].includes(s)) return { phase: "cancelled", label: "已取消" };
  if (s === "skipped") return { phase: "cancelled", label: "已跳过" };
  return { phase: "other", label: "已结束" };
}

function pickLatest(history: Build[]): { latest: Build; newerFinished: boolean } {
  const active = history.find((b) => isActive(b.phase));
  const latest = active ?? history[0]!;
  const newerFinished = !!active && history[0] !== active;
  return { latest, newerFinished };
}

function sortProjects(projects: Project[]): Project[] {
  const rank = (p: Project) =>
    p.latest.phase === "building" ? 0 : p.latest.phase === "queued" ? 1 : 2;
  return projects.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (parseTime(b.latest.startedAt) ?? 0) - (parseTime(a.latest.startedAt) ?? 0),
  );
}

// ---------- GitHub ----------

type StepsResult = {
  steps: Step[];
  queueSec: number | null;
  buildSec: number | null;
};

async function ghSteps(
  token: string,
  repoFullName: string,
  runId: string,
  attemptStart: string | null,
  finishedAt: string | null,
  phase: Phase,
): Promise<StepsResult> {
  const { data } = await getJSON(
    `${GH}/repos/${repoFullName}/actions/runs/${runId}/jobs?per_page=100`,
    ghHeaders(token),
  );
  const jobs = arr(rec(data).jobs);
  const steps: Step[] = [];
  for (const job of jobs) {
    for (const st of arr(job.steps)) {
      const { phase: sp } = ghPhase(str(st.status), str(st.conclusion));
      steps.push({
        name: (jobs.length > 1 ? `${str(job.name) ?? "任务"} · ` : "") + (str(st.name) ?? ""),
        phase: sp,
        startedAt: str(st.started_at),
        finishedAt: str(st.completed_at),
      });
    }
  }
  const start = parseTime(attemptStart);
  const ranJobs = jobs.filter((j) => str(j.runner_name) || arr(j.steps).length > 0);
  const firstStart = ranJobs.reduce<number | null>((acc, j) => {
    const t = parseTime(str(j.started_at));
    return t != null && (acc == null || t < acc) ? t : acc;
  }, null);
  const lastEnd = ranJobs.reduce<number | null>((acc, j) => {
    const t = parseTime(str(j.completed_at));
    return t != null && (acc == null || t > acc) ? t : acc;
  }, null);
  let queueSec: number | null = null;
  let buildSec: number | null = null;
  if (start != null) {
    const end = parseTime(finishedAt) ?? lastEnd ?? (isActive(phase) ? Date.now() : null);
    if (firstStart != null) {
      queueSec = Math.max(0, Math.round((firstStart - start) / 1000));
      if (end != null) buildSec = Math.max(0, Math.round((end - firstStart) / 1000));
    } else if (end != null) {
      queueSec = Math.max(0, Math.round((end - start) / 1000));
      buildSec = 0;
    }
  }
  return { steps, queueSec, buildSec };
}

function mapGhRun(r: Record<string, unknown>): Build {
  const { phase, label } = ghPhase(str(r.status), str(r.conclusion));
  const headCommit = rec(r.head_commit);
  const msg = str(headCommit.message) || str(r.display_title) || str(r.name) || "";
  return {
    id: String(typeof r.id === "number" ? r.id : ""),
    title: msg.split("\n")[0] ?? "",
    workflow: str(r.name) ?? "",
    branch: str(r.head_branch) ?? "",
    phase,
    phaseLabel: label,
    startedAt: str(r.run_started_at) || str(r.created_at),
    finishedAt: isActive(phase) ? null : str(r.updated_at),
    url: safeUrl(r.html_url),
    attempt: typeof r.run_attempt === "number" ? r.run_attempt : null,
    event: str(r.event),
    queueSec: null,
    buildSec: null,
  };
}

type GhRepoMeta = { ownerLogin: string; ownerAvatar: string; pushedAt: string; branch: string };

// 给每个项目填 iconUrl / ownerAvatarUrl：缓存命中的先填，缺的在时限内
// 并发解析（扫树挑图标 + 下载存 blobs）；超时的留空，下次刷新继续，
// 期间前端先显示 owner 头像或 GitHub 标志，不挡构建数据。
async function resolveGithubIcons(
  ctx: Ctx,
  token: string,
  projects: Project[],
  meta: Map<string, GhRepoMeta>,
  deadline: number,
): Promise<number | null> {
  const cache = await loadIconCache(ctx, "github");
  let dirty = false;
  let quota: number | null = null;

  const owners = new Map<string, string>();
  for (const p of projects) {
    const m = meta.get(p.fullName);
    if (m?.ownerLogin && m.ownerAvatar) owners.set(m.ownerLogin, m.ownerAvatar);
  }
  const ownerUrl = new Map<string, string>();
  for (const [login, avatar] of owners) {
    if (!/^https:\/\/avatars\.githubusercontent\.com\//.test(avatar)) continue;
    const sep = avatar.includes("?") ? "&" : "?";
    const r = await resolveOwnerAvatar(ctx, cache, login, avatar, `${avatar}${sep}s=128`);
    if (r.url) ownerUrl.set(login, r.url);
    dirty = dirty || r.dirty;
  }

  const misses: Project[] = [];
  for (const p of projects) {
    const m = meta.get(p.fullName);
    p.ownerAvatarUrl = m ? (ownerUrl.get(m.ownerLogin) ?? null) : null;
    if (!m) continue;
    const hit = iconCacheHit(cache, `repo:${p.fullName}`, `${m.pushedAt}|${m.branch}`);
    if (hit) {
      p.iconUrl = hit.blobKey ? await ctx.blobs.getUrl(hit.blobKey) : null;
    } else {
      misses.push(p);
    }
  }

  for (let i = 0; i < misses.length; i += 6) {
    if (Date.now() > deadline) break;
    await Promise.allSettled(
      misses.slice(i, i + 6).map(async (p) => {
        const m = meta.get(p.fullName);
        if (!m) return;
        const sig = `${m.pushedAt}|${m.branch}`;
        const { data, remaining } = await getJSON(
          `${GH}/repos/${p.fullName}/git/trees/${encodeURIComponent(m.branch)}?recursive=1`,
          ghHeaders(token),
        );
        quota = remaining == null ? quota : quota == null ? remaining : Math.min(quota, remaining);
        const entries: TreeEntry[] = arr(rec(data).tree)
          .filter((t) => t.type === "blob")
          .map((t) => ({
            path: str(t.path) ?? "",
            size: typeof t.size === "number" ? t.size : 0,
          }))
          .filter((e) => e.path);
        const candidate = pickIconPath(entries);
        if (!candidate) {
          cache[`repo:${p.fullName}`] = { sig, blobKey: null, checkedAt: Date.now() };
          dirty = true;
          return;
        }
        const pathEnc = candidate.path.split("/").map(encodeURIComponent).join("/");
        const img = await downloadImage(
          `${GH}/repos/${p.fullName}/contents/${pathEnc}?ref=${encodeURIComponent(m.branch)}`,
          { ...ghHeaders(token), Accept: "application/vnd.github.raw+json" },
          extContentType(candidate.path),
        );
        if (!img) return; // 下载失败不缓存，下次刷新重试
        p.iconUrl = await storeIcon(
          ctx, cache, `repo:${p.fullName}`, sig,
          `project-icons/gh-${fnv(p.fullName)}-${fnv(sig + candidate.path)}`,
          img,
        );
        dirty = true;
      }),
    );
  }

  if (dirty) await saveIconCache(ctx, "github", cache);
  return quota;
}

async function fetchGithub(ctx: Ctx, token: string): Promise<PlatformData> {
  const deadline = Date.now() + DEADLINE_MS;
  let quota: number | null = null;
  const repos: Record<string, unknown>[] = [];
  let truncated = false;
  for (let page = 1; page <= 20; page++) {
    const { data, remaining } = await getJSON(
      `${GH}/user/repos?affiliation=owner&sort=pushed&per_page=100&page=${page}`,
      ghHeaders(token),
    );
    quota = remaining == null ? quota : quota == null ? remaining : Math.min(quota, remaining);
    const batch = arr(data);
    repos.push(...batch);
    if (batch.length < 100) break;
    if (page === 20) truncated = true;
  }

  const meta = new Map<string, GhRepoMeta>();
  for (const repo of repos) {
    const fullName = str(repo.full_name) ?? "";
    if (!fullName) continue;
    const owner = rec(repo.owner);
    meta.set(fullName, {
      ownerLogin: str(owner.login) ?? "",
      ownerAvatar: safeUrl(owner.avatar_url),
      pushedAt: str(repo.pushed_at) ?? "",
      branch: str(repo.default_branch) ?? "main",
    });
  }

  const projects: Project[] = [];
  let failures = 0;
  let firstError: string | null = null;
  let skipped = 0;
  for (let i = 0; i < repos.length; i += 8) {
    if (Date.now() > deadline) {
      skipped = repos.length - i;
      break;
    }
    const slice = repos.slice(i, i + 8);
    const results = await Promise.allSettled(
      slice.map(async (repo) => {
        const fullName = str(repo.full_name) ?? "";
        const { data, remaining } = await getJSON(
          `${GH}/repos/${fullName}/actions/runs?per_page=${HISTORY_COUNT}`,
          ghHeaders(token),
        );
        quota = remaining == null ? quota : quota == null ? remaining : Math.min(quota, remaining);
        const runs = arr(rec(data).workflow_runs);
        if (!runs.length) return null;
        const history = runs.map(mapGhRun);
        const { latest, newerFinished } = pickLatest(history);
        return {
          id: fullName,
          name: str(repo.name) ?? fullName,
          fullName,
          url: safeUrl(repo.html_url),
          latest,
          history,
          steps: null,
          stepsError: null,
          queueSec: null,
          buildSec: null,
          newerFinished,
          iconUrl: null,
          ownerAvatarUrl: null,
        } satisfies Project;
      }),
    );
    for (const r of results) {
      if (r.status === "fulfilled") {
        if (r.value) projects.push(r.value);
      } else {
        failures++;
        if (!firstError) firstError = r.reason instanceof Error ? r.reason.message : "拉取失败";
      }
    }
  }
  if (repos.length > 0 && failures >= repos.length - skipped && projects.length === 0 && failures > 0) {
    throw new ApiError(502, firstError ?? "GitHub 构建拉取失败");
  }

  const activeProjects =
    Date.now() > deadline
      ? []
      : projects.filter((p) => isActive(p.latest.phase)).slice(0, 12);
  for (let i = 0; i < activeProjects.length; i += 6) {
    await Promise.allSettled(
      activeProjects.slice(i, i + 6).map(async (p) => {
        try {
          const r = await ghSteps(
            token,
            p.fullName,
            p.latest.id,
            p.latest.startedAt,
            p.latest.finishedAt,
            p.latest.phase,
          );
          p.steps = r.steps;
          p.queueSec = r.queueSec;
          p.buildSec = r.buildSec;
        } catch (e) {
          p.stepsError = e instanceof Error ? e.message : "步骤拉取失败";
        }
      }),
    );
  }

  const iconQuota = await resolveGithubIcons(ctx, token, projects, meta, deadline).catch(
    () => null,
  );
  quota =
    iconQuota == null ? quota : quota == null ? iconQuota : Math.min(quota, iconQuota);

  const warnings: string[] = [];
  if (failures > 0)
    warnings.push(`有 ${failures} 个仓库拉取失败（${firstError}），其余正常显示`);
  if (skipped > 0) warnings.push(`仓库太多，本次有 ${skipped} 个没来得及查，下次刷新继续`);
  if (truncated) warnings.push("仓库超过 2000 个，只显示最近推送的 2000 个");
  if (quota != null && quota < 100) warnings.push(`GitHub 接口额度只剩 ${quota} 次，注意刷新频率`);

  return {
    state: "ok",
    error: null,
    warning: warnings.length ? warnings.join("；") : null,
    projects: sortProjects(projects),
    fetchedAt: new Date().toISOString(),
    stale: false,
    quotaRemaining: quota,
    truncated,
  };
}

// ---------- Codemagic ----------

const pick = (obj: Record<string, unknown>, ...keys: string[]): unknown => {
  for (const k of keys) if (obj[k] != null) return obj[k];
  return null;
};
const asArray = (data: unknown): Record<string, unknown>[] => {
  if (Array.isArray(data)) return data as Record<string, unknown>[];
  const d = rec(data);
  for (const k of ["data", "items", "builds", "applications", "apps", "teams"]) {
    if (Array.isArray(d[k])) return d[k] as Record<string, unknown>[];
  }
  return [];
};

async function cmPagedList(token: string, path: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= 10; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const { data } = await getJSON(`${CM}${path}${sep}page_size=100&page=${page}`, cmHeaders(token));
    const batch = asArray(data);
    let added = 0;
    for (const item of batch) {
      const id = String(pick(item, "id", "_id") ?? "");
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      out.push(item);
      added++;
    }
    const totalPages = rec(data).total_pages;
    if (batch.length < 100 || added === 0) break;
    if (typeof totalPages === "number" && page >= totalPages) break;
  }
  return out;
}

function mapCmBuild(b: Record<string, unknown>): Build & { appId: string } {
  const workflowObj = rec(b.workflow);
  const workflow =
    str(workflowObj.name) || str(b.workflow) || str(b.workflowId) || str(b.workflow_id) || "";
  const commit = rec(b.commit);
  const commitMsg = str(commit.message);
  const branch = str(b.branch) || str(b.tag) || "";
  const { phase, label } = cmPhase(b.status);
  const createdAt = str(pick(b, "created_at", "createdAt"));
  const startedAt = str(pick(b, "started_at", "startedAt"));
  const finishedRaw = str(pick(b, "finished_at", "finishedAt"));
  const cT = parseTime(createdAt);
  const sT = parseTime(startedAt);
  const fT = parseTime(finishedRaw);
  const queueSec =
    cT != null && sT != null
      ? Math.max(0, Math.round((sT - cT) / 1000))
      : cT != null && phase === "queued"
        ? Math.max(0, Math.round((Date.now() - cT) / 1000))
        : null;
  const buildSec =
    sT != null
      ? Math.max(0, Math.round(((fT ?? (isActive(phase) ? Date.now() : sT)) - sT) / 1000))
      : phase === "queued"
        ? 0
        : null;
  return {
    id: String(pick(b, "id", "_id") ?? ""),
    title: (commitMsg ? commitMsg.split("\n")[0] : null) || workflow || branch || "构建",
    workflow,
    branch,
    phase,
    phaseLabel: label,
    startedAt: createdAt || startedAt,
    finishedAt: isActive(phase) ? null : str(pick(b, "finished_at", "finishedAt")),
    url: safeUrl(b.url),
    attempt: null,
    event: null,
    queueSec,
    buildSec,
    appId: String(pick(b, "app_id", "appId") ?? ""),
  };
}

async function cmSteps(token: string, buildId: string): Promise<Step[]> {
  const actions = await cmPagedList(token, `/builds/${encodeURIComponent(buildId)}/actions`);
  return actions.map((a) => ({
    name: str(a.name) || str(a.type) || "步骤",
    phase: cmPhase(a.status).phase,
    startedAt: str(pick(a, "started_at", "startedAt")),
    finishedAt: str(pick(a, "finished_at", "finishedAt")),
  }));
}

// Codemagic 图标：应用自带图标字段优先，其次其 GitHub 仓库 owner 头像，
// 都没有前端画平台标志。下载失败不缓存负结果，下次刷新重试。
async function resolveCodemagicIcons(
  ctx: Ctx,
  projects: Project[],
  meta: Map<string, { iconRaw: string; repoOwner: string }>,
  deadline: number,
): Promise<void> {
  const cache = await loadIconCache(ctx, "codemagic");
  let dirty = false;
  for (const p of projects) {
    if (Date.now() > deadline) break;
    const m = meta.get(p.id);
    if (!m) continue;
    if (m.iconRaw) {
      const hit = iconCacheHit(cache, `app:${p.id}`, m.iconRaw);
      if (hit?.blobKey) {
        p.iconUrl = await ctx.blobs.getUrl(hit.blobKey);
      } else {
        const img = await downloadImage(m.iconRaw, {}, extContentType(m.iconRaw.split("?")[0] ?? ""));
        if (img) {
          p.iconUrl = await storeIcon(
            ctx, cache, `app:${p.id}`, m.iconRaw,
            `project-icons/cm-${fnv(p.id)}-${fnv(m.iconRaw)}`,
            img,
          );
          dirty = true;
        }
      }
    }
    if (!p.iconUrl && m.repoOwner) {
      const sig = `https://github.com/${m.repoOwner}.png`;
      const r = await resolveOwnerAvatar(ctx, cache, m.repoOwner, sig, `${sig}?size=128`);
      p.ownerAvatarUrl = r.url;
      dirty = dirty || r.dirty;
    }
  }
  if (dirty) await saveIconCache(ctx, "codemagic", cache);
}

async function fetchCodemagic(ctx: Ctx, token: string): Promise<PlatformData> {
  const deadline = Date.now() + DEADLINE_MS;
  const warnings: string[] = [];
  const appsById = new Map<
    string,
    {
      id: string;
      name: string;
      lastBuildId: string | null;
      history: Build[];
      iconRaw: string;
      repoOwner: string;
    }
  >();
  const addApps = (apps: Record<string, unknown>[]) => {
    for (const a of apps) {
      if (a.archived === true) continue;
      const id = String(pick(a, "id", "_id") ?? "");
      if (!id || appsById.has(id)) continue;
      const lb = pick(a, "last_build_id", "lastBuildId");
      const repoHtml = safeUrl(pick(rec(a.repository), "htmlUrl", "html_url"));
      const ghOwner = repoHtml.match(/github\.com\/([\w-]+)\//)?.[1] ?? "";
      appsById.set(id, {
        id,
        name: str(a.name) || str(a.appName) || "未命名应用",
        lastBuildId: lb == null ? null : String(lb),
        history: [],
        iconRaw: safeUrl(pick(a, "iconUrl", "icon_url", "appIconUrl", "app_icon_url", "icon")),
        repoOwner: ghOwner,
      });
    }
  };

  addApps(await cmPagedList(token, "/user/apps"));

  let teams: Record<string, unknown>[] = [];
  try {
    teams = await cmPagedList(token, "/user/teams");
  } catch (e) {
    warnings.push(`团队列表拉取失败（${e instanceof Error ? e.message : "未知错误"}），只显示个人应用`);
  }

  await Promise.allSettled(
    teams.map(async (team) => {
      const teamId = pick(team, "id", "_id");
      if (teamId == null) return;
      try {
        addApps(await cmPagedList(token, `/teams/${encodeURIComponent(String(teamId))}/apps`));
      } catch {
        // 单个团队应用拉不到不挡其他
      }
    }),
  );

  let teamFailures = 0;
  let firstTeamError: string | null = null;
  for (const team of teams) {
    const teamId = pick(team, "id", "_id");
    if (teamId == null) continue;
    try {
      let cursor: string | null = null;
      for (let page = 0; page < 10; page++) {
        const qs = cursor ? `page_size=100&cursor=${encodeURIComponent(cursor)}` : "page_size=100";
        const { data } = await getJSON(
          `${CM}/teams/${encodeURIComponent(String(teamId))}/builds?${qs}`,
          cmHeaders(token),
        );
        const batch = asArray(data);
        for (const raw of batch) {
          const b = mapCmBuild(raw);
          const app = appsById.get(b.appId);
          if (app && b.id && !app.history.some((h) => h.id === b.id)) {
            const { appId: _appId, ...build } = b;
            app.history.push(build);
          }
        }
        const nextCursor = rec(data).cursor;
        cursor = typeof nextCursor === "string" || typeof nextCursor === "number" ? String(nextCursor) : null;
        if (!cursor || batch.length < 100) break;
        if ([...appsById.values()].every((a) => a.history.length >= HISTORY_COUNT)) break;
      }
    } catch (e) {
      teamFailures++;
      if (!firstTeamError) firstTeamError = e instanceof Error ? e.message : "拉取失败";
    }
  }
  if (teams.length > 0 && teamFailures === teams.length && appsById.size > 0) {
    warnings.push(`团队构建拉取失败（${firstTeamError}），只显示每个应用最近一次构建`);
  } else if (teamFailures > 0) {
    warnings.push(`有 ${teamFailures} 个团队的构建拉取失败（${firstTeamError}），其余正常显示`);
  }

  await Promise.allSettled(
    [...appsById.values()]
      .filter((a) => a.history.length === 0 && a.lastBuildId)
      .map(async (a) => {
        const { data } = await getJSON(
          `${CM}/builds/${encodeURIComponent(a.lastBuildId!)}`,
          cmHeaders(token),
        );
        const b = mapCmBuild(rec(data));
        if (b.id) {
          const { appId: _appId, ...build } = b;
          a.history.push(build);
        }
      }),
  );

  const projects: Project[] = [...appsById.values()]
    .filter((a) => a.history.length > 0)
    .map((a) => {
      const history = a.history
        .sort((x, y) => (parseTime(y.startedAt) ?? 0) - (parseTime(x.startedAt) ?? 0))
        .slice(0, HISTORY_COUNT);
      const { latest, newerFinished } = pickLatest(history);
      return {
        id: a.id,
        name: a.name,
        fullName: a.name,
        url: "",
        latest,
        history,
        steps: null,
        stepsError: null,
        queueSec: null,
        buildSec: null,
        newerFinished,
        iconUrl: null,
        ownerAvatarUrl: null,
      } satisfies Project;
    });

  await resolveCodemagicIcons(
    ctx,
    projects,
    new Map(
      [...appsById.values()].map((a) => [a.id, { iconRaw: a.iconRaw, repoOwner: a.repoOwner }]),
    ),
    deadline,
  ).catch(() => {});

  const activeProjects = projects.filter((p) => isActive(p.latest.phase)).slice(0, 12);
  for (let i = 0; i < activeProjects.length; i += 6) {
    await Promise.allSettled(
      activeProjects.slice(i, i + 6).map(async (p) => {
        try {
          p.steps = await cmSteps(token, p.latest.id);
        } catch (e) {
          p.stepsError = e instanceof Error ? e.message : "步骤拉取失败";
        }
      }),
    );
  }

  return {
    state: "ok",
    error: null,
    warning: warnings.length ? warnings.join("；") : null,
    projects: sortProjects(projects),
    fetchedAt: new Date().toISOString(),
    stale: false,
    quotaRemaining: null,
    truncated: false,
  };
}

// ---------- 缓存（DB，约 20 秒）+ 并发去重 ----------

const inflight = new Map<string, Promise<PlatformData>>();

async function loadPlatform(ctx: Ctx, platform: Platform, force: boolean): Promise<PlatformData> {
  const token = await getToken(ctx, platform);
  if (!token) return emptyPlatform("no-token");

  const cacheKey = CACHE_KEYS[platform];
  let cached: PlatformData | null = null;
  const raw = await getSetting(ctx, cacheKey).catch(() => null);
  if (raw) {
    try {
      cached = platformSchema.parse(JSON.parse(raw));
    } catch {
      cached = null;
    }
  }
  const cacheAge = cached?.fetchedAt ? Date.now() - (parseTime(cached.fetchedAt) ?? 0) : Infinity;
  if (cached && cacheAge < (force ? FORCE_MIN_MS : CACHE_MS)) return cached;

  const existing = inflight.get(platform);
  if (existing) return existing;

  const task = (async (): Promise<PlatformData> => {
    try {
      const fresh =
        platform === "github" ? await fetchGithub(ctx, token) : await fetchCodemagic(ctx, token);
      // 拉取期间令牌被换掉/清除时，旧结果不写缓存，避免串账号数据。
      if ((await getToken(ctx, platform).catch(() => null)) === token) {
        await setSetting(ctx, cacheKey, JSON.stringify(fresh)).catch(() => {});
      }
      return fresh;
    } catch (e) {
      const message = e instanceof Error ? e.message : "拉取失败";
      if (cached) {
        return { ...cached, stale: true, warning: `刷新失败，显示上次数据：${message}` };
      }
      return emptyPlatform("error", `拉取失败：${message}。令牌可能失效或平台暂时不可用，检查后重试。`);
    } finally {
      inflight.delete(platform);
    }
  })();
  inflight.set(platform, task);
  return task;
}

// ---------- 令牌验证 ----------

async function verifyToken(platform: Platform, token: string): Promise<void> {
  if (platform === "codemagic") {
    await getJSON(`${CM}/user/apps?page_size=1`, cmHeaders(token));
    return;
  }
  await getJSON(`${GH}/user`, ghHeaders(token));
  const { data } = await getJSON(
    `${GH}/user/repos?affiliation=owner&sort=pushed&per_page=1`,
    ghHeaders(token),
  );
  const first = arr(data)[0];
  const fullName = first ? str(first.full_name) : null;
  if (fullName) {
    try {
      await getJSON(`${GH}/repos/${fullName}/actions/runs?per_page=1`, ghHeaders(token));
    } catch (e) {
      if (e instanceof ApiError && /额度|rate limit/i.test(e.message)) throw e;
      if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
        throw new ApiError(
          e.status,
          "令牌读不了仓库的 Actions：创建令牌时仓库范围选「全部仓库」，Actions 权限选 Read-only",
        );
      }
      throw e;
    }
  }
}

// ---------- 动作 ----------

export const Actions = {
  getOverview: defineAction({
    description:
      "拉 GitHub 与 Codemagic 全部项目的构建进度（自动发现账号全部仓库/应用，只显示有构建记录的，正在进行的排最前并预拉步骤，历史最近 8 次）；服务端缓存约 20 秒，force 可绕过。仅空间主人可见项目与令牌状态。",
    request: z.object({ force: z.boolean().optional() }),
    response: overviewResponse,
    async handler(ctx, args): Promise<Overview> {
      const prefs = await getPrefs(ctx);
      if (!isOwner(ctx)) {
        return {
          title: TITLE,
          isOwner: false,
          fetchedAt: new Date().toISOString(),
          github: emptyPlatform("no-token"),
          codemagic: emptyPlatform("no-token"),
          tokens: {
            github: { configured: false, last4: null },
            codemagic: { configured: false, last4: null },
          },
          prefs,
        };
      }
      const [github, codemagic, ghToken, cmToken] = await Promise.all([
        loadPlatform(ctx, "github", args.force === true),
        loadPlatform(ctx, "codemagic", args.force === true),
        getToken(ctx, "github"),
        getToken(ctx, "codemagic"),
      ]);
      return {
        title: TITLE,
        isOwner: true,
        fetchedAt: new Date().toISOString(),
        github,
        codemagic,
        tokens: {
          github: { configured: !!ghToken, last4: ghToken ? ghToken.slice(-4) : null },
          codemagic: { configured: !!cmToken, last4: cmToken ? cmToken.slice(-4) : null },
        },
        prefs,
      };
    },
  }),

  getSteps: defineAction({
    description:
      "拉某个项目最新一次构建的全部步骤（点「全部步骤」时调用）；GitHub 传 fullName（owner/repo）与 runId，Codemagic 传 buildId。只读查询。",
    request: z.object({
      platform: z.enum(["github", "codemagic"]),
      projectId: z.string().min(1).max(200),
      buildId: z.string().min(1).max(100),
      startedAt: z.string().nullable().optional(),
      finishedAt: z.string().nullable().optional(),
      phase: phaseSchema.optional(),
    }),
    response: z.object({
      steps: z.array(stepSchema),
      queueSec: z.number().nullable(),
      buildSec: z.number().nullable(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx))
        return { steps: [], queueSec: null, buildSec: null, error: "只有空间主人能查看" };
      const token = await getToken(ctx, args.platform);
      if (!token) return { steps: [], queueSec: null, buildSec: null, error: "还没有保存令牌" };
      try {
        if (args.platform === "github") {
          const parts = args.projectId.split("/");
          if (
            parts.length !== 2 ||
            parts.some((x) => !/^[\w.-]+$/.test(x) || x === "." || x === "..") ||
            !/^\d+$/.test(args.buildId)
          ) {
            return { steps: [], queueSec: null, buildSec: null, error: "参数不对" };
          }
          const r = await ghSteps(
            token,
            args.projectId,
            args.buildId,
            args.startedAt ?? null,
            args.finishedAt ?? null,
            args.phase ?? "other",
          );
          return { steps: r.steps, queueSec: r.queueSec, buildSec: r.buildSec, error: null };
        }
        if (!/^[\w-]+$/.test(args.buildId)) {
          return { steps: [], queueSec: null, buildSec: null, error: "参数不对" };
        }
        const steps = await cmSteps(token, args.buildId);
        return { steps, queueSec: null, buildSec: null, error: null };
      } catch (e) {
        return {
          steps: [],
          queueSec: null,
          buildSec: null,
          error: e instanceof Error ? e.message : "步骤拉取失败",
        };
      }
    },
  }),

  setToken: defineAction({
    description:
      "保存 GitHub 或 Codemagic 令牌（仅主人）：先验证（GitHub 验账号、仓库列表与 Actions 读取；Codemagic 验应用列表），验证不过不保存；只存服务端，永不回显，只报末 4 位。",
    request: z.object({
      platform: z.enum(["github", "codemagic"]),
      token: z.string().trim().min(10).max(500),
    }),
    response: z.object({
      ok: z.boolean(),
      last4: z.string().nullable(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, last4: null, error: "只有空间主人能设置令牌" };
      const token = args.token.trim();
      try {
        await verifyToken(args.platform, token);
      } catch (e) {
        return {
          ok: false,
          last4: null,
          error: `验证没通过，令牌没有保存。${e instanceof Error ? e.message : "平台返回错误"}`,
        };
      }
      await setSetting(ctx, args.platform === "github" ? GH_TOKEN_KEY : CM_TOKEN_KEY, token);
      await deleteSetting(ctx, CACHE_KEYS[args.platform]).catch(() => {});
      await deleteSetting(ctx, ICON_CACHE_KEYS[args.platform]).catch(() => {});
      ctx.invalidateQueries();
      return { ok: true, last4: token.slice(-4), error: null };
    },
  }),

  clearToken: defineAction({
    description: "清除已保存的 GitHub 或 Codemagic 令牌（仅主人），对应平台回到未接入状态。",
    request: z.object({ platform: z.enum(["github", "codemagic"]) }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, error: "只有空间主人能清除令牌" };
      await deleteSetting(ctx, args.platform === "github" ? GH_TOKEN_KEY : CM_TOKEN_KEY);
      await deleteSetting(ctx, CACHE_KEYS[args.platform]).catch(() => {});
      await deleteSetting(ctx, ICON_CACHE_KEYS[args.platform]).catch(() => {});
      ctx.invalidateQueries();
      return { ok: true, error: null };
    },
  }),

  setPrefs: defineAction({
    description: "保存界面偏好到服务端（仅主人）：上次看的平台分页与自动刷新间隔秒数，跨设备/重开保留。",
    request: z.object({
      tab: z.enum(["github", "codemagic"]).optional(),
      intervalSec: z.number().int().optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false };
      const prefs = await getPrefs(ctx);
      if (args.tab) prefs.tab = args.tab;
      if (args.intervalSec != null && [0, 15, 30, 60].includes(args.intervalSec)) {
        prefs.intervalSec = args.intervalSec;
      }
      await setSetting(ctx, PREFS_KEY, JSON.stringify(prefs));
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
