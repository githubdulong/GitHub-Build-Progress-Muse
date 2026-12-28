// 项目构建进度：只读监控 GitHub Actions 与 Codemagic 构建。
// 无第三方依赖，需要 Node.js 18+（使用内置 fetch）。
// 令牌只保存在服务端 settings.local.json（权限 600），接口只回末 4 位。
// 本服务只发 GET 请求到两个平台，永不触发、永不取消构建。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const clientDir = path.join(root, '..', 'client');
const settingsPath = path.join(root, 'settings.local.json');
const PORT = Number(process.env.PORT || 8787);
const CACHE_MS = 20_000;

function loadSettings() {
  try { return JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch { return {}; }
}
function saveSettings(s) {
  fs.writeFileSync(settingsPath, JSON.stringify(s, null, 2), { mode: 0o600 });
  try { fs.chmodSync(settingsPath, 0o600); } catch {}
}
let settings = loadSettings();
// 也支持用环境变量注入令牌（部署平台的密钥管理），优先于文件。
const envToken = { github: process.env.GITHUB_TOKEN || '', codemagic: process.env.CODEMAGIC_API_TOKEN || '' };
const tokenOf = (p) => envToken[p] || settings[p + 'Token'] || '';
const tokenState = (p) => {
  const t = tokenOf(p);
  return { configured: Boolean(t), last4: t ? t.slice(-4) : null, source: envToken[p] ? 'env' : (t ? 'saved' : null) };
};

const cache = new Map();
async function cached(key, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  return value;
}
function clearCache() { cache.clear(); }

async function getJSON(url, headers) {
  const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'build-progress-monitor', ...headers }, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    const msg = (data && (data.message || data.error || data.detail)) || text.slice(0, 200) || res.statusText;
    const err = new Error(`${res.status} ${msg}`);
    err.status = res.status;
    throw err;
  }
  return data;
}
const ghHeaders = () => ({ Authorization: `Bearer ${tokenOf('github')}`, 'X-GitHub-Api-Version': '2022-11-28' });
const cmHeaders = () => ({ 'x-auth-token': tokenOf('codemagic') });
const GH = 'https://api.github.com';
const CM = 'https://codemagic.io/api/v3';

// ---------- 状态归一化 ----------
function ghPhase(run) {
  if (!run) return 'other';
  if (run.status === 'queued' || run.status === 'requested' || run.status === 'waiting' || run.status === 'pending') return 'queued';
  if (run.status === 'in_progress') return 'building';
  if (run.conclusion === 'success') return 'success';
  if (['failure', 'timed_out', 'startup_failure'].includes(run.conclusion)) return 'failed';
  if (run.conclusion === 'cancelled') return 'cancelled';
  return 'other';
}
function cmPhase(status) {
  const s = String(status || '').toLowerCase();
  if (['queued', 'waiting', 'preparing'].includes(s)) return 'queued';
  if (['building', 'initializing', 'fetching', 'testing', 'publishing', 'finishing'].includes(s)) return 'building';
  if (['finished', 'success', 'succeeded'].includes(s)) return 'success';
  if (['failed', 'failure', 'timeout', 'error'].includes(s)) return 'failed';
  if (['canceled', 'cancelled', 'skipped'].includes(s)) return 'cancelled';
  return 'other';
}
const isActive = (phase) => phase === 'queued' || phase === 'building';

// ---------- GitHub ----------
async function ghSteps(repoFullName, runId) {
  const data = await getJSON(`${GH}/repos/${repoFullName}/actions/runs/${runId}/jobs?per_page=50`, ghHeaders());
  const steps = [];
  for (const job of data.jobs || []) {
    for (const st of job.steps || []) {
      steps.push({
        name: (data.jobs.length > 1 ? `${job.name} · ` : '') + st.name,
        phase: ghPhase(st),
        startedAt: st.started_at || null,
        finishedAt: st.completed_at || null,
      });
    }
  }
  return steps;
}

