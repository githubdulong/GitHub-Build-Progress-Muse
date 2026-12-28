// 项目构建进度 — 前端按用户上传脱敏源码 client/app.js 的界面与交互移植，并修复原包问题：
// - 令牌输入框不再被自动刷新重画清掉（原包 renderTokens 每次渲染重建输入框，
//   填令牌填一半被 30 秒刷新清空）；步骤读取失败不再用 alert（宿主里弹不出来），改行内提示可重试；
// - 步骤缓存按构建 id 键，新构建不会串上一次的步骤；失败不缓存空结果；
// - 平台分页记忆与自动刷新间隔存服务端（原包 localStorage），重开/换设备保留；
// - 自动落点只在打开时落一次（原包没手动切过就每次刷新都可能把页面跳走）；
// - 总览计数/徽章把排队和构建分开说清；耗时进行中每秒跳动；
// - 卡片展开是真按钮（键盘可达、aria-expanded），历史行带状态文字与外链。

import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type Overview = ApiResponse<typeof api, "getOverview">;
type Platform = "github" | "codemagic";
type PlatformData = Overview["github"];
type Project = PlatformData["projects"][number];
type Build = Project["latest"];
type Step = NonNullable<Project["steps"]>[number];

const PLATFORM_LABEL: Record<Platform, string> = { github: "GitHub", codemagic: "Codemagic" };
const isActive = (b: Build) => b.phase === "queued" || b.phase === "building";

const EVENT_ZH: Record<string, string> = {
  push: "推送触发",
  workflow_dispatch: "手动触发",
  pull_request: "PR 触发",
  schedule: "定时触发",
  release: "发布触发",
  workflow_run: "工作流触发",
};

const parse = (iso: string | null): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};
const pad = (n: number) => String(n).padStart(2, "0");

function relTime(iso: string | null, now: number): string {
  const t = parse(iso);
  if (t == null) return "";
  const diff = now - t;
  if (diff < 60_000) return "刚刚";
  const m = Math.floor(diff / 60_000);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} 天前`;
  const date = new Date(t);
  const year = date.getFullYear() !== new Date(now).getFullYear() ? `${date.getFullYear()}/` : "";
  return `${year}${date.getMonth() + 1}/${date.getDate()}`;
}

function fmtDurSec(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时 ${m % 60} 分`;
  return `${Math.floor(h / 24)} 天 ${h % 24} 小时`;
}

function buildDurSec(b: Build, now: number): number | null {
  const start = parse(b.startedAt);
  if (start == null) return null;
  const end = parse(b.finishedAt) ?? (isActive(b) ? now : null);
  if (end == null) return null;
  return Math.max(0, (end - start) / 1000);
}

function colorFor(name: string): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + (ch.codePointAt(0) ?? 0)) % 360;
  return `hsl(${h} 62% 42%)`;
}

type StepsState = {
  steps: Step[] | null;
  queueSec: number | null;
  buildSec: number | null;
  error: string | null;
  loading: boolean;
};

