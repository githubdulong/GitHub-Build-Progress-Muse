// 构建进度 — 前端照用户上传脱敏源码 client/app.js 的界面与交互移植。
// 刷新只重画卡片区，不整页刷新；展开状态保存在 openState，刷新后不丢。
//
// 2026-12-25 时间自查修正（服务端 actions.ts 有数据语义说明）：
// - 排队/总耗时从本次尝试的重新排队起点（runStartedAt）算，重跑不再把间隔算进去；
// - 从未拿到机器的 job（runner 为空、无步骤）整段时间算排队等待，不算构建；
// - 排队中/构建中耗时每秒跳动（以服务端 fetchedAt 为锚，校正设备时钟偏差；
//   数据过期时冻结在 fetchedAt，不虚增）；
// - 折叠时优先显示正在跑/失败的步骤，不再只显示最后一步的绿色对勾。

import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type Builds = ApiResponse<typeof api, "getBuilds">;
type Project = Builds["projects"][number];
type Run = NonNullable<Project["latest"]>;
type Job = NonNullable<Run["jobs"]>[number];
type Step = Job["steps"][number];

const pad = (n: number) => String(n).padStart(2, "0");
const parse = (iso: string | null): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};
const fmtTime = (iso: string | null) => {
  const t = parse(iso);
  if (t == null) return "";
  const d = new Date(t);
  const year = d.getFullYear() !== new Date().getFullYear() ? `${d.getFullYear()}/` : "";
  return `${year}${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fmtClock = (iso: string | null) => {
  const t = parse(iso);
  if (t == null) return "";
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
// 上次更新：不是今天就带日期，缓存过期几天时不误导。
const fmtFetched = (iso: string) => {
  const t = parse(iso);
  if (t == null) return "";
  const d = new Date(t);
  const today = new Date();
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  return sameDay ? fmtClock(iso) : `${fmtTime(iso)}:${pad(d.getSeconds())}`;
};
function fmtDur(ms: number | null) {
  if (ms == null) return "";
  const s = Math.round(Math.max(0, ms) / 1000);
  if (s < 1) return "不到1秒";
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 60) return r ? `${m}分${r}秒` : `${m}分`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}小时${m % 60}分` : `${h}小时`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}天${h % 24}小时` : `${d}天`;
}

const STATUS: Record<string, [string, string]> = {
  queued: ["排队中", "wait"],
  waiting: ["等待批准", "run"],
  requested: ["排队中", "wait"],
  pending: ["排队中", "wait"],
  in_progress: ["构建中", "run"],
};
const CONCLUSION: Record<string, [string, string]> = {
  success: ["成功", "ok"],
  failure: ["失败", "bad"],
  cancelled: ["已取消", "wait"],
  skipped: ["已跳过", "wait"],
  timed_out: ["超时", "bad"],
  action_required: ["需要批准", "run"],
  startup_failure: ["启动失败", "bad"],
  neutral: ["中性完成", "wait"],
  stale: ["已过期", "wait"],
};
function statusOf(run: { status: string | null; conclusion: string | null }): [string, string] {
  if (run.status !== "completed") {
    return STATUS[run.status ?? ""] ?? [run.status ?? "", "run"];
  }
  return CONCLUSION[run.conclusion ?? ""] ?? [run.conclusion || "已完成", "wait"];
}

const EVENT_ZH: Record<string, string> = {
  push: "推送触发",
  workflow_dispatch: "手动触发",
  pull_request: "PR 触发",
  schedule: "定时触发",
  release: "发布触发",
  workflow_run: "工作流触发",
};

// 真正拿到机器跑过的 job；runner 为空且无步骤的是排队等待后被取消/跳过的，
// 它的 started_at 是入队时刻，不能当构建开始。
const jobRan = (j: Job) => !!j.runnerName || j.steps.length > 0;

type Timing = { label: [string, string]; main: string | null; sub: string | null };

function analyzeRun(run: Run, now: number): Timing {
  const attemptStart = parse(run.runStartedAt) ?? parse(run.createdAt);
  const jobs = run.jobs;
  const ranJobs = (jobs ?? []).filter(jobRan);
  const firstStart = ranJobs.reduce<number | null>((acc, j) => {
    const t = parse(j.startedAt);
    return t != null && (acc == null || t < acc) ? t : acc;
  }, null);
  const lastEnd = ranJobs.reduce<number | null>((acc, j) => {
    const t = parse(j.completedAt);
    return t != null && (acc == null || t > acc) ? t : acc;
  }, null);
  const active = run.status !== "completed";
  const attemptPrefix = run.attempt > 1 ? `本次尝试（第 ${run.attempt} 次）` : "";
  const multiNote =
    (jobs?.length ?? 0) > 1 ? `（${jobs?.length} 个任务，含任务间等待）` : "";

  if (active) {
    if (run.status === "waiting") {
      return {
        label: ["等待批准", "run"],
        main: attemptStart != null ? `已等待批准 ${fmtDur(now - attemptStart)}` : null,
        sub: null,
      };
    }
    if (jobs && ranJobs.length === 0) {
      // 还没拿到机器：整段都是排队，不管 run 状态写的是 queued 还是 in_progress。
      return {
        label: ["排队等机器", "run"],
        main: attemptStart != null ? `已排队等待 ${fmtDur(now - attemptStart)}` : null,
        sub: null,
      };
    }
    if (attemptStart != null && firstStart != null) {
      return {
        label: statusOf(run),
        main: `${attemptPrefix}总耗时 ${fmtDur(now - attemptStart)}（进行中）`,
        sub: `其中排队等机器 ${fmtDur(firstStart - attemptStart)}，已构建 ${fmtDur(now - firstStart)}${multiNote}`,
      };
    }
    return {
      label: statusOf(run),
      main: attemptStart != null ? `已进行 ${fmtDur(now - attemptStart)}` : null,
      sub: run.jobsError ? "任务明细拉取失败，排队/构建拆分暂不可用" : null,
    };
  }

  // 已结束
  if (run.conclusion === "action_required") {
    return { label: statusOf(run), main: "未开始构建，等待批准后才会运行", sub: null };
  }
  if (attemptStart != null && firstStart != null && lastEnd != null) {
    return {
      label: statusOf(run),
      main: `${attemptPrefix}总耗时 ${fmtDur(lastEnd - attemptStart)}`,
      sub: `其中排队等机器 ${fmtDur(firstStart - attemptStart)}，拿到机器后构建 ${fmtDur(lastEnd - firstStart)}${multiNote}`,
    };
  }
  if (jobs && jobs.length > 0 && ranJobs.length === 0 && attemptStart != null) {
    const endWait =
      jobs.reduce<number | null>((acc, j) => {
        const t = parse(j.completedAt);
        return t != null && (acc == null || t > acc) ? t : acc;
      }, null) ?? parse(run.updatedAt);
    const how =
      run.conclusion === "cancelled"
        ? "被取消"
        : run.conclusion === "skipped"
          ? "被跳过"
          : "结束";
    return {
      label: statusOf(run),
      main:
        endWait != null
          ? `${attemptPrefix}排队等待 ${fmtDur(endWait - attemptStart)} 后${how}，未拿到机器`
          : `未拿到机器，${how}`,
      sub: null,
    };
  }
  if (jobs && jobs.length === 0) {
    return { label: statusOf(run), main: "未开始构建", sub: null };
  }
  // jobs 拉失败时的兜底估算，明确标注是估算。
  const updated = parse(run.updatedAt);
  return {
    label: statusOf(run),
    main:
      attemptStart != null && updated != null
        ? `${attemptPrefix}总耗时约 ${fmtDur(updated - attemptStart)}`
        : null,
    sub: run.jobsError ? "任务明细拉取失败，耗时按最后更新时间估算" : null,
  };
}

function StepIcon({ s }: { s: Step }) {
  if (s.status === "in_progress") return <span className="spin" />;
  if (s.status !== "completed") return <>·</>;
  if (s.conclusion === "success") return <span className="ok">✓</span>;
  if (s.conclusion === "failure" || s.conclusion === "startup_failure")
    return <span className="bad">✗</span>;
  if (s.conclusion === "skipped" || s.conclusion === "cancelled") return <>–</>;
  return <>·</>;
}

function StepRow({ s, now }: { s: Step; now: number }) {
  const started = parse(s.startedAt);
  const completed = parse(s.completedAt);
  // 已跳过/已取消的步骤时间戳不可信（常为同一秒），不显示假耗时；
  // 进行中的步骤显示已用时并随 now 跳秒。
  const dur =
    s.conclusion === "skipped"
      ? "已跳过"
      : s.conclusion === "cancelled"
        ? "已取消"
        : s.status === "in_progress" && started != null
          ? `已用 ${fmtDur(now - started)}`
          : s.status !== "completed"
            ? "等待中"
            : started != null && completed != null
              ? fmtDur(completed - started)
              : "";
  return (
    <div className="step">
      <span className="icon">
        <StepIcon s={s} />
      </span>
      <span className="sname">
        {s.zh ? `${s.zh} ` : ""}
        <small>{s.name}</small>
      </span>
      <span className="stime">
        {fmtClock(s.startedAt)}
        <br />
        {dur}
      </span>
    </div>
  );
}

// 折叠摘要：正在跑的 > 第一个失败的 > 最后一个完成的。
// 旧逻辑只看最后一个完成的，失败构建折叠时显示绿色"完成任务"。
function summaryStep(jobs: Job[]): Step | null {
  const steps = jobs.flatMap((j) => j.steps);
  return (
    steps.find((s) => s.status === "in_progress") ??
    steps.find((s) => s.conclusion === "failure" || s.conclusion === "startup_failure") ??
    [...steps].reverse().find((s) => s.status === "completed") ??
    steps[0] ??
    null
  );
}

function JobsView({
  jobs,
  jobsError,
  expanded,
  now,
}: {
  jobs: Job[] | null;
  jobsError: string | null;
  expanded: boolean;
  now: number;
}) {
  if (jobsError) return <div className="sub">步骤拉取失败：{jobsError}</div>;
  if (!jobs || jobs.length === 0) {
    return <div className="sub">GitHub 未返回任务，未开始执行步骤。</div>;
  }
  const noStepsNote = (j: Job) =>
    j.status !== "completed"
      ? "排队等机器中，尚未开始执行步骤。"
      : j.conclusion === "skipped"
        ? "已跳过，未执行步骤。"
        : "未拿到机器，未执行任何步骤。";
  if (!expanded) {
    const s = summaryStep(jobs);
    if (s) {
      return (
        <div className="steps">
          <StepRow s={s} now={now} />
        </div>
      );
    }
    const j = jobs[0];
    return j ? <div className="sub">{noStepsNote(j)}</div> : null;
  }
  return (
    <div className="steps">
      {jobs.map((j, ji) => {
        const [jl, jc] = statusOf(j);
        return (
          <div key={ji}>
            {jobs.length > 1 ? (
              <div className="jobhead">
                任务 {j.name} <span className={jc}>{jl}</span>
                {j.runnerName ? <span className="sub"> · {j.runnerName}</span> : null}
              </div>
            ) : null}
            {j.steps.length ? (
              j.steps.map((s, si) => <StepRow key={si} s={s} now={now} />)
            ) : (
              <div className="sub jobnote">{noStepsNote(j)}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}

type HistData = { jobs: Job[]; error: string | null };
type OpenState = Record<
  string,
  { steps: boolean; history: boolean; histData: Record<string, HistData> }
>;

export function App() {
  const queryClient = useQueryClient();
  const [intervalSec, setIntervalSec] = useState(30);
  const [openState, setOpenState] = useState<OpenState>({});
  const [histLoading, setHistLoading] = useState<Record<string, boolean>>({});
  const [tokenInput, setTokenInput] = useState("");
  const [tokenMsg, setTokenMsg] = useState<{ text: string; error: boolean } | null>(null);

  const builds = useQuery({
    queryKey: ["builds"],
    queryFn: () => api.getBuilds({}),
    refetchInterval: intervalSec > 0 ? intervalSec * 1000 : false,
  });
  const tokenStatus = useQuery({
    queryKey: ["token-status"],
    queryFn: () => api.getTokenStatus({}),
  });

  const data = builds.data;
  const hasActive = (data?.projects ?? []).some(
    (p) => p.latest && p.latest.status !== "completed",
  );
  // 每秒跳动排队/构建耗时；now 以服务端 fetchedAt 为锚校正设备时钟，
  // 数据过期（stale）时冻结在 fetchedAt，不把缓存年龄算进耗时。
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (!hasActive) return;
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasActive]);
  const now = useMemo(() => {
    if (!data) return tick;
    const fetched = parse(data.fetchedAt);
    if (fetched == null) return tick;
    if (data.stale) return fetched;
    return tick + (fetched - builds.dataUpdatedAt);
  }, [data, tick, builds.dataUpdatedAt]);

  const saveToken = useMutation({
    mutationFn: (token: string) => api.setToken({ token }),
    onSuccess: async (res) => {
      if (res.ok) {
        setTokenInput("");
        setTokenMsg({ text: "已保存。", error: false });
        await queryClient.invalidateQueries({ queryKey: ["token-status"] });
        await queryClient.invalidateQueries({ queryKey: ["builds"] });
      } else {
        setTokenMsg({ text: res.error || "保存失败", error: true });
      }
    },
    onError: (e) => setTokenMsg({ text: e instanceof Error ? e.message : "保存失败", error: true }),
  });

  const stateFor = (name: string) =>
    openState[name] ?? { steps: false, history: false, histData: {} };

  const toggle = (name: string, key: "steps" | "history") => {
    setOpenState((prev) => {
      const cur = prev[name] ?? { steps: false, history: false, histData: {} };
      return { ...prev, [name]: { ...cur, [key]: !cur[key] } };
    });
  };

  const toggleHist = async (p: Project, runId: number) => {
    const st = stateFor(p.name);
    if (st.histData[String(runId)]) {
      setOpenState((prev) => {
        const cur = prev[p.name] ?? { steps: false, history: true, histData: {} };
        const histData = { ...cur.histData };
        delete histData[String(runId)];
        return { ...prev, [p.name]: { ...cur, histData } };
      });
      return;
    }
    const loadKey = `${p.repoIndex}:${runId}`;
    setHistLoading((prev) => ({ ...prev, [loadKey]: true }));
    let result: HistData;
    try {
      result = await api.getRunSteps({ repoIndex: p.repoIndex, runId });
    } catch (e) {
      result = { jobs: [], error: e instanceof Error ? e.message : "拉步骤失败" };
    }
    setHistLoading((prev) => ({ ...prev, [loadKey]: false }));
    setOpenState((prev) => {
      const cur = prev[p.name] ?? { steps: false, history: true, histData: {} };
      return {
        ...prev,
        [p.name]: { ...cur, histData: { ...cur.histData, [String(runId)]: result } },
      };
    });
  };

  const loadError = data?.error ?? (builds.isError ? "加载失败" : null);

  const quotaParts: string[] = [];
  if (data?.tokenRemaining != null) quotaParts.push(`令牌额度 ${data.tokenRemaining} 次`);
  if (data?.publicRemaining != null)
    quotaParts.push(`公开接口额度 ${data.publicRemaining} 次`);

  const ts = tokenStatus.data;
  // 照源码：令牌已存且有效就隐藏输入区；失效则显示并改提示；非 owner 不显示。
  const tokenBoxHidden = tokenStatus.isPending
    ? true
    : ts
      ? !ts.isOwner || (ts.set && ts.valid)
      : false;
  const tokenHint =
    ts?.set && !ts.valid
      ? "已存的令牌失效了，重新生成一个只读令牌粘贴保存。"
      : "不填也能用，但公开接口额度低、容易被限流。令牌在 GitHub 生成 Fine-grained token，勾选你自己的两个仓库，Actions 权限选 Read-only；官方仓是公开仓库，不用勾也能读。";

  return (
    <div className="bp">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main>
        <header>
          <h1>{data?.title || "构建进度"}</h1>
          <div className="refresh">
            <label>
              自动刷新{" "}
              <select
                aria-label="自动刷新间隔"
                value={intervalSec}
                onChange={(e) => setIntervalSec(Number(e.target.value))}
              >
                <option value={10}>10秒</option>
                <option value={20}>20秒</option>
                <option value={30}>30秒</option>
                <option value={0}>关</option>
              </select>
            </label>
            <button type="button" onClick={() => void builds.refetch()}>
              刷新
            </button>
          </div>
        </header>

        <div className="meta">
          {builds.isPending ? (
            <span>正在加载…</span>
          ) : loadError ? (
            <span className="err">加载失败：{loadError}</span>
          ) : data ? (
            <span>
              上次更新 {fmtFetched(data.fetchedAt)}
              {data.stale
                ? `（数据可能过期：${data.staleReason || "GitHub 暂时拉不到"}）`
                : ""}
            </span>
          ) : null}
          <br />
          <span>{quotaParts.length ? `GitHub ${quotaParts.join(" · ")}` : ""}</span>
        </div>

        <div>
          {(data?.projects ?? []).map((p) => (
            <ProjectCard
              key={p.name}
              p={p}
              st={stateFor(p.name)}
              histLoading={histLoading}
              now={now}
              onToggle={toggle}
              onToggleHist={(runId) => void toggleHist(p, runId)}
            />
          ))}
        </div>

        <section className={tokenBoxHidden ? "token hidden" : "token"}>
          <strong>GitHub 只读令牌</strong>
          <div className="sub">{tokenHint}</div>
          <input
            {...FIELDS.setToken.token}
            type="password"
            aria-label="GitHub 只读令牌"
            autoComplete="off"
            placeholder="粘贴令牌（只存服务端，不回显）"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
          />
          <button
            type="button"
            disabled={saveToken.isPending}
            onClick={() => {
              const token = tokenInput.trim();
              if (token.length < 10) {
                setTokenMsg({ text: "令牌格式不对", error: true });
                return;
              }
              setTokenMsg({ text: "正在验证…", error: false });
              saveToken.mutate(token);
            }}
          >
            保存令牌
          </button>{" "}
          {tokenMsg ? (
            <span className={tokenMsg.error ? "sub err" : "sub"} role="status">
              {tokenMsg.text}
            </span>
          ) : null}
        </section>
      </main>
    </div>
  );
}

function ProjectCard({
  p,
  st,
  histLoading,
  now,
  onToggle,
  onToggleHist,
}: {
  p: Project;
  st: { steps: boolean; history: boolean; histData: Record<string, HistData> };
  histLoading: Record<string, boolean>;
  now: number;
  onToggle: (name: string, key: "steps" | "history") => void;
  onToggleHist: (runId: number) => void;
}) {
  if (p.error) {
    return (
      <section className="card">
        <h2>{p.name}</h2>
        <p className="err">拉取失败：{p.error}</p>
      </section>
    );
  }
  const run = p.latest;
  if (!run) {
    return (
      <section className="card">
        <h2>{p.name}</h2>
        <p className="sub">还没有构建记录。</p>
      </section>
    );
  }
  const timing = analyzeRun(run, now);
  const [label, cls] = timing.label;
  // 主构建是正在跑的旧构建、且已有更新的构建结束时，说明一下，免得以为卡片没刷新。
  const newerDone =
    run.status !== "completed" &&
    p.history[0] &&
    (parse(p.history[0].createdAt) ?? 0) > (parse(run.createdAt) ?? 0);

  return (
    <section className="card">
      <h2>{p.name}</h2>
      {run.version ? <div className="ver">{run.version}</div> : null}
      <div className={`status ${cls}`}>{label}</div>
      <div>{run.commitMessage || run.title || ""}</div>
      <div className="sub">
        {run.workflowName ? (
          <>
            工作流 {run.workflowName}
            <br />
          </>
        ) : null}
        分支/标签 {run.branch || ""}
        {run.event ? ` · ${EVENT_ZH[run.event] ?? run.event}` : ""}
        <br />
        {run.attempt > 1 ? (
          <>
            首次 {fmtTime(run.createdAt)} 触发，第 {run.attempt} 次尝试{" "}
            {fmtTime(run.runStartedAt)} 重新排队
          </>
        ) : (
          <>{fmtTime(run.createdAt)} 触发</>
        )}
        <br />
        {run.htmlUrl ? (
          <a href={run.htmlUrl} target="_blank" rel="noopener noreferrer">
            在 GitHub 看
          </a>
        ) : null}
        {newerDone ? (
          <>
            <br />
            有更新的构建已结束，见历史构建
          </>
        ) : null}
      </div>
      {timing.main ? (
        <div className="dur">
          {timing.main}
          {timing.sub ? (
            <>
              <br />
              <span className="sub">{timing.sub}</span>
            </>
          ) : null}
        </div>
      ) : null}
      <JobsView jobs={run.jobs} jobsError={run.jobsError} expanded={st.steps} now={now} />
      <div className="btnrow">
        <button type="button" onClick={() => onToggle(p.name, "steps")}>
          {st.steps ? "收起步骤" : "展开全部步骤"}
        </button>
        <button type="button" onClick={() => onToggle(p.name, "history")}>
          {st.history ? "收起历史构建" : "历史构建"}
        </button>
      </div>
      {st.history ? (
        <div className="hist">
          {p.history.length ? (
            p.history.map((h) => {
              const [hl, hc] = statusOf(h);
              const hd = st.histData[String(h.id)];
              const loading = histLoading[`${p.repoIndex}:${h.id}`];
              const histTiming = hd ? analyzeRun({ ...h, jobs: hd.jobs }, now) : null;
              return (
                <div
                  key={h.id}
                  className="hrow"
                  role="button"
                  tabIndex={0}
                  aria-label={`历史构建 ${h.commitMessage || h.title || ""}，点开看步骤`}
                  onClick={() => onToggleHist(h.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onToggleHist(h.id);
                    }
                  }}
                >
                  <span className={hc}>{hl}</span> {h.commitMessage || h.title || ""}
                  <div className="sub">
                    {h.version ? `${h.version} · ` : ""}
                    {h.workflowName ? `${h.workflowName} · ` : ""}分支/标签 {h.branch || ""} ·{" "}
                    {h.attempt > 1
                      ? `第 ${h.attempt} 次尝试，${fmtTime(h.runStartedAt)} 重新排队（首次 ${fmtTime(h.createdAt)} 触发）`
                      : `${fmtTime(h.createdAt)} 触发`}{" "}
                    · 点开看步骤
                  </div>
                  {loading ? <div className="sub">正在拉步骤…</div> : null}
                  {hd ? (
                    <>
                      {histTiming?.main ? (
                        <div className="sub">
                          {histTiming.main}
                          {histTiming.sub ? `；${histTiming.sub}` : ""}
                        </div>
                      ) : null}
                      <JobsView jobs={hd.jobs} jobsError={hd.error} expanded now={now} />
                    </>
                  ) : null}
                </div>
              );
            })
          ) : (
            <div className="sub">没有更早的构建。</div>
          )}
        </div>
      ) : null}
    </section>
  );
}