async function githubProjects() {
  if (!tokenOf('github')) return { state: 'no-token', projects: [] };
  return cached('github', async () => {
    const repos = [];
    for (let page = 1; page <= 3; page++) {
      const batch = await getJSON(`${GH}/user/repos?affiliation=owner&sort=pushed&per_page=100&page=${page}`, ghHeaders());
      repos.push(...batch);
      if (batch.length < 100) break;
    }
    const projects = [];
    // 分批拉每个仓库最近 8 次构建；没有构建记录的仓库不显示。
    for (let i = 0; i < repos.length; i += 8) {
      const slice = repos.slice(i, i + 8);
      const results = await Promise.allSettled(slice.map(async (repo) => {
        const data = await getJSON(`${GH}/repos/${repo.full_name}/actions/runs?per_page=8`, ghHeaders());
        const runs = data.workflow_runs || [];
        if (!runs.length) return null;
        const history = runs.map((r) => ({
          id: String(r.id),
          title: r.display_title || r.name || '',
          workflow: r.name || '',
          branch: r.head_branch || '',
          phase: ghPhase(r),
          startedAt: r.run_started_at || r.created_at,
          finishedAt: r.updated_at && !isActive(ghPhase(r)) ? r.updated_at : null,
          url: r.html_url || '',
        }));
        return {
          id: repo.full_name,
          name: repo.name,
          fullName: repo.full_name,
          url: repo.html_url,
          latest: history[0],
          history,
          steps: null,
        };
      }));
      for (const r of results) if (r.status === 'fulfilled' && r.value) projects.push(r.value);
    }
    // 正在构建的项目补拉最新一次的步骤，卡片上直接显示进度。
    await Promise.allSettled(projects.filter((p) => isActive(p.latest.phase)).slice(0, 6).map(async (p) => {
      p.steps = await ghSteps(p.fullName, p.latest.id);
    }));
    projects.sort((a, b) => (isActive(b.latest.phase) - isActive(a.latest.phase)) || String(b.latest.startedAt).localeCompare(String(a.latest.startedAt)));
    return { state: 'ok', projects };
  });
}

// ---------- Codemagic ----------
const pick = (obj, ...keys) => { for (const k of keys) if (obj && obj[k] != null) return obj[k]; return null; };
const asArray = (data) => Array.isArray(data) ? data : (data?.items || data?.data || data?.builds || data?.applications || data?.apps || data?.teams || []);

async function cmSteps(buildId) {
  const data = await getJSON(`${CM}/builds/${encodeURIComponent(buildId)}/actions?page_size=100`, cmHeaders());
  return asArray(data).map((a) => ({
    name: a.name || a.type || '步骤',
    phase: cmPhase(a.status),
    startedAt: pick(a, 'started_at', 'startedAt'),
    finishedAt: pick(a, 'finished_at', 'finishedAt'),
  }));
}

function cmBuild(b) {
  const workflow = b.workflow && typeof b.workflow === 'object' ? (b.workflow.name || b.workflow.id || '') : (b.workflow || b.workflowId || b.workflow_id || '');
  return {
    id: String(pick(b, 'id', '_id')),
    title: pick(b, 'branch', 'tag') || workflow || '',
    workflow: String(workflow || ''),
    branch: b.branch || b.tag || '',
    phase: cmPhase(b.status),
    startedAt: pick(b, 'started_at', 'startedAt', 'created_at', 'createdAt'),
    finishedAt: pick(b, 'finished_at', 'finishedAt'),
    url: b.url || '',
    appId: String(pick(b, 'app_id', 'appId') || ''),
  };
}