export function App() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Platform | null>(null);
  const [intervalSec, setIntervalSec] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [stepsOpen, setStepsOpen] = useState<Set<string>>(new Set());
  const [historyOpen, setHistoryOpen] = useState<Set<string>>(new Set());
  const [stepsData, setStepsData] = useState<Record<string, StepsState>>({});
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const autoLanded = useRef(false);

  const overview = useQuery({
    queryKey: ["overview"],
    queryFn: () => api.getOverview({}),
    refetchInterval: intervalSec == null ? 30_000 : intervalSec > 0 ? intervalSec * 1000 : false,
  });
  const data = overview.data;
  // 服务端记住的自动刷新间隔首次加载后同步进来（之后以用户选择为准）。
  useEffect(() => {
    if (data && intervalSec == null) setIntervalSec(data.prefs.intervalSec);
  }, [data, intervalSec]);
  const effectiveTab: Platform = tab ?? data?.prefs.tab ?? "github";
  const effectiveInterval = intervalSec ?? data?.prefs.intervalSec ?? 30;

  const hasActive = useMemo(
    () =>
      (["github", "codemagic"] as Platform[]).some((p) =>
        (data?.[p].projects ?? []).some((x) => isActive(x.latest)),
      ),
    [data],
  );
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (!hasActive) return;
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasActive]);
  const now = hasActive ? tick : Date.now();

  // 打开时自动落到正在构建的平台，只落一次；之后手动切过或构建状态变化都不跳页。
  useEffect(() => {
    if (!data || autoLanded.current) return;
    autoLanded.current = true;
    const active = (["github", "codemagic"] as Platform[]).find((p) =>
      data[p].projects.some((x) => isActive(x.latest)),
    );
    if (active && active !== (data.prefs.tab ?? "github")) setTab(active);
  }, [data]);

  // 正在进行的卡片记为展开，构建结束变回一行时不突然收起。
  useEffect(() => {
    if (!data) return;
    setExpanded((prev) => {
      let next = prev;
      for (const p of ["github", "codemagic"] as Platform[]) {
        for (const proj of data[p].projects) {
          if (isActive(proj.latest) && !next.has(`${p}:${proj.id}`)) {
            if (next === prev) next = new Set(prev);
            next.add(`${p}:${proj.id}`);
          }
        }
      }
      return next;
    });
  }, [data]);

  const setPrefs = useMutation({
    mutationFn: (args: { tab?: Platform; intervalSec?: number }) => api.setPrefs(args),
    onError: () => {},
  });

  const switchTab = (p: Platform) => {
    setTab(p);
    setPrefs.mutate({ tab: p });
  };

  const manualRefresh = async () => {
    setRefreshError(null);
    try {
      const fresh = await api.getOverview({ force: true });
      queryClient.setQueryData(["overview"], fresh);
    } catch (e) {
      setRefreshError(e instanceof Error ? e.message : "刷新失败");
    }
  };

  const toggleIn = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, key: string) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const loadSteps = async (platform: Platform, project: Project) => {
    const key = `${platform}:${project.id}:${project.latest.id}`;
    setStepsData((prev) => ({
      ...prev,
      [key]: { steps: null, queueSec: null, buildSec: null, error: null, loading: true },
    }));
    try {
      const r = await api.getSteps({
        platform,
        projectId: project.fullName,
        buildId: project.latest.id,
        startedAt: project.latest.startedAt,
        finishedAt: project.latest.finishedAt,
        phase: project.latest.phase,
      });
      setStepsData((prev) => ({
        ...prev,
        [key]: {
          steps: r.error ? null : r.steps,
          queueSec: r.queueSec,
          buildSec: r.buildSec,
          error: r.error,
          loading: false,
        },
      }));
    } catch (e) {
      setStepsData((prev) => ({
        ...prev,
        [key]: {
          steps: null,
          queueSec: null,
          buildSec: null,
          error: e instanceof Error ? e.message : "步骤拉取失败",
          loading: false,
        },
      }));
    }
  };

  const onToggleSteps = (platform: Platform, project: Project) => {
    const key = `${platform}:${project.id}`;
    const opening = !stepsOpen.has(key);
    toggleIn(setStepsOpen, key);
    if (!opening) return;
    const dataKey = `${platform}:${project.id}:${project.latest.id}`;
    const existing = stepsData[dataKey];
    // 预拉步骤（正在进行的）直接用；没预拉或上次失败才拉，失败可重试。
    if (!project.steps && (!existing || existing.error) && !existing?.loading) {
      void loadSteps(platform, project);
    }
  };

  // 总览计数
  const allLatest = (["github", "codemagic"] as Platform[]).flatMap((p) =>
    (data?.[p].projects ?? []).map((x) => ({ build: x.latest, project: x.name, platform: p })),
  );
  const counts = { building: 0, queued: 0, failed: 0, success: 0, cancelled: 0 };
  for (const { build } of allLatest) {
    if (build.phase in counts) counts[build.phase as keyof typeof counts]++;
  }
  const activeList = allLatest.filter(({ build }) => isActive(build));
  const activeNames = activeList
    .slice(0, 3)
    .map(({ project, platform }) => `${project}（${PLATFORM_LABEL[platform]}）`)
    .join("、");
  const overviewSub = overview.isPending
    ? "正在读取…"
    : overview.isError
      ? "读取失败，点右上角刷新重试"
      : data && !data.isOwner
        ? "只有空间主人能看构建进度"
        : activeList.length
          ? `${activeList.length} 个项目正在构建或排队 · ${activeNames}${activeList.length > 3 ? ` 等 ${activeList.length} 个` : ""}`
          : "现在没有正在构建的项目";

  const fetchedTimes = (["github", "codemagic"] as Platform[])
    .map((p) => parse(data?.[p].fetchedAt ?? null))
    .filter((t): t is number => t != null);
  const oldestFetched = fetchedTimes.length ? Math.min(...fetchedTimes) : null;
  const anyStale = (["github", "codemagic"] as Platform[]).some((p) => data?.[p].stale);
  const updatedText =
    oldestFetched != null
      ? `上次更新 ${relTime(new Date(oldestFetched).toISOString(), now)}（${pad(new Date(oldestFetched).getHours())}:${pad(new Date(oldestFetched).getMinutes())}:${pad(new Date(oldestFetched).getSeconds())}）${anyStale ? "，数据可能过期" : ""}`
      : "";

  return (
    <div className="bp">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="pb-safe">
        <section className="overview">
          <div className="overview-top">
            <div>
              <h1>{data?.title || "项目构建进度"}</h1>
              <p className="overview-sub">{overviewSub}</p>
            </div>
            <button
              type="button"
              className={overview.isFetching ? "refresh spinning" : "refresh"}
              aria-label="刷新"
              onClick={() => void manualRefresh()}
            >
              ↻
            </button>
          </div>
          <div className="counts">
            {(
              [
                ["building", "构建中"],
                ["queued", "排队中"],
                ["failed", "失败"],
                ["success", "成功"],
                ["cancelled", "已取消"],
              ] as const
            )
              .filter(([k]) => counts[k] > 0)
              .map(([k, label]) => (
                <span className="count" key={k}>
                  <b>{counts[k]}</b>
                  {label}
                </span>
              ))}
            {allLatest.length === 0 && !overview.isPending && data?.isOwner ? (
              <span className="count">暂无构建记录</span>
            ) : null}
          </div>
          <div className="overview-foot">
            <span>{updatedText}</span>
            <label>
              自动刷新
              <select
                aria-label="自动刷新间隔"
                value={effectiveInterval}
                onChange={(e) => {
                  const sec = Number(e.target.value);
                  setIntervalSec(sec);
                  setPrefs.mutate({ intervalSec: sec });
                }}
              >
                <option value={0}>关</option>
                <option value={15}>15 秒</option>
                <option value={30}>30 秒</option>
                <option value={60}>60 秒</option>
              </select>
            </label>
          </div>
          {refreshError ? <div className="msg err">刷新失败：{refreshError}</div> : null}
        </section>

        <nav className="tabs" role="tablist" aria-label="构建平台" data-active={effectiveTab}>
          {(["github", "codemagic"] as Platform[]).map((p) => {
            const n = (data?.[p].projects ?? []).filter((x) => isActive(x.latest)).length;
            return (
              <button
                key={p}
                type="button"
                role="tab"
                aria-selected={effectiveTab === p}
                onClick={() => switchTab(p)}
              >
                {PLATFORM_LABEL[p]}
                {n > 0 ? <span className="badge">{n} 进行中</span> : null}
              </button>
            );
          })}
          <span className="tab-thumb" aria-hidden="true" />
        </nav>

        <section>
          {overview.isPending ? (
            <>
              <div className="skeleton" />
              <div className="skeleton" />
            </>
          ) : overview.isError ? (
            <div className="notice">
              读取失败：{overview.error instanceof Error ? overview.error.message : "未知错误"}
              <div className="actions">
                <button type="button" onClick={() => void manualRefresh()}>
                  重试
                </button>
              </div>
            </div>
          ) : data && !data.isOwner ? (
            <div className="empty">
              这个空间显示的是空间主人账号下的构建进度，只有主人能看。
            </div>
          ) : data ? (
            <PlatformPanel
              platform={effectiveTab}
              data={data[effectiveTab]}
              now={now}
              expanded={expanded}
              stepsOpen={stepsOpen}
              historyOpen={historyOpen}
              stepsData={stepsData}
              onToggleCard={(key) => toggleIn(setExpanded, key)}
              onToggleSteps={onToggleSteps}
              onToggleHistory={(key) => toggleIn(setHistoryOpen, key)}
              onRetrySteps={(platform, project) => void loadSteps(platform, project)}
            />
          ) : null}
        </section>

        {data?.isOwner ? (
          <section className="token-panel">
            <TokenCard
              platform="github"
              configured={data.tokens.github.configured}
              last4={data.tokens.github.last4}
              onSaved={() => {
                switchTab("github");
                void manualRefresh();
              }}
              onCleared={() => void manualRefresh()}
            />
            <TokenCard
              platform="codemagic"
              configured={data.tokens.codemagic.configured}
              last4={data.tokens.codemagic.last4}
              onSaved={() => {
                switchTab("codemagic");
                void manualRefresh();
              }}
              onCleared={() => void manualRefresh()}
            />
          </section>
        ) : null}
      </main>
    </div>
  );
}

