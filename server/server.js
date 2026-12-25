// 构建进度空间 — 服务端（脱敏源码，可直接在 Muse 里部署成全栈空间，也可本地用 Node/Bun 跑）
// 令牌只存服务端（.token.local 或环境变量 GITHUB_TOKEN），永不回传前端，只报末 4 位。
import { createServer } from "node:http";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TOKEN_FILE = path.join(ROOT, ".token.local");
const PORT = Number(process.env.PORT || 8787);

function loadConfig() {
  const file = existsSync(path.join(ROOT, "config.json")) ? "config.json" : "config.example.json";
  const cfg = JSON.parse(readFileSync(path.join(ROOT, file), "utf8"));
  // 环境变量可覆盖：REPO_1=owner/repo REPO_2=owner/repo NAME_1= NAME_2=
  cfg.repos = (cfg.repos || []).slice(0, 2).map((r, i) => {
    const env = process.env[`REPO_${i + 1}`];
    if (env && env.includes("/")) { const [owner, repo] = env.split("/"); return { name: process.env[`NAME_${i + 1}`] || repo, owner, repo }; }
    return r;
  });
  cfg.historyCount = Math.min(20, Math.max(1, Number(cfg.historyCount) || 8));
  return cfg;
}
const CONFIG = loadConfig();
const isPlaceholder = (r) => !r.owner || r.owner.startsWith("YOUR_") || !r.repo || r.repo.startsWith("YOUR_");

async function getToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim();
  try { return (await readFile(TOKEN_FILE, "utf8")).trim() || null; } catch { return null; }
}

async function gh(pathname, token) {
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "build-progress-space" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`https://api.github.com${pathname}`, { headers });
  const remaining = res.headers.get("x-ratelimit-remaining");
  let body = null; try { body = await res.json(); } catch {}
  return { ok: res.ok, status: res.status, remaining: remaining == null ? null : Number(remaining), body };
}

const STEP_ZH = [
  [/^set up job$/i, "准备机器"], [/checkout/i, "拉取代码"], [/cache/i, "恢复缓存"],
  [/setup|install.*(xcode|node|python|java|go)/i, "安装环境"], [/build|compile/i, "编译构建"],
  [/test/i, "运行测试"], [/sign/i, "签名"], [/package|archive|zip/i, "打包"],
  [/upload.*artifact/i, "上传构建产物"], [/release/i, "发布"], [/deploy/i, "部署"],
  [/post /i, "收尾清理"], [/complete job/i, "完成任务"],
];
const stepZh = (name) => (STEP_ZH.find(([re]) => re.test(name)) || [null, ""])[1];

function mapSteps(jobs) {
  const steps = [];
  for (const job of jobs || []) for (const s of job.steps || []) steps.push({
    name: s.name, zh: stepZh(s.name), status: s.status, conclusion: s.conclusion,
    startedAt: s.started_at, completedAt: s.completed_at,
  });
  return steps;
}

function mapRun(run, repoCfg, steps) {
  const msg = run.head_commit?.message || run.display_title || run.name || "";
  const version = (String(run.name || "").match(/\d+\.\d+(?:\.\d+)*(?:\.\d+)?/) || [])[0] || null;
  return {
    id: run.id, repoName: repoCfg.name, owner: repoCfg.owner, repo: repoCfg.repo,
    title: run.display_title || run.name, version, commitMessage: msg.split("\n")[0],
    branch: run.head_branch, status: run.status, conclusion: run.conclusion,
    createdAt: run.created_at, updatedAt: run.updated_at, runStartedAt: run.run_started_at || run.created_at,
    htmlUrl: run.html_url, event: run.event, steps: steps || null,
  };
}

let cache = null; // { at, payload }

async function fetchBuilds() {
  const token = await getToken();
  let remaining = null;
  const projects = [];
  for (const [repoIndex, repoCfg] of CONFIG.repos.entries()) {
    if (isPlaceholder(repoCfg)) { projects.push({ name: repoCfg.name, repoIndex, error: "仓库未配置：改 config.json 或设 REPO_1/REPO_2", latest: null, history: [] }); continue; }
    const list = await gh(`/repos/${repoCfg.owner}/${repoCfg.repo}/actions/runs?per_page=${CONFIG.historyCount + 1}`, token);
    if (list.remaining != null) remaining = list.remaining;
    if (!list.ok) throw Object.assign(new Error(list.body?.message || `GitHub 返回 ${list.status}`), { status: list.status, remaining });
    const runs = list.body.workflow_runs || [];
    let latest = null;
    if (runs[0]) {
      const jobs = await gh(`/repos/${repoCfg.owner}/${repoCfg.repo}/actions/runs/${runs[0].id}/jobs?per_page=100`, token);
      if (jobs.remaining != null) remaining = jobs.remaining;
      latest = mapRun(runs[0], repoCfg, jobs.ok ? mapSteps(jobs.body.jobs) : []);
      const job = (jobs.body?.jobs || [])[0];
      if (job) { latest.jobStartedAt = job.started_at; latest.jobCompletedAt = job.completed_at; }
    }
    projects.push({ name: repoCfg.name, repoIndex, owner: repoCfg.owner, repo: repoCfg.repo, latest, history: runs.slice(1).map((r) => mapRun(r, repoCfg, null)) });
  }
  // 正在进行的排上面，已结束的下沉
  const active = (p) => p.latest && p.latest.status !== "completed" ? 0 : 1;
  projects.sort((a, b) => active(a) - active(b));
  return { title: CONFIG.title || "构建进度", projects, remaining, fetchedAt: new Date().toISOString(), stale: false, tokenSet: !!token };
}

