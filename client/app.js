// 构建进度空间 — 前端（脱敏源码）
// 刷新只重画卡片区，不整页刷新；展开状态保存在 openState，刷新后不丢。
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const pad = (n) => String(n).padStart(2, "0");
const fmtTime = (iso) => { if (!iso) return ""; const d = new Date(iso); return `${d.getMonth()+1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const fmtClock = (iso) => { if (!iso) return ""; const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
function fmtDur(ms) {
  if (ms == null || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 1) return "不到1秒";
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60), r = s % 60;
  if (m < 60) return r ? `${m}分${r}秒` : `${m}分`;
  return `${Math.floor(m/60)}小时${m%60}分`;
}
const STATUS = { queued:["排队中","wait"], waiting:["等待中","wait"], requested:["排队中","wait"], pending:["排队中","wait"], in_progress:["构建中","run"] };
function statusOf(run) {
  if (!run) return ["暂无构建","wait"];
  if (run.status !== "completed") return STATUS[run.status] || [run.status,"run"];
  return { success:["成功","ok"], failure:["失败","bad"], cancelled:["已取消","wait"], skipped:["已跳过","wait"], timed_out:["超时","bad"] }[run.conclusion] || [run.conclusion || "已完成","wait"];
}
function stepIcon(s) {
  if (s.status === "in_progress") return '<span class="spin"></span>';
  if (s.status !== "completed") return "·";
  return { success:'<span class="ok">✓</span>', failure:'<span class="bad">✗</span>', skipped:"–", cancelled:"–" }[s.conclusion] || "·";
}
function stepRow(s) {
  const dur = s.startedAt && s.completedAt ? fmtDur(new Date(s.completedAt) - new Date(s.startedAt)) : (s.status === "in_progress" ? "进行中" : "");
  return `<div class="step"><span class="icon">${stepIcon(s)}</span>
    <span class="sname">${s.zh ? esc(s.zh) + " " : ""}<small>${esc(s.name)}</small></span>
    <span class="stime">${fmtClock(s.startedAt)}<br>${dur}</span></div>`;
}
const openState = {}; // repoName -> {steps:bool, history:bool, histSteps:{runId:steps}}
let lastData = null;

function cardHtml(p) {
  const st = openState[p.name] ||= { steps:false, history:false, histSteps:{} };
  if (p.error) return `<section class="card"><h2>${esc(p.name)}</h2><p class="err">${esc(p.error)}</p></section>`;
  const run = p.latest;
  if (!run) return `<section class="card"><h2>${esc(p.name)}</h2><p class="sub">还没有构建记录。</p></section>`;
  const [label, cls] = statusOf(run);
  const steps = run.steps || [];
  const current = steps.find((s) => s.status === "in_progress") || [...steps].reverse().find((s) => s.status === "completed") || steps[0];
  const end = run.jobCompletedAt || (run.status === "completed" ? run.updatedAt : new Date().toISOString());
  const queueMs = run.jobStartedAt ? new Date(run.jobStartedAt) - new Date(run.createdAt) : null;
  const buildMs = run.jobStartedAt ? new Date(end) - new Date(run.jobStartedAt) : null;
  const totalMs = new Date(end) - new Date(run.createdAt);
  const hist = (p.history || []).map((h) => {
    const [hl, hc] = statusOf(h);
    const hs = st.histSteps[h.id];
    return `<div class="hrow" data-hist="${p.repoIndex}:${h.id}">
      <span class="${hc}">${hl}</span> ${esc(h.commitMessage || h.title || "")}
      <div class="sub">${h.version ? esc(h.version) + " · " : ""}分支 ${esc(h.branch || "")} · ${fmtTime(h.createdAt)} 触发 · 点开看步骤</div>
      ${hs ? `<div class="steps">${hs.map(stepRow).join("")}</div>` : ""}</div>`;
  }).join("");
  return `<section class="card">
    <h2>${esc(p.name)}</h2>
    ${run.version ? `<div class="ver">${esc(run.version)}</div>` : ""}
    <div class="status ${cls}">${label}</div>
    <div>${esc(run.commitMessage || run.title || "")}</div>
    <div class="sub">分支 ${esc(run.branch || "")}<br>${fmtTime(run.createdAt)} 触发<br><a href="${esc(run.htmlUrl)}" target="_blank" rel="noopener">在 GitHub 看</a></div>
    <div class="dur">总耗时 ${fmtDur(totalMs)}${queueMs != null ? `<br><span class="sub">其中排队等机器 ${fmtDur(queueMs)}，拿到机器后构建 ${fmtDur(buildMs)}</span>` : ""}</div>
    ${steps.length ? `<div class="steps">${st.steps ? steps.map(stepRow).join("") : (current ? stepRow(current) : "")}</div>` : ""}
    <div class="btnrow">
      <button type="button" data-toggle="steps" data-name="${esc(p.name)}">${st.steps ? "收起步骤" : "展开全部步骤"}</button>
      <button type="button" data-toggle="history" data-name="${esc(p.name)}">${st.history ? "收起历史构建" : "历史构建"}</button>
    </div>
    ${st.history ? `<div class="hist">${hist || '<div class="sub">没有更早的构建。</div>'}</div>` : ""}
  </section>`;
}

function render(data) {
  lastData = data;
  document.title = data.title || "构建进度";
  $("#title").textContent = data.title || "构建进度";
  $("#updated").textContent = `上次更新 ${fmtClock(data.fetchedAt)}${data.stale ? "（数据可能过期：" + (data.staleReason || "GitHub 暂时拉不到") + "）" : ""}`;
  $("#quota").textContent = data.remaining == null ? "" : `GitHub 剩余额度 ${data.remaining} 次`;
  $("#cards").innerHTML = (data.projects || []).map(cardHtml).join("");
}

async function load() {
  try {
    const res = await fetch("/api/builds");
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "加载失败");
    render(data);
  } catch (e) {
    $("#updated").innerHTML = `<span class="err">加载失败：${esc(e.message)}</span>`;
  }
}
async function loadTokenBox() {
  try {
    const s = await (await fetch("/api/token-status")).json();
    $("#tokenBox").classList.toggle("hidden", !!(s.set && s.valid));
    if (s.set && !s.valid) $("#tokenHint").textContent = "已存的令牌失效了，重新生成一个只读令牌粘贴保存。";
  } catch { $("#tokenBox").classList.remove("hidden"); }
}

document.addEventListener("click", async (e) => {
  const t = e.target.closest("[data-toggle]");
  if (t && lastData) {
    const st = openState[t.dataset.name] ||= { steps:false, history:false, histSteps:{} };
    st[t.dataset.toggle] = !st[t.dataset.toggle];
    render(lastData);
    return;
  }
  const h = e.target.closest("[data-hist]");
  if (h && lastData && !e.target.closest("a")) {
    const [repoIndex, runId] = h.dataset.hist.split(":");
    const p = lastData.projects.find((x) => String(x.repoIndex) === repoIndex);
    if (!p) return;
    const st = openState[p.name] ||= { steps:false, history:true, histSteps:{} };
    if (st.histSteps[runId]) { delete st.histSteps[runId]; render(lastData); return; }
    h.insertAdjacentHTML("beforeend", '<div class="sub">正在拉步骤…</div>');
    try {
      const data = await (await fetch(`/api/run-steps?repoIndex=${repoIndex}&runId=${runId}`)).json();
      st.histSteps[runId] = data.steps || [];
    } catch { st.histSteps[runId] = []; }
    render(lastData);
  }
});

$("#now").addEventListener("click", load);
let timer = null;
function armTimer() {
  clearInterval(timer);
  const sec = Number($("#interval").value);
  if (sec > 0) timer = setInterval(load, sec * 1000);
}
$("#interval").addEventListener("change", armTimer);

$("#tokenSave").addEventListener("click", async () => {
  const token = $("#tokenInput").value.trim();
  $("#tokenMsg").textContent = "正在验证…";
  const res = await fetch("/api/token", { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({ token }) });
  const data = await res.json();
  if (res.ok) { $("#tokenInput").value = ""; $("#tokenMsg").textContent = "已保存。"; await loadTokenBox(); load(); }
  else $("#tokenMsg").innerHTML = `<span class="err">${esc(data.error || "保存失败")}</span>`;
});

load(); loadTokenBox(); armTimer();
