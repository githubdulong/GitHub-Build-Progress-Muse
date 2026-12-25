// 构建进度 — 服务端动作（照用户上传的脱敏源码 server/server.js 移植，2026-12-25 时间自查后修正）
// 令牌只存服务端 DB，永不回传前端，只报末 4 位；保存前验证能读自己两个仓库的 Actions
// （第三个官方仓是公开仓库，Fine-grained 令牌勾不了别人名下仓库，读不到时走公开接口兜底）。
//
// 时间语义（2026-12-25 用三个仓库真实数据验证）：
// - run.created_at 是首次触发时间，重跑（run_attempt>1）后不变；
// - run.run_started_at 是本次尝试重新排队的起点，首次尝试时与 created_at 相等；
//   排队/总耗时必须从 run_started_at 算，否则重跑会把间隔几小时也算进排队
//   （实测一条重跑 run：真实排队 9 秒，旧算法算出 14 小时 35 分）。
// - job.started_at 在 job 从未拿到机器时也会有值（≈入队时刻，runner_name 为空、无步骤），
//   这类 job 的整段时间都是排队等待，不是构建；前端据 runner/步骤区分。
// - 被跳过的 job 时间戳不可信（实测 started_at 比 completed_at 还晚 1 秒），不参与计时。

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { eq } from "drizzle-orm";
import * as schema from "./schema";

const TITLE = "构建进度";
const HISTORY_COUNT = 8;
const REPOS = [
  { name: "项目一", owner: "YOUR_GITHUB_USERNAME", repo: "YOUR_REPO_1" },
  { name: "项目二", owner: "YOUR_GITHUB_USERNAME", repo: "YOUR_REPO_2" },
  { name: "项目三（官方仓）", owner: "OTHER_OWNER", repo: "YOUR_REPO_3" },
] as const;

const TOKEN_KEY = "github_token";
const CACHE_KEY = "builds_cache_v3"; // v3: jobs 分组 + attempt + 额度分桶，旧缓存不再兜底

// ---------- GitHub API ----------

type GhResult = {
  ok: boolean;
  status: number;
  remaining: number | null;
  body: Record<string, unknown> | null;
  viaToken: boolean;
};

async function gh(pathname: string, token: string | null): Promise<GhResult> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "build-progress-space",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`https://api.github.com${pathname}`, { headers });
  const remaining = res.headers.get("x-ratelimit-remaining");
  let body: Record<string, unknown> | null = null;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }
  return {
    ok: res.ok,
    status: res.status,
    remaining: remaining == null ? null : Number(remaining),
    body,
    viaToken: !!token,
  };
}

// 带令牌读不到时走无令牌公开接口兜底：404 多为 Fine-grained 令牌没勾这个仓库
// （官方仓就是这种情况），401 为令牌失效/过期。兜底结果标 viaToken=false，
// 额度按令牌桶/公开桶分开记，不混着显示。
async function ghRead(pathname: string, token: string | null): Promise<GhResult> {
  const res = await gh(pathname, token);
  if (token && !res.ok && (res.status === 404 || res.status === 401)) {
    return gh(pathname, null);
  }
  return res;
}