function PlatformPanel({
  platform,
  data,
  now,
  expanded,
  stepsOpen,
  historyOpen,
  stepsData,
  onToggleCard,
  onToggleSteps,
  onToggleHistory,
  onRetrySteps,
}: {
  platform: Platform;
  data: PlatformData;
  now: number;
  expanded: Set<string>;
  stepsOpen: Set<string>;
  historyOpen: Set<string>;
  stepsData: Record<string, StepsState>;
  onToggleCard: (key: string) => void;
  onToggleSteps: (platform: Platform, project: Project) => void;
  onToggleHistory: (key: string) => void;
  onRetrySteps: (platform: Platform, project: Project) => void;
}) {
  const label = PLATFORM_LABEL[platform];
  if (data.state === "error") {
    return <div className="notice">{data.error}</div>;
  }
  if (data.state === "no-token") {
    return (
      <div className="empty">
        还没有接入 {label}。
        <br />
        在下方填入你自己的令牌后，这里会自动显示你账号下全部有构建记录的项目。
      </div>
    );
  }
  const big = data.projects.filter((p) => isActive(p.latest));
  const rest = data.projects.filter((p) => !isActive(p.latest));
  const card = (p: Project, isBig: boolean) => (
    <ProjectCard
      key={p.id}
      platform={platform}
      project={p}
      big={isBig}
      now={now}
      fetchedAt={data.fetchedAt}
      open={isBig || expanded.has(`${platform}:${p.id}`)}
      stepsIsOpen={stepsOpen.has(`${platform}:${p.id}`)}
      historyIsOpen={historyOpen.has(`${platform}:${p.id}`)}
      stepsState={stepsData[`${platform}:${p.id}:${p.latest.id}`]}
      onToggleCard={() => onToggleCard(`${platform}:${p.id}`)}
      onToggleSteps={() => onToggleSteps(platform, p)}
      onToggleHistory={() => onToggleHistory(`${platform}:${p.id}`)}
      onRetrySteps={() => onRetrySteps(platform, p)}
    />
  );
  return (
    <>
      {data.warning ? <div className="notice warn">{data.warning}</div> : null}
      {data.projects.length === 0 ? (
        <div className="empty">
          {label} 账号下暂时没有有构建记录的项目。
          <br />
          没构建过的项目不会显示，第一次构建后会自动出现。
          {platform === "github" ? (
            <>
              <br />
              如果你明明有构建却看不到，多半是令牌只勾了部分仓库：在下方换一个仓库范围选「全部仓库」、Actions 只读的新令牌。
            </>
          ) : null}
        </div>
      ) : (
        <>
          {big.map((p) => card(p, true))}
          {rest.length ? <div className="grid">{rest.map((p) => card(p, false))}</div> : null}
          {platform === "github" ? (
            <p className="msg">
              只自动发现你自己名下、且令牌能读到的仓库；别人名下的协同仓库不显示。少了项目，多半是令牌只勾了部分仓库，换「全部仓库」只读令牌即可。
            </p>
          ) : null}
        </>
      )}
    </>
  );
}

