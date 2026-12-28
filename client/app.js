'use strict';
const $ = (s) => document.querySelector(s);
const PHASE_TEXT = { queued: '排队中', building: '构建中', success: '成功', failed: '失败', cancelled: '已取消', other: '已结束' };
const isActive = (p) => p === 'queued' || p === 'building';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let data = { github: null, codemagic: null };
let tokenStatus = null;
let activeTab = localStorage.getItem('buildProgress.tab') || 'github';
let userSwitched = false;
let lastUpdated = null;
let timer = null;
const expanded = new Set();
const stepsCache = new Map();

function relTime(iso) {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diff)) return '';
  const m = Math.floor(diff / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}
function duration(build) {
  if (!build?.startedAt) return '';
  const end = build.finishedAt ? new Date(build.finishedAt).getTime() : Date.now();
  const sec = Math.max(0, Math.floor((end - new Date(build.startedAt).getTime()) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  return m < 60 ? `${m} 分 ${sec % 60} 秒` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}
function colorFor(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) % 360;
  return `hsl(${h} 62% 46%)`;
}
async function api(path, options) {
  const res = await fetch(path, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `请求失败（${res.status}）`);
  return body;
}

function dotsHTML(project) {
  const recent = [...project.history].slice(0, 8).reverse(); // 左旧右新
  if (recent.length < 2) return '';
  const ok = recent.filter((b) => b.phase === 'success').length;
  const bad = recent.filter((b) => b.phase === 'failed').length;
  return `<div class="dots-wrap" title="最近 ${recent.length} 次构建：成功 ${ok} 次，失败 ${bad} 次">
    <div class="dots">${recent.map((b) => `<span class="dot ${b.phase}"></span>`).join('')}</div>
    <div class="dots-label">最近 ${recent.length} 次 · 左旧右新</div></div>`;
}

function stepsHTML(steps) {
  if (!steps) return '<p class="msg">正在读取步骤…</p>';
  if (!steps.length) return '<p class="msg">这次构建还没有步骤记录。</p>';
  const mark = { success: '✓', failed: '✕', building: '●', queued: '…', cancelled: '–', other: '–' };
  return `<ol class="steps">${steps.map((s) => `<li>
    <span class="mark ${s.phase}">${mark[s.phase] || '–'}</span>${esc(s.name)}
    <span class="when">${esc(PHASE_TEXT[s.phase] || '')}${s.startedAt ? ' · ' + esc(relTime(s.startedAt)) : ''}</span>
  </li>`).join('')}</ol>`;
}

function progressHTML(project) {
  const steps = project.steps;
  if (!steps?.length) return '';
  const done = steps.filter((s) => ['success', 'failed', 'cancelled', 'other'].includes(s.phase)).length;
  const current = steps.findIndex((s) => s.phase === 'building');
  const pct = Math.round((done / steps.length) * 100);
  const label = current >= 0 ? `第 ${current + 1} / 共 ${steps.length} 步` : `共 ${steps.length} 步，已完成 ${done} 步`;
  const cls = project.latest.phase === 'failed' ? 'bad' : (done === steps.length ? 'done' : '');
  return `<div class="progress ${cls}"><i style="width:${pct}%"></i></div><div class="msg">${label}</div>`;
}

function historyHTML(platform, project) {
  return `<div class="history">${project.history.map((b) => `
    <div class="history-row">
      <div><div>${esc(b.title || b.workflow || '构建')}</div>
      <div class="meta">${esc([b.workflow, b.branch, relTime(b.startedAt), duration(b)].filter(Boolean).join(' · '))}</div></div>
      <span class="phase ${b.phase}">${PHASE_TEXT[b.phase] || ''}</span>
    </div>`).join('')}</div>`;
}

function cardHTML(platform, project, big) {
  const b = project.latest;
  const key = `${platform}:${project.id}`;
  const open = big || expanded.has(key);
  const currentStep = project.steps?.find((s) => s.phase === 'building');
  return `<article class="card ${isActive(b.phase) ? 'active' : ''} ${b.phase === 'failed' ? 'failed' : ''} ${big ? '' : 'row'} ${open ? 'open' : ''}" data-key="${esc(key)}">
    <div class="card-head" ${big ? '' : `data-toggle="${esc(key)}"`}>
      <div class="avatar" style="background:${colorFor(project.name)}">${esc([...project.name][0]?.toUpperCase() || '?')}</div>
      <div class="card-title"><div class="name">${esc(project.name)}</div>
      <div class="sub">${esc(b.title || b.workflow || '')}</div></div>
      ${dotsHTML(project)}
      ${big ? '' : '<span class="chev">›</span>'}
    </div>
    ${open ? `
    <div class="tags">
      ${b.branch ? `<span class="tag">分支 ${esc(b.branch)}</span>` : ''}
      ${b.workflow ? `<span class="tag">${esc(b.workflow)}</span>` : ''}
      ${b.startedAt ? `<span class="tag">${esc(relTime(b.startedAt))}触发</span>` : ''}
    </div>
    <div class="status-box ${b.phase}">
      <div class="status-line"><b class="phase ${b.phase}">${PHASE_TEXT[b.phase] || ''}</b>
      <span>${isActive(b.phase) ? '已用' : '耗时'} ${esc(duration(b))}</span></div>
      ${currentStep ? `<div class="msg">正在：${esc(currentStep.name)}</div>` : ''}
      ${progressHTML(project)}
    </div>
    <div class="actions">
      <button type="button" data-steps="${esc(key)}">全部步骤</button>
      <button type="button" data-history="${esc(key)}">历史构建</button>
    </div>
    <div data-slot="steps">${expanded.has(key + ':steps') ? stepsHTML(stepsCache.get(key) ?? project.steps) : ''}</div>
    <div data-slot="history">${expanded.has(key + ':history') ? historyHTML(platform, project) : ''}</div>` : ''}
  </article>`;
}

function panelHTML(platform) {
  const d = data[platform];
  const label = platform === 'github' ? 'GitHub' : 'Codemagic';
  if (!d) return '<div class="skeleton"></div><div class="skeleton"></div>';
  if (d.error) return `<div class="notice">${esc(d.error)}</div>`;
  if (d.state === 'no-token') {
    return `<div class="empty">还没有接入 ${label}。<br>在下方填入你自己的令牌后，这里会自动显示你账号下全部有构建记录的项目。</div>`;
  }
  if (!d.projects.length) return `<div class="empty">${label} 账号下暂时没有有构建记录的项目。<br>没构建过的项目不会显示，第一次构建后会自动出现。</div>`;
  const big = d.projects.filter((p) => isActive(p.latest.phase));
  const rest = d.projects.filter((p) => !isActive(p.latest.phase));
  return `${big.map((p) => cardHTML(platform, p, true)).join('')}
    ${rest.length ? `<div class="grid">${rest.map((p) => cardHTML(platform, p, false)).join('')}</div>` : ''}`;
}

function render() {
  // 总览计数：两个平台每个项目最新一次，只显示非零。
  const latest = ['github', 'codemagic'].flatMap((p) => (data[p]?.projects || []).map((x) => ({ ...x.latest, project: x.name, platform: p })));
  const counts = { building: 0, queued: 0, failed: 0, success: 0 };
  for (const b of latest) if (counts[b.phase] != null) counts[b.phase]++;
  const building = latest.filter((b) => isActive(b.phase));
  $('#overview-sub').textContent = building.length
    ? `${building.length} 个项目正在构建 · ${building.map((b) => `${b.project}（${b.platform === 'github' ? 'GitHub' : 'Codemagic'}）`).join('、')}`
    : '现在没有正在构建的项目';
  $('#counts').innerHTML = [
    ['building', '构建中'], ['queued', '排队中'], ['failed', '失败'], ['success', '成功'],
  ].filter(([k]) => counts[k] > 0).map(([k, label]) => `<span class="count"><b>${counts[k]}</b>${label}</span>`).join('')
    || '<span class="count">暂无构建记录</span>';
  $('#updated').textContent = lastUpdated ? `上次更新 ${relTime(lastUpdated.toISOString())}` : '';

  for (const p of ['github', 'codemagic']) {
    const n = (data[p]?.projects || []).filter((x) => isActive(x.latest.phase)).length;
    const badge = $(`#tab-${p} .badge`);
    badge.hidden = n === 0;
    badge.textContent = `${n} 构建中`;
    $(`#tab-${p}`).setAttribute('aria-selected', String(activeTab === p));
  }
  document.querySelector('.tabs').dataset.active = activeTab;
  $('#panel').innerHTML = panelHTML(activeTab);
  renderTokens();
}

function tokenCard(platform) {
  const label = platform === 'github' ? 'GitHub' : 'Codemagic';
  const st = tokenStatus?.[platform];
  const hint = platform === 'github'
    ? '用只读令牌：仓库范围选全部仓库，Actions 权限选只读。令牌只存服务端，页面只显示末 4 位。'
    : '在 Codemagic 的 Account settings → API token 里拿。这个令牌不是只读权限（按账号角色能触发和取消构建），本页只用它查进度，永不触发、永不取消。令牌只存服务端，页面只显示末 4 位。';
  return `<div class="token-card">
    <h3>${label} 令牌${st?.configured ? `（已保存，末 4 位 ${esc(st.last4)}）` : ''}</h3>
    <p>${hint}不要把令牌发到聊天里，直接填在这里。</p>
    <div class="token-row">
      <input type="password" autocomplete="off" placeholder="粘贴 ${label} 令牌" data-token-input="${platform}">
      <button type="button" data-token-save="${platform}">保存并验证</button>
      ${st?.configured ? `<button type="button" class="ghost" data-token-clear="${platform}">清除</button>` : ''}
    </div>
    <div class="msg" data-token-msg="${platform}"></div>
  </div>`;
}
function renderTokens() {
  $('#token-panel').innerHTML = tokenCard('github') + tokenCard('codemagic');
}

async function load() {
  $('#refresh').classList.add('spinning');
  try {
    tokenStatus = await api('/api/status');
    const [gh, cm] = await Promise.allSettled([api('/api/github'), api('/api/codemagic')]);
    data.github = gh.status === 'fulfilled' ? gh.value : { error: gh.reason.message, projects: [] };
    data.codemagic = cm.status === 'fulfilled' ? cm.value : { error: cm.reason.message, projects: [] };
    lastUpdated = new Date();
    // 打开时自动落到正在构建的平台；用户手动切过之后不再自动跳。
    if (!userSwitched) {
      const active = ['github', 'codemagic'].find((p) => (data[p]?.projects || []).some((x) => isActive(x.latest.phase)));
      if (active) activeTab = active;
    }
  } catch (e) {
    $('#overview-sub').textContent = `读取失败：${e.message}`;
  } finally {
    $('#refresh').classList.remove('spinning');
    render();
  }
}

function setIntervalFromUI() {
  clearInterval(timer);
  const sec = Number($('#interval').value);
  localStorage.setItem('buildProgress.interval', String(sec));
  if (sec > 0) timer = setInterval(load, sec * 1000);
}

document.addEventListener('click', async (event) => {
  const tab = event.target.closest('#tab-github, #tab-codemagic');
  if (tab) {
    activeTab = tab.id.replace('tab-', '');
    userSwitched = true;
    localStorage.setItem('buildProgress.tab', activeTab);
    render();
    return;
  }
  const toggle = event.target.closest('[data-toggle]');
  if (toggle) {
    const key = toggle.dataset.toggle;
    expanded.has(key) ? expanded.delete(key) : expanded.add(key);
    render();
    return;
  }
  const stepsBtn = event.target.closest('[data-steps]');
  if (stepsBtn) {
    const key = stepsBtn.dataset.steps;
    const slotKey = key + ':steps';
    if (expanded.has(slotKey)) { expanded.delete(slotKey); render(); return; }
    expanded.add(slotKey);
    render();
    if (!stepsCache.has(key)) {
      const [platform, ...rest] = key.split(':');
      const projectId = rest.join(':');
      const project = (data[platform]?.projects || []).find((p) => p.id === projectId);
      try {
        const path = platform === 'github'
          ? `/api/github/steps?repo=${encodeURIComponent(project.fullName)}&runId=${encodeURIComponent(project.latest.id)}`
          : `/api/codemagic/steps?buildId=${encodeURIComponent(project.latest.id)}`;
        const { steps } = await api(path);
        stepsCache.set(key, steps);
        if (project) project.steps = steps;
      } catch (e) {
        stepsCache.set(key, []);
        alert(`步骤读取失败：${e.message}`);
      }
      render();
    }
    return;
  }
  const histBtn = event.target.closest('[data-history]');
  if (histBtn) {
    const key = histBtn.dataset.history + ':history';
    expanded.has(key) ? expanded.delete(key) : expanded.add(key);
    render();
    return;
  }
  const save = event.target.closest('[data-token-save]');
  if (save) {
    const platform = save.dataset.tokenSave;
    const input = document.querySelector(`[data-token-input="${platform}"]`);
    const msg = document.querySelector(`[data-token-msg="${platform}"]`);
    msg.className = 'msg'; msg.textContent = '正在验证…';
    try {
      await api('/api/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ platform, token: input.value }) });
      input.value = '';
      await load();
      const m2 = document.querySelector(`[data-token-msg="${platform}"]`);
      if (m2) { m2.className = 'msg ok'; m2.textContent = '保存成功，已开始自动发现你的项目。'; }
    } catch (e) {
      msg.className = 'msg err'; msg.textContent = e.message;
    }
    return;
  }
  const clear = event.target.closest('[data-token-clear]');
  if (clear) {
    await api(`/api/token?platform=${clear.dataset.tokenClear}`, { method: 'DELETE' });
    stepsCache.clear();
    await load();
  }
});

$('#refresh').addEventListener('click', load);
$('#interval').value = localStorage.getItem('buildProgress.interval') || '30';
$('#interval').addEventListener('change', setIntervalFromUI);
render();
load().then(setIntervalFromUI);