// 剩余额度分桶：令牌 5000/时、公开 60/时，混显示会把 4899 显示成 59。
type Quota = { token: number | null; pub: number | null };
function trackQuota(q: Quota, res: GhResult): void {
  if (res.remaining == null) return;
  if (res.viaToken) q.token = res.remaining;
  else q.pub = res.remaining;
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const arr = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? (v as Record<string, unknown>[]) : [];

// ---------- 步骤中文名 ----------
// 顺序即优先级：Post 收尾最先（"Post Run actions/checkout" 不是拉取代码），
// Verify/Validate 在 Release 前（"Verify release notes" 不是发布），
// test 用词边界（"latest" 里含 test）。
const STEP_ZH: [RegExp, string][] = [
  [/^post /i, "收尾清理"],
  [/^set up job$/i, "准备机器"],
  [/complete job/i, "完成任务"],
  [/checkout/i, "拉取代码"],
  [/cache/i, "恢复缓存"],
  [/upload.*artifact/i, "上传构建产物"],
  [/setup|install/i, "安装环境"],
  // compile/build 在 verify 前："Compile, verify, ... publish" 主体是编译发布，不是校验。
  [/compile|build/i, "编译构建"],
  [/verify|validate/i, "校验"],
  [/\btests?\b/i, "运行测试"],
  [/sign/i, "签名"],
  [/package|archive|zip/i, "打包"],
  [/release|publish|deploy/i, "发布"],
];
const stepZh = (name: string): string =>
  STEP_ZH.find(([re]) => re.test(name))?.[1] ?? "";

// ---------- 数据形状 ----------

const stepSchema = z.object({
  name: z.string(),
  zh: z.string(),
  status: z.string().nullable(),
  conclusion: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
});
type Step = z.infer<typeof stepSchema>;

const jobSchema = z.object({
  name: z.string(),
  status: z.string().nullable(),
  conclusion: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  // runnerName 为空 + 无步骤 = 从未拿到机器，整段时间是排队等待。
  runnerName: z.string().nullable(),
  steps: z.array(stepSchema),
});
type Job = z.infer<typeof jobSchema>;

const runSchema = z.object({
  id: z.number(),
  repoName: z.string(),
  owner: z.string(),
  repo: z.string(),
  workflowName: z.string().nullable(),
  title: z.string().nullable(),
  version: z.string().nullable(),
  commitMessage: z.string(),
  branch: z.string().nullable(),
  event: z.string().nullable(),
  status: z.string().nullable(),
  conclusion: z.string().nullable(),
  // attempt>1 表示重跑过：createdAt 是首次触发，runStartedAt 是本次重新排队起点。
  attempt: z.number(),
  createdAt: z.string().nullable(),
  runStartedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  htmlUrl: z.string().nullable(),
  // jobs 只给卡片主构建带；历史构建展开时才拉（null=还没拉，jobsError=拉失败）。
  jobs: z.array(jobSchema).nullable(),
  jobsError: z.string().nullable(),
});
type Run = z.infer<typeof runSchema>;

const projectSchema = z.object({
  name: z.string(),
  repoIndex: z.number(),
  owner: z.string().nullable(),
  repo: z.string().nullable(),
  error: z.string().nullable(),
  latest: runSchema.nullable(),
  history: z.array(runSchema),
});

const buildsResponse = z.object({
  title: z.string(),
  projects: z.array(projectSchema),
  tokenRemaining: z.number().nullable(),
  publicRemaining: z.number().nullable(),
  fetchedAt: z.string(),
  stale: z.boolean(),
  staleReason: z.string().nullable(),
  tokenSet: z.boolean(),
  error: z.string().nullable(),
});
type Builds = z.infer<typeof buildsResponse>;

function mapJobs(jobs: Record<string, unknown>[]): Job[] {
  return jobs.map((job) => ({
    name: str(job.name) ?? "",
    status: str(job.status),
    conclusion: str(job.conclusion),
    startedAt: str(job.started_at),
    completedAt: str(job.completed_at),
    runnerName: str(job.runner_name),
    steps: arr(job.steps).map((s) => {
      const name = str(s.name) ?? "";
      return {
        name,
        zh: stepZh(name),
        status: str(s.status),
        conclusion: str(s.conclusion),
        startedAt: str(s.started_at),
        completedAt: str(s.completed_at),
      } satisfies Step;
    }),
  }));
}

// 版本号：分支/标签本身是版本号最可信（v0.9.25、1.0.48），其次 run 名/标题/提交信息里的
// x.y.z（主版本限两位数，排除日期和 IP 被误认）。旧算法只看 run.name，
// 有的仓库 workflow 名是 "Build"，永远提取不到。
function extractVersion(
  branch: string | null,
  name: string | null,
  title: string | null,
  commitFirstLine: string,
): string | null {
  const fromBranch = branch?.match(/^v?(\d{1,2}\.\d+\.\d+)$/);
  if (fromBranch?.[1]) return `v${fromBranch[1]}`;
  for (const text of [name, title, commitFirstLine]) {
    const m = text?.match(/\bv?(\d{1,2}\.\d+\.\d+)\b/);
    if (m?.[1]) return `v${m[1]}`;
  }
  return null;
}

function mapRun(run: Record<string, unknown>, repoCfg: (typeof REPOS)[number]): Run {
  const headCommit = (run.head_commit ?? null) as Record<string, unknown> | null;
  const msg = str(headCommit?.message) || str(run.display_title) || str(run.name) || "";
  const commitFirstLine = msg.split("\n")[0] ?? "";
  const branch = str(run.head_branch);
  return {
    id: typeof run.id === "number" ? run.id : 0,
    repoName: repoCfg.name,
    owner: repoCfg.owner,
    repo: repoCfg.repo,
    workflowName: str(run.name),
    title: str(run.display_title) || str(run.name),
    version: extractVersion(branch, str(run.name), str(run.display_title), commitFirstLine),
    commitMessage: commitFirstLine,
    branch,
    event: str(run.event),
    status: str(run.status),
    conclusion: str(run.conclusion),
    attempt: typeof run.run_attempt === "number" ? run.run_attempt : 1,
    createdAt: str(run.created_at),
    runStartedAt: str(run.run_started_at) || str(run.created_at),
    updatedAt: str(run.updated_at),
    htmlUrl: str(run.html_url),
    jobs: null,
    jobsError: null,
  };
}

// ---------- settings 存取 ----------

async function getSetting(ctx: Ctx, key: string): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, key))
    .limit(1);
  return rows[0]?.value ?? null;
}