// 图标三级回退：项目图标 > 仓库用户头像 > 平台标志（GitHub 画 Octocat，
// Codemagic 画字母）。图片加载失败自动降到下一级，不留破图。
function ProjectAvatar({ platform, project }: { platform: Platform; project: Project }) {
  const [stage, setStage] = useState(0);
  useEffect(() => {
    setStage(0);
  }, [project.iconUrl, project.ownerAvatarUrl]);
  if (stage === 0 && project.iconUrl) {
    return (
      <img
        className="avatar-img"
        src={project.iconUrl}
        alt=""
        aria-hidden="true"
        onError={() => setStage(1)}
      />
    );
  }
  if (stage <= 1 && project.ownerAvatarUrl) {
    return (
      <img
        className="avatar-img"
        src={project.ownerAvatarUrl}
        alt=""
        aria-hidden="true"
        onError={() => setStage(2)}
      />
    );
  }
  if (platform === "github") {
    return (
      <div className="avatar mark" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="26" height="26" fill="currentColor" aria-hidden="true">
          <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
        </svg>
      </div>
    );
  }
  return (
    <div className="avatar" style={{ background: colorFor(project.name) }} aria-hidden="true">
      {[...project.name][0]?.toUpperCase() || "?"}
    </div>
  );
}

function Dots({ project }: { project: Project }) {
  const recent = project.history.slice(0, 8).reverse();
  if (recent.length < 2) return null;
  const ok = recent.filter((b) => b.phase === "success").length;
  const bad = recent.filter((b) => b.phase === "failed").length;
  return (
    <div
      className="dots-wrap"
      title={`最近 ${recent.length} 次构建：成功 ${ok} 次，失败 ${bad} 次`}
      aria-label={`最近 ${recent.length} 次构建，成功 ${ok} 次，失败 ${bad} 次，左旧右新`}
    >
      <div className="dots" aria-hidden="true">
        {recent.map((b, i) => (
          <span key={`${b.id}-${i}`} className={`dot ${b.phase}`} />
        ))}
      </div>
      <div className="dots-label">最近 {recent.length} 次 · 左旧右新</div>
    </div>
  );
}