async function codemagicProjects() {
  if (!tokenOf('codemagic')) return { state: 'no-token', projects: [] };
  return cached('codemagic', async () => {
    const appsData = await getJSON(`${CM}/user/apps?page_size=100`, cmHeaders());
    const apps = asArray(appsData).filter((a) => !a.archived);
    const byApp = new Map(apps.map((a) => [String(pick(a, 'id', '_id')), {
      id: String(pick(a, 'id', '_id')),
      name: a.name || a.appName || '未命名应用',
      fullName: a.name || a.appName || '',
      url: '',
      history: [],
      steps: null,
      lastBuildId: pick(a, 'last_build_id', 'lastBuildId'),
    }]));
    // 按团队拉最近构建，再按应用分组。
    let teams = [];
    try { teams = asArray(await getJSON(`${CM}/user/teams?page_size=100`, cmHeaders())); } catch {}
    for (const team of teams) {
      const teamId = pick(team, 'id', '_id');
      if (!teamId) continue;
      try {
        const builds = asArray(await getJSON(`${CM}/teams/${encodeURIComponent(teamId)}/builds?page_size=100`, cmHeaders()));
        for (const raw of builds) {
          const b = cmBuild(raw);
          const app = byApp.get(b.appId);
          if (app && !app.history.some((h) => h.id === b.id)) app.history.push(b);
        }
      } catch { /* 单个团队拉不到不挡其他团队 */ }
    }
    // 团队构建没覆盖到的应用，用它的 last_build_id 兜底拉最新一次。
    await Promise.allSettled([...byApp.values()].filter((a) => !a.history.length && a.lastBuildId).map(async (a) => {
      const b = cmBuild(await getJSON(`${CM}/builds/${encodeURIComponent(a.lastBuildId)}`, cmHeaders()));
      a.history.push(b);
    }));
    const projects = [...byApp.values()]
      .filter((a) => a.history.length)
      .map((a) => {
        a.history.sort((x, y) => String(y.startedAt || '').localeCompare(String(x.startedAt || '')));
        a.history = a.history.slice(0, 8);
        a.latest = a.history[0];
        delete a.lastBuildId;
        return a;
      });
    await Promise.allSettled(projects.filter((p) => isActive(p.latest.phase)).slice(0, 6).map(async (p) => {
      p.steps = await cmSteps(p.latest.id);
    }));
    projects.sort((a, b) => (isActive(b.latest.phase) - isActive(a.latest.phase)) || String(b.latest.startedAt || '').localeCompare(String(a.latest.startedAt || '')));
    return { state: 'ok', projects };
  });
}

// ---------- 令牌验证 ----------
async function verifyToken(platform, token) {
  if (platform === 'github') {
    await getJSON(`${GH}/user`, { Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' });
  } else {
    await getJSON(`${CM}/user/apps?page_size=1`, { 'x-auth-token': token });
  }
}

// ---------- HTTP ----------
function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => { buf += c; if (buf.length > 100_000) req.destroy(); });
    req.on('end', () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/status') {
      return send(res, 200, { github: tokenState('github'), codemagic: tokenState('codemagic') });
    }
    if (url.pathname === '/api/token' && req.method === 'POST') {
      const { platform, token } = await readBody(req);
      if (!['github', 'codemagic'].includes(platform) || !token || typeof token !== 'string') {
        return send(res, 400, { error: '参数不对：需要 platform 和 token。' });
      }
      try {
        await verifyToken(platform, token.trim());
      } catch (e) {
        return send(res, 400, { error: `验证没通过，令牌没有保存。平台返回：${e.message}` });
      }
      settings[platform + 'Token'] = token.trim();
      saveSettings(settings);
      clearCache();
      return send(res, 200, { ok: true, ...tokenState(platform) });
    }
    if (url.pathname === '/api/token' && req.method === 'DELETE') {
      const platform = url.searchParams.get('platform');
      if (!['github', 'codemagic'].includes(platform)) return send(res, 400, { error: '参数不对。' });
      delete settings[platform + 'Token'];
      saveSettings(settings);
      clearCache();
      return send(res, 200, { ok: true, ...tokenState(platform) });
    }
    if (url.pathname === '/api/github') return send(res, 200, await githubProjects());
    if (url.pathname === '/api/codemagic') return send(res, 200, await codemagicProjects());
    if (url.pathname === '/api/github/steps') {
      const repo = url.searchParams.get('repo') || '';
      const runId = url.searchParams.get('runId') || '';
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+$/.test(runId)) return send(res, 400, { error: '参数不对。' });
      return send(res, 200, { steps: await ghSteps(repo, runId) });
    }
    if (url.pathname === '/api/codemagic/steps') {
      const buildId = url.searchParams.get('buildId') || '';
      if (!buildId) return send(res, 400, { error: '参数不对。' });
      return send(res, 200, { steps: await cmSteps(buildId) });
    }
    // 静态文件
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.normalize(path.join(clientDir, rel));
    if (!file.startsWith(clientDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      return send(res, 404, { error: 'not found' });
    }
    return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
  } catch (e) {
    const code = e.status === 401 || e.status === 403 ? 401 : 502;
    return send(res, code, { error: `拉取失败：${e.message}。令牌可能失效或平台暂时不可用，检查后重试。` });
  }
});

server.listen(PORT, () => console.log(`项目构建进度已启动：http://localhost:${PORT}`));