async function setSetting(ctx: Ctx, key: string, value: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.settings)
    .values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: schema.settings.key,
      set: { value, updatedAt: new Date() },
    });
}

async function deleteSetting(ctx: Ctx, key: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db.delete(schema.settings).where(eq(schema.settings.key, key));
}

async function getToken(ctx: Ctx): Promise<string | null> {
  const token = await getSetting(ctx, TOKEN_KEY);
  return token?.trim() ? token.trim() : null;
}

const isOwner = (ctx: Ctx): boolean => ctx.viewer?.isOwner === true;

// ---------- 拉构建 ----------

async function fetchProject(
  repoIndex: number,
  repoCfg: (typeof REPOS)[number],
  token: string | null,
  quota: Quota,
): Promise<Builds["projects"][number]> {
  // 多拉 2 条：主构建优先选正在进行的（同仓两个 workflow 并行时，
  // 正在跑的不能被更新的已结束构建挤进历史），历史仍保持 8 条。
  const list = await ghRead(
    `/repos/${repoCfg.owner}/${repoCfg.repo}/actions/runs?per_page=${HISTORY_COUNT + 2}`,
    token,
  );
  trackQuota(quota, list);
  if (!list.ok) {
    throw new Error(str(list.body?.message) || `GitHub 返回 ${list.status}`);
  }
  const runs = arr(list.body?.workflow_runs);
  const activeIdx = runs.findIndex((r) => str(r.status) !== "completed");
  const displayIdx = activeIdx >= 0 ? activeIdx : 0;
  const display = runs[displayIdx];
  let latest: Run | null = null;
  if (display) {
    latest = mapRun(display, repoCfg);
    const jobsRes = await ghRead(
      `/repos/${repoCfg.owner}/${repoCfg.repo}/actions/runs/${String(display.id)}/jobs?per_page=100`,
      token,
    );
    trackQuota(quota, jobsRes);
    if (jobsRes.ok) {
      latest.jobs = mapJobs(arr(jobsRes.body?.jobs));
    } else {
      latest.jobsError = str(jobsRes.body?.message) || `拉任务失败（${jobsRes.status}）`;
    }
  }
  const history = runs
    .filter((_, i) => i !== displayIdx)
    .slice(0, HISTORY_COUNT)
    .map((r) => mapRun(r, repoCfg));
  return {
    name: repoCfg.name,
    repoIndex,
    owner: repoCfg.owner,
    repo: repoCfg.repo,
    error: null,
    latest,
    history,
  };
}