function ProjectCard({
  platform,
  project,
  big,
  now,
  fetchedAt,
  open,
  stepsIsOpen,
  historyIsOpen,
  stepsState,
  onToggleCard,
  onToggleSteps,
  onToggleHistory,
  onRetrySteps,
}: {
  platform: Platform;
  project: Project;
  big: boolean;
  now: number;
  fetchedAt: string | null;
  open: boolean;
  stepsIsOpen: boolean;
  historyIsOpen: boolean;
  stepsState: StepsState | undefined;
  onToggleCard: () => void;
  onToggleSteps: () => void;
  onToggleHistory: () => void;
  onRetrySteps: () => void;
}) {
  const b = project.latest;
  const steps = project.steps ?? stepsState?.steps ?? null;
  useEffect(() => {
    if (stepsIsOpen && !steps && !stepsState?.loading && !stepsState?.error && !stepsState?.steps) {
      onRetrySteps();
    }
    // 只在展开状态/构建变化时判断，避免失败后循环重试（error 已挡住）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stepsIsOpen, b.id]);
  const queueSec = project.queueSec ?? stepsState?.queueSec ?? b.queueSec ?? null;
  const buildSec = project.buildSec ?? stepsState?.buildSec ?? b.buildSec ?? null;

  const headInner = (
    <>
      <ProjectAvatar platform={platform} project={project} />
      <div className="card-title">
        <div className="name">{project.name}</div>
        <div className="sub">{b.title || b.workflow || ""}</div>
      </div>
      <Dots project={project} />
      {!big ? (
        <span className="chev" aria-hidden="true">
          ›
        </span>
      ) : null}
    </>
  );

  // 耗时文案：有排队/构建拆分就分开说，进行中的按数据年龄往前推秒数。
  let durText = "";
  const totalSec = buildDurSec(b, now);
  if (queueSec != null && buildSec != null) {
    const ageSec = fetchedAt ? Math.max(0, (now - (parse(fetchedAt) ?? now)) / 1000) : 0;
    const q = b.phase === "queued" ? queueSec + ageSec : queueSec;
    const bs = b.phase === "building" ? buildSec + ageSec : buildSec;
    durText =
      bs > 0
        ? `排队 ${fmtDurSec(q)} · ${isActive(b) ? "已构建" : "构建"} ${fmtDurSec(bs)}`
        : `排队${isActive(b) ? "已用" : ""} ${fmtDurSec(q)}，未拿到机器`;
  } else if (totalSec != null) {
    durText =
      b.phase === "queued"
        ? `排队已用 ${fmtDurSec(totalSec)}`
        : `${isActive(b) ? "已用" : "耗时"} ${fmtDurSec(totalSec)}`;
  }

  const currentStep = steps?.find((s) => s.phase === "building");
  const failedStep = b.phase === "failed" ? steps?.find((s) => s.phase === "failed") : undefined;

  let progress: React.ReactNode = null;
  if (steps && steps.length > 0) {
    const done = steps.filter((s) =>
      ["success", "failed", "cancelled", "other"].includes(s.phase),
    ).length;
    const currentIdx = steps.findIndex((s) => s.phase === "building");
    const pct = Math.round((done / steps.length) * 100);
    const label =
      currentIdx >= 0
        ? `第 ${currentIdx + 1} / 共 ${steps.length} 步`
        : `共 ${steps.length} 步，已完成 ${done} 步`;
    const cls = b.phase === "failed" ? "bad" : done === steps.length ? "done" : "";
    progress = (
      <>
        <div className={`progress ${cls}`} role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
          <i style={{ width: `${pct}%` }} />
        </div>
        <div className="msg">{label}</div>
      </>
    );
  }

  return (
    <article
      className={`card ${isActive(b) ? "active" : ""} ${b.phase === "failed" ? "failed" : ""} ${big ? "" : "row"} ${open ? "open" : ""}`}
    >
      {big ? (
        <div className="card-head">{headInner}</div>
      ) : (
        <button
          type="button"
          className="card-head"
          aria-expanded={open}
          aria-label={`${project.name}，${b.phaseLabel}，${open ? "收起" : "展开"}`}
          onClick={onToggleCard}
        >
          {headInner}
        </button>
      )}
      {open ? (
        <>
          <div className="tags">
            {b.branch ? <span className="tag">分支 {b.branch}</span> : null}
            {b.workflow ? <span className="tag">{b.workflow}</span> : null}
            {b.startedAt ? <span className="tag">{relTime(b.startedAt, now)}触发</span> : null}
            {b.attempt && b.attempt > 1 ? <span className="tag">第 {b.attempt} 次尝试</span> : null}
            {b.event ? <span className="tag">{EVENT_ZH[b.event] ?? b.event}</span> : null}
            {project.newerFinished ? (
              <span className="tag">有更新的构建已结束，见历史构建</span>
            ) : null}
            {b.url ? (
              <a className="tag" href={b.url} target="_blank" rel="noopener noreferrer">
                在 {PLATFORM_LABEL[platform]} 打开
              </a>
            ) : project.url ? (
              <a className="tag" href={project.url} target="_blank" rel="noopener noreferrer">
                项目主页
              </a>
            ) : null}
          </div>
          <div className={`status-box ${b.phase}`}>
            <div className="status-line">
              <b className={`phase ${b.phase}`}>{b.phaseLabel}</b>
              <span>{durText}</span>
            </div>
            {currentStep ? <div className="msg">正在：{currentStep.name}</div> : null}
            {failedStep ? <div className="msg err">卡在：{failedStep.name}</div> : null}
            {project.stepsError && !steps ? (
              <div className="msg err">步骤拉取失败：{project.stepsError}</div>
            ) : null}
            {progress}
          </div>
          <div className="actions">
            <button type="button" aria-expanded={stepsIsOpen} onClick={onToggleSteps}>
              {stepsIsOpen ? "收起步骤" : "全部步骤"}
            </button>
            <button type="button" aria-expanded={historyIsOpen} onClick={onToggleHistory}>
              {historyIsOpen ? "收起历史" : "历史构建"}
            </button>
          </div>
          {stepsIsOpen ? (
            stepsState?.loading && !steps ? (
              <p className="msg">正在读取步骤…</p>
            ) : stepsState?.error && !steps ? (
              <div className="msg err">
                步骤读取失败：{stepsState.error}{" "}
                <button type="button" onClick={onRetrySteps}>
                  重试
                </button>
              </div>
            ) : steps && steps.length > 0 ? (
              <ol className="steps">
                {steps.map((s, i) => (
                  <li key={i}>
                    <span className={`mark ${s.phase}`} aria-hidden="true">
                      {s.phase === "success"
                        ? "✓"
                        : s.phase === "failed"
                          ? "✕"
                          : s.phase === "building"
                            ? "●"
                            : s.phase === "queued"
                              ? "…"
                              : "–"}
                    </span>
                    {s.name}
                    <span className="when">
                      {s.phase === "success"
                        ? "成功"
                        : s.phase === "failed"
                          ? "失败"
                          : s.phase === "building"
                            ? "构建中"
                            : s.phase === "queued"
                              ? "排队中"
                              : s.phase === "cancelled"
                                ? "已取消"
                                : "已结束"}
                      {s.startedAt ? ` · ${relTime(s.startedAt, now)}` : ""}
                    </span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="msg">这次构建还没有步骤记录。</p>
            )
          ) : null}
          {historyIsOpen ? (
            <div className="history">
              {project.history.map((h) => {
                const dur = buildDurSec(h, now);
                return (
                  <div className="history-row" key={h.id}>
                    <div className="hmain">
                      <div>{h.title || h.workflow || "构建"}</div>
                      <div className="meta">
                        {[
                          h.workflow,
                          h.branch ? `分支 ${h.branch}` : "",
                          h.attempt && h.attempt > 1 ? `第 ${h.attempt} 次尝试` : "",
                          relTime(h.startedAt, now),
                          dur != null ? fmtDurSec(dur) : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                        {h.url ? (
                          <>
                            {" · "}
                            <a href={h.url} target="_blank" rel="noopener noreferrer">
                              查看
                            </a>
                          </>
                        ) : null}
                      </div>
                    </div>
                    <span className={`phase ${h.phase}`}>{h.phaseLabel}</span>
                  </div>
                );
              })}
            </div>
          ) : null}
        </>
      ) : null}
    </article>
  );
}

function TokenCard({
  platform,
  configured,
  last4,
  onSaved,
  onCleared,
}: {
  platform: Platform;
  configured: boolean;
  last4: string | null;
  onSaved: () => void;
  onCleared: () => void;
}) {
  const label = PLATFORM_LABEL[platform];
  const [input, setInput] = useState("");
  const [msg, setMsg] = useState<{ text: string; kind: "ok" | "err" | "" } | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const save = useMutation({
    mutationFn: (token: string) => api.setToken({ platform, token }),
    onSuccess: (res) => {
      if (res.ok) {
        setInput("");
        setMsg({ text: "保存成功，已开始自动发现你的项目。", kind: "ok" });
        onSaved();
      } else {
        setMsg({ text: res.error || "保存失败", kind: "err" });
      }
    },
    onError: (e) =>
      setMsg({ text: e instanceof Error ? e.message : "保存失败", kind: "err" }),
  });
  const clear = useMutation({
    mutationFn: () => api.clearToken({ platform }),
    onSuccess: (res) => {
      setConfirmClear(false);
      if (res.ok) {
        setMsg({ text: "已清除令牌。", kind: "ok" });
        onCleared();
      } else {
        setMsg({ text: res.error || "清除失败", kind: "err" });
      }
    },
    onError: (e) =>
      setMsg({ text: e instanceof Error ? e.message : "清除失败", kind: "err" }),
  });

  const submit = () => {
    const token = input.trim();
    if (token.length < 10) {
      setMsg({ text: "令牌格式不对，粘贴完整令牌再保存。", kind: "err" });
      return;
    }
    setMsg({ text: "正在验证…", kind: "" });
    save.mutate(token);
  };

  const hint =
    platform === "github"
      ? "用只读令牌：创建 Fine-grained token，仓库范围选「全部仓库」，Actions 权限选 Read-only，其余不用开。只勾部分仓库的话只会发现那几个。令牌只存服务端，页面只显示末 4 位。"
      : "在 Codemagic 的 Account settings → API token 里拿。这个令牌不是只读权限（按账号角色能触发和取消构建），本页只用它查进度，永不触发、永不取消。令牌只存服务端，页面只显示末 4 位。";

  return (
    <div className="token-card">
      <h3>
        {label} 令牌{configured ? `（已保存，末 4 位 ${last4 ?? ""}）` : ""}
      </h3>
      <p>{hint}不要把令牌发到聊天里，直接填在这里。</p>
      <div className="token-row">
        <input
          {...FIELDS.setToken.token}
          type="password"
          aria-label={`${label} 令牌`}
          autoComplete="off"
          placeholder={configured ? `粘贴新 ${label} 令牌可替换` : `粘贴 ${label} 令牌`}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
        />
        <button type="button" disabled={save.isPending} onClick={submit}>
          保存并验证
        </button>
        {configured && !confirmClear ? (
          <button type="button" className="ghost" onClick={() => setConfirmClear(true)}>
            清除
          </button>
        ) : null}
        {configured && confirmClear ? (
          <>
            <button
              type="button"
              className="danger"
              disabled={clear.isPending}
              onClick={() => clear.mutate()}
            >
              确认清除
            </button>
            <button type="button" className="ghost" onClick={() => setConfirmClear(false)}>
              取消
            </button>
          </>
        ) : null}
      </div>
      {msg ? (
        <div className={`msg ${msg.kind}`} role="status">
          {msg.text}
        </div>
      ) : null}
    </div>
  );
}