async function tokenStatus() {
  const token = await getToken();
  if (!token) return { set: false, valid: false, last4: null };
  const check = await gh("/rate_limit", token).catch(() => null);
  return { set: true, valid: !!(check && check.ok), last4: token.slice(-4) };
}

async function verifyToken(token) {
  for (const r of CONFIG.repos) {
    if (isPlaceholder(r)) continue;
    const res = await gh(`/repos/${r.owner}/${r.repo}/actions/runs?per_page=1`, token);
    if (!res.ok) return { ok: false, message: `令牌读不了 ${r.owner}/${r.repo} 的 Actions（${res.status}），检查仓库选择和 Actions Read-only 权限` };
  }
  const me = await gh("/user", token);
  if (!me.ok) return { ok: false, message: "令牌无效或已过期" };
  return { ok: true };
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}
async function readJson(req) {
  const chunks = []; for await (const c of req) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return {}; }
}

const PAGE_SHELL = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>构建进度</title><link rel="stylesheet" href="/style.css"></head>
<body><main>
<header><h1 id="title">构建进度</h1>
<div class="refresh"><label>自动刷新
<select id="interval"><option value="10">10秒</option><option value="20">20秒</option><option value="30" selected>30秒</option><option value="0">关</option></select></label>
<button id="now" type="button">刷新</button></div></header>
<div class="meta"><span id="updated">正在加载…</span><br><span id="quota"></span></div>
<div id="cards"></div>
<section id="tokenBox" class="token hidden">
<strong>GitHub 只读令牌</strong>
<div class="sub" id="tokenHint">不填也能用，但公开接口额度低、容易被限流。令牌在 GitHub 生成 Fine-grained token，只选这两个仓库，Actions 权限选 Read-only。</div>
<input id="tokenInput" type="password" autocomplete="off" placeholder="粘贴令牌（只存服务端，不回显）">
<button id="tokenSave" type="button">保存令牌</button> <span id="tokenMsg" class="sub"></span>
</section></main>
<script src="/app.js"></script></body></html>`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (url.pathname === "/" || url.pathname === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(PAGE_SHELL);
    }
    if (url.pathname === "/app.js" || url.pathname === "/style.css") {
      const file = url.pathname.slice(1);
      const body = await readFile(path.join(ROOT, "client", file), "utf8");
      res.writeHead(200, { "Content-Type": file.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8" });
      return res.end(body);
    }
    if (url.pathname === "/api/builds") {
      try { const payload = await fetchBuilds(); cache = { at: Date.now(), payload }; return send(res, 200, payload); }
      catch (e) {
        if (cache) return send(res, 200, { ...cache.payload, stale: true, staleReason: e.message, remaining: e.remaining ?? cache.payload.remaining });
        return send(res, 502, { error: e.message, remaining: e.remaining ?? null });
      }
    }
    if (url.pathname === "/api/run-steps") {
      const idx = Number(url.searchParams.get("repoIndex")); const runId = url.searchParams.get("runId") || "";
      const repoCfg = CONFIG.repos[idx];
      if (!repoCfg || isPlaceholder(repoCfg) || !/^\d+$/.test(runId)) return send(res, 400, { error: "参数不对" });
      const jobs = await gh(`/repos/${repoCfg.owner}/${repoCfg.repo}/actions/runs/${runId}/jobs?per_page=100`, await getToken());
      if (!jobs.ok) return send(res, jobs.status, { error: jobs.body?.message || "拉步骤失败" });
      return send(res, 200, { steps: mapSteps(jobs.body.jobs), remaining: jobs.remaining });
    }
    if (url.pathname === "/api/token-status") return send(res, 200, await tokenStatus());
    if (url.pathname === "/api/token" && req.method === "POST") {
      const { token } = await readJson(req);
      if (!token || typeof token !== "string" || token.trim().length < 10) return send(res, 400, { error: "令牌格式不对" });
      const v = await verifyToken(token.trim());
      if (!v.ok) return send(res, 400, { error: v.message });
      await writeFile(TOKEN_FILE, token.trim(), { mode: 0o600 });
      cache = null;
      return send(res, 200, { ok: true, last4: token.trim().slice(-4) });
    }
    if (url.pathname === "/api/token" && req.method === "DELETE") {
      try { await unlink(TOKEN_FILE); } catch {}
      cache = null;
      return send(res, 200, { ok: true, note: process.env.GITHUB_TOKEN ? "环境变量里还有令牌，仍在生效" : undefined });
    }
    return send(res, 404, { error: "not found" });
  } catch (e) { return send(res, 500, { error: String(e.message || e) }); }
});

server.listen(PORT, () => console.log(`构建进度空间已启动：http://localhost:${PORT}`));