async function fetchBuilds(ctx: Ctx): Promise<Builds> {
  const token = await getToken(ctx);
  const quota: Quota = { token: null, pub: null };
  // 单个仓库拉失败只挂自己那张卡，不拖垮整页；全部失败才抛错走缓存兜底。
  const settled = await Promise.allSettled(
    REPOS.map((repoCfg, i) => fetchProject(i, repoCfg, token, quota)),
  );
  const projects: Builds["projects"] = settled.map((s, i) => {
    const repoCfg = REPOS[i] ?? REPOS[0];
    if (s.status === "fulfilled") return s.value;
    const err = s.reason as Error;
    return {
      name: repoCfg.name,
      repoIndex: i,
      owner: repoCfg.owner,
      repo: repoCfg.repo,
      error: err.message || "拉取失败",
      latest: null,
      history: [],
    };
  });
  if (projects.every((p) => p.error)) {
    throw Object.assign(new Error(projects[0]?.error || "GitHub 拉不到"), { quota });
  }
  // 正在进行的排上面，已结束的下沉（同组内保持仓库顺序）
  const active = (p: Builds["projects"][number]) =>
    p.latest && p.latest.status !== "completed" ? 0 : 1;
  projects.sort((a, b) => active(a) - active(b));
  return {
    title: TITLE,
    projects,
    tokenRemaining: quota.token,
    publicRemaining: quota.pub,
    fetchedAt: new Date().toISOString(),
    stale: false,
    staleReason: null,
    tokenSet: !!token,
    error: null,
  };
}

async function verifyToken(token: string): Promise<{ ok: boolean; message?: string }> {
  const me = await gh("/user", token);
  if (!me.ok) return { ok: false, message: "令牌无效或已过期" };
  // 自己两个仓库必须带令牌直读验证：它们也是公开仓库，走公开兜底的话
  // 没勾仓库的令牌也能"验证通过"，之后一直吃 60/时的公开额度。
  for (const r of REPOS.slice(0, 2)) {
    const res = await gh(`/repos/${r.owner}/${r.repo}/actions/runs?per_page=1`, token);
    if (!res.ok) {
      return {
        ok: false,
        message: `令牌读不了 ${r.owner}/${r.repo} 的 Actions（${res.status}），检查仓库选择和 Actions Read-only 权限`,
      };
    }
  }
  // 官方仓勾不了，公开接口能读即可。
  const official = REPOS[2];
  const res = await ghRead(
    `/repos/${official.owner}/${official.repo}/actions/runs?per_page=1`,
    token,
  );
  if (!res.ok) {
    return {
      ok: false,
      message: `读不了 ${official.owner}/${official.repo} 的 Actions（${res.status}）`,
    };
  }
  return { ok: true };
}

// ---------- 动作 ----------

export const Actions = {
  getBuilds: defineAction({
    description:
      "拉三个仓库（项目一、项目二、项目三官方仓）的 GitHub Actions 构建：主构建优先正在进行的，带任务/步骤分组、尝试次数和本次排队起点，历史 8 条，额度按令牌/公开分开报；单个仓库失败只挂该卡，全部失败时返回缓存并标 stale。",
    request: z.object({}),
    response: buildsResponse,
    async handler(ctx): Promise<Builds> {
      try {
        const payload = await fetchBuilds(ctx);
        await setSetting(ctx, CACHE_KEY, JSON.stringify(payload)).catch(() => {});
        return payload;
      } catch (e) {
        const err = e as Error & { quota?: Quota };
        const cached = await getSetting(ctx, CACHE_KEY).catch(() => null);
        if (cached) {
          try {
            const payload = buildsResponse.parse(JSON.parse(cached));
            return {
              ...payload,
              stale: true,
              staleReason: err.message,
              tokenRemaining: err.quota?.token ?? payload.tokenRemaining,
              publicRemaining: err.quota?.pub ?? payload.publicRemaining,
            };
          } catch {
            // 缓存坏了就走下面的报错
          }
        }
        return {
          title: TITLE,
          projects: [],
          tokenRemaining: err.quota?.token ?? null,
          publicRemaining: err.quota?.pub ?? null,
          fetchedAt: new Date().toISOString(),
          stale: false,
          staleReason: null,
          tokenSet: !!(await getToken(ctx).catch(() => null)),
          error: err.message,
        };
      }
    },
  }),

  getRunSteps: defineAction({
    description:
      "拉某次历史构建的任务与步骤（展开历史时才调用），按 job 分组并带 runner 信息以区分排队等待和真构建；repoIndex 0=项目一、1=项目二、2=项目三（官方仓）。",
    request: z.object({
      repoIndex: z.number().int().min(0).max(2),
      runId: z.number().int().positive(),
    }),
    response: z.object({
      jobs: z.array(jobSchema),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const repoCfg = REPOS[args.repoIndex];
      if (!repoCfg) return { jobs: [], error: "参数不对" };
      const jobsRes = await ghRead(
        `/repos/${repoCfg.owner}/${repoCfg.repo}/actions/runs/${args.runId}/jobs?per_page=100`,
        await getToken(ctx),
      );
      if (!jobsRes.ok) {
        return {
          jobs: [],
          error: str(jobsRes.body?.message) || "拉步骤失败",
        };
      }
      return { jobs: mapJobs(arr(jobsRes.body?.jobs)), error: null };
    },
  }),

  getTokenStatus: defineAction({
    description: "查有没有已存的 GitHub 只读令牌、是否有效、末 4 位（仅 owner，永不回传令牌本身）。",
    request: z.object({}),
    response: z.object({
      set: z.boolean(),
      valid: z.boolean(),
      last4: z.string().nullable(),
      isOwner: z.boolean(),
    }),
    async handler(ctx) {
      if (!isOwner(ctx)) return { set: false, valid: false, last4: null, isOwner: false };
      const token = await getToken(ctx);
      if (!token) return { set: false, valid: false, last4: null, isOwner: true };
      const check = await gh("/rate_limit", token).catch(() => null);
      return {
        set: true,
        valid: !!(check && check.ok),
        last4: token.slice(-4),
        isOwner: true,
      };
    },
  }),

  setToken: defineAction({
    description:
      "保存 GitHub 只读令牌（仅 owner）：先验证令牌有效且带令牌能读自己两个仓库的 Actions（官方仓公开接口兜底），验证通过才存服务端，永不回显。",
    request: z.object({ token: z.string().trim().min(10).max(500) }),
    response: z.object({
      ok: z.boolean(),
      last4: z.string().nullable(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, last4: null, error: "只有空间主人能设置令牌" };
      const token = args.token.trim();
      const v = await verifyToken(token);
      if (!v.ok) return { ok: false, last4: null, error: v.message ?? "验证失败" };
      await setSetting(ctx, TOKEN_KEY, token);
      await deleteSetting(ctx, CACHE_KEY).catch(() => {});
      ctx.invalidateQueries();
      return { ok: true, last4: token.slice(-4), error: null };
    },
  }),

  clearToken: defineAction({
    description: "删掉已存的 GitHub 令牌（仅 owner），回落公开 API。",
    request: z.object({}),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx) {
      if (!isOwner(ctx)) return { ok: false, error: "只有空间主人能清除令牌" };
      await deleteSetting(ctx, TOKEN_KEY);
      await deleteSetting(ctx, CACHE_KEY).catch(() => {});
      ctx.invalidateQueries();
      return { ok: true, error: null };
    },
  }),
} satisfies ActionsModule;
