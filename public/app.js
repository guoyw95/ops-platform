/* 昇腾 FAE 算力运维平台 · 前端应用 */
'use strict';

/* ---------------------------------- 基础 ---------------------------------- */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtSize = (n) => {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${u[i]}`;
};

const state = {
  session: null, // 主主机（当前默认执行目标）
  sessions: {}, // 全部在线主机：id -> session（多机支持）
  tab: 'infer',
  step: { pinfo: 0, calc: 0, infer: 0, train: 0, acc: 0, perf: 0, tune: 0, trouble: 0, migrate: 0, kb: 0 },
  data: { pinfo: {}, calc: {}, infer: {}, train: {}, acc: {}, perf: {}, tune: {}, trouble: {}, migrate: {}, kb: {} }
};

/* ------------------------------ 多机辅助 ------------------------------ */
/** 全部已连接的 SSH 主机（排除演示模式） */
function sshHosts() {
  return Object.values(state.sessions).filter((s) => s.mode === 'ssh');
}
/** 在指定主机上执行（缺省主主机） */
async function runOn(script, sess, opts = {}) {
  return run(script, { ...opts, sessionId: sess ? sess.id : undefined });
}
/** 依次向所有 SSH 主机下发同一脚本，返回 [{session, r}] */
async function runEachHost(script, opts = {}) {
  const hosts = sshHosts();
  const results = [];
  for (const h of hosts) {
    if (!opts.silent) Console.write(`\n════ 节点 ${h.host} (${h.user}) ════\n`, 'k');
    const r = await runOn(script, h, { ...opts, silent: true });
    if (!opts.silent) {
      if (r.out) Console.write(r.out);
      if (r.err) Console.write(r.err, 'e');
      Console.end(r.code);
    }
    results.push({ session: h, r });
  }
  return results;
}

/* --------------------------------- 控制台 --------------------------------- */
const Console = {
  box: null, body: null, led: null, label: null,
  init() {
    this.box = $('#console'); this.body = $('#consoleBody');
    this.led = $('.console-led'); this.label = $('#consoleState');
    $('#btnToggleConsole').onclick = () => {
      this.box.classList.toggle('collapsed');
      $('#btnToggleConsole').textContent = this.box.classList.contains('collapsed') ? '展开' : '收起';
    };
    $('#btnClearConsole').onclick = () => this.clear();
    this.initResize();
    this.write('就绪。连接服务器后可执行命令，输出将实时显示在这里。\n');
  },
  /* 日志面板高度：向上拖变大 / 向下拖变小，双击恢复默认 */
  initResize() {
    const box = this.box, grip = $('#consoleResize');
    if (!grip) return;
    const DEFAULT_H = 230, MIN_H = 60;
    grip.addEventListener('dblclick', () => {
      box.style.height = ''; box.style.maxHeight = '';
      box.classList.remove('custom-h');
    });
    grip.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      const startY = ev.clientY;
      const startH = box.getBoundingClientRect().height;
      const maxH = Math.max(DEFAULT_H, Math.round(window.innerHeight * 0.72));
      box.classList.add('resizing');
      const move = (e) => {
        const h = Math.min(maxH, Math.max(MIN_H, Math.round(startH + (startY - e.clientY))));
        box.classList.add('custom-h');
        box.style.height = h + 'px';
      };
      const up = () => {
        box.classList.remove('resizing');
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  },
  write(text, cls = '') {
    if (!this.body) return;
    const span = document.createElement('span');
    if (cls) span.className = cls;
    span.textContent = text;
    this.body.appendChild(span);
    this.body.scrollTop = this.body.scrollHeight;
  },
  cmd(script) {
    this.write(`\n$ ${script.split('\n').slice(0, 3).join(' ; ')}${script.split('\n').length > 3 ? ' …' : ''}\n`, 'c');
  },
  busy() { if (this.led) this.led.className = 'console-led busy'; if (this.label) this.label.textContent = '执行中…'; },
  end(code) {
    if (!this.led) return;
    this.led.className = 'console-led ' + (code === 0 ? 'ok' : 'err');
    if (this.label) this.label.textContent = code === 0 ? '已完成' : `失败（exit ${code}）`;
  },
  clear() { if (this.body) this.body.textContent = ''; }
};

/* ------------------------------ 访问登录（平台层） ------------------------------ */
const AUTH_KEY = 'fae_auth_token';
const authToken = () => localStorage.getItem(AUTH_KEY) || '';
function authHeaders(extra = {}) {
  const t = authToken();
  return { ...extra, ...(t ? { Authorization: 'Bearer ' + t } : {}) };
}

/* --------------------------------- 请求层 --------------------------------- */
async function api(path, body = {}) {
  const res = await fetch(path, { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
  if (res.status === 401) { showAuthGate('登录已过期，请重新登录'); return { ok: false, authRequired: true, error: '未登录' }; }
  return res.json();
}

/** 流式执行远端脚本，返回 {code, out, err} */
async function run(script, opts = {}) {
  if (!state.session) { toast('请先连接服务器'); return { code: -1, out: '', err: '未连接' }; }
  const silent = !!opts.silent; // 静默模式：不写入执行日志、不改变状态灯
  if (!silent) { Console.cmd(script); Console.busy(); }
  let res;
  try {
    res = await fetch('/api/exec', {
      method: 'POST',
      headers: authHeaders({
        'Content-Type': 'application/json',
        ...(opts.sessionId ? { 'x-session-id': opts.sessionId } : {})
      }),
      body: JSON.stringify({ script, confirm: !!opts.confirm, timeout: opts.timeout || 180000 })
    });
  } catch (e) {
    Console.write('请求失败：' + e.message + '\n', 'e'); Console.end(1);
    return { code: -1, out: '', err: e.message };
  }
  if (res.status === 401) {
    Console.write('登录已过期，请重新登录\n', 'e'); Console.end(1);
    showAuthGate('登录已过期，请重新登录');
    return { code: 401, out: '', err: '未登录' };
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', out = '', err = '', code = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (msg.type === 'log') { out += msg.text; if (!silent) Console.write(msg.text); }
      else if (msg.type === 'error') { err += msg.text; if (!silent) Console.write(msg.text, 'e'); }
      else if (msg.type === 'exit') code = msg.code;
    }
  }
  if (!silent) Console.end(code);
  return { code, out, err };
}

/** 按钮 loading 包装 */
async function withBusy(btn, fn) {
  if (!btn) return fn();
  const html = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spin"></span>' + (btn.dataset.busyText || '执行中…');
  try { return await fn(); } finally { btn.disabled = false; btn.innerHTML = html; }
}

let toastTimer = null;
function toast(msg) {
  let el = $('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  requestAnimationFrame(() => el.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

/* --------------------------------- 弹窗 ---------------------------------- */
function openModal(html, wide = false) {
  const mask = $('#mask'); const modal = $('#modal');
  modal.className = 'modal' + (wide ? ' wide' : '');
  modal.innerHTML = html;
  mask.classList.add('show');
  return modal;
}
function closeModal() { $('#mask').classList.remove('show'); }
$('#mask') && ($('#mask').onclick = (e) => { if (e.target.id === 'mask') closeModal(); });

/** 通用确认弹窗：resolve(true)=确认 resolve(false)=取消 */
function confirmModal(title, sub, pre, okLabel = '确认', danger = false) {
  return new Promise((resolve) => {
    const m = openModal(`<h3>${esc(title)}</h3><p class="sub">${sub}</p>${pre ? `<pre class="raw">${esc(pre)}</pre>` : ''}
      <div class="modal-foot"><button class="btn ghost" id="cmNo">取消</button><button class="btn ${danger ? 'danger' : ''}" id="cmYes">${esc(okLabel)}</button></div>`);
    m.querySelector('#cmNo').onclick = () => { closeModal(); resolve(false); };
    m.querySelector('#cmYes').onclick = () => { closeModal(); resolve(true); };
  });
}

/** 检测容器内是否安装 ais_bench：pip3 list | grep ais_bench 有输出=已安装，无输出=未安装 */
async function aisDetect(c) {
  const r = await run(`docker exec ${c} bash -lc "pip3 list 2>/dev/null | grep ais_bench" | head -5`);
  const line = (r.out || '').split('\n').find((l) => /ais[-_]bench/i.test(l));
  if (!line) return { installed: false, path: null, line: '' };
  // 已安装 → 再取包路径用于读取配置（静默执行，不污染日志）
  const rp = await run(`docker exec ${c} bash -lc "python3 -c \\"import ais_bench, os; print('AIS_PATH', os.path.dirname(ais_bench.__file__))\\" 2>&1" | head -3`, { silent: true });
  const m = (rp.out || '').match(/AIS_PATH\s+(\S+)/);
  return { installed: true, path: m ? m[1] : null, line: line.trim() };
}

/** 从「实际推理」启动脚本解析服务参数（脚本可编辑，一律以脚本内容为准）
 *  --model            → 配置 path
 *  --served-model-name → 配置 model
 *  --port             → 配置 host_port
 * 兼容 --k v 与 --k=v 两种写法，自动去掉续行符 \ 与引号 */
function serveArgs() {
  const s = (state.data.infer && state.data.infer.serveScript) || '';
  const grab = (flag) => {
    const m = s.match(new RegExp('(?:^|\\s)' + flag + '(?:\\s*=\\s*|\\s+)([^\\s\\\\\'"]+)'));
    return m ? m[1] : '';
  };
  return { path: grab('--model'), model: grab('--served-model-name'), port: grab('--port') };
}

/** 用启动脚本解析出的服务参数替换 AISBench 配置里的 path / model / host_port */
function fillServeCfg(text) {
  const a = serveArgs();
  let t = text || '';
  const missing = [];
  const setKv = (key, val, quote) => {
    if (!val) return; // 脚本里没解析到就不改，保留原值
    const re = new RegExp(`(\\b${key}\\s*=\\s*)("[^"]*"|'[^']*'|[^,\\n#}]+)`);
    if (re.test(t)) {
      t = t.replace(re, (m0, eq, old) => eq + (quote || /^["']/.test(old) ? `"${val}"` : String(val)));
    } else {
      missing.push(`${key} = ${quote ? `"${val}"` : val}`);
    }
  };
  setKv('path', a.path, true);
  setKv('model', a.model, true);
  setKv('host_port', a.port, false);
  if (missing.length) t += `\n\n# [FAE] 以下字段在原配置中未找到，请手动加入 dict：\n# ${missing.join(', ')}\n`;
  return t;
}

/** 手动逐条安装弹窗：每条命令可编辑（默认原命令），一个「执行」按钮；点「重新检测」返回 true */
function aisInstallManual(c) {
  return new Promise((resolve) => {
    const steps = aisInstallSteps(c);
    const rows = steps.map((s, i) => `
      <div class="aisi-row">
        <div class="aisi-top">
          <span class="aisi-label">${esc(s[0])}</span>
          <span class="aisi-actions">
            <button class="btn ghost aisi-reset" data-i="${i}" title="恢复该命令默认值">恢复默认</button>
            <button class="btn ghost aisi-run" data-i="${i}">执行</button>
          </span>
        </div>
        <textarea class="aisi-cmd-input" data-i="${i}" rows="2" spellcheck="false">${esc(s[1])}</textarea>
        <div class="aisi-res" data-i="${i}"><span class="muted">未执行</span></div>
      </div>`).join('');
    const m = openModal(`<h3>容器内安装 ais_bench（手动逐条执行）</h3>
      <p class="sub">容器 <b>${esc(c)}</b> · 命令可直接修改（默认已填好），逐条点「执行」，成功后再点下一条；全部装完点「重新检测」。</p>
      <div class="aisi-list">${rows}</div>
      <div class="modal-foot"><button class="btn ghost" id="aiCancel">取消</button><button class="btn" id="aiRedetect">重新检测</button></div>`, true);
    const restoreMask = () => { $('#mask').onclick = (e) => { if (e.target.id === 'mask') closeModal(); }; };
    $('#mask').onclick = (e) => { if (e.target.id === 'mask') { closeModal(); restoreMask(); resolve(false); } };
    m.querySelector('#aiCancel').onclick = () => { closeModal(); restoreMask(); resolve(false); };
    m.querySelector('#aiRedetect').onclick = () => { closeModal(); restoreMask(); resolve(true); };
    const cmdOf = (i) => m.querySelector('.aisi-cmd-input[data-i="' + i + '"]').value.trim();
    m.querySelectorAll('.aisi-reset').forEach((btn) => {
      btn.onclick = () => {
        const i = +btn.dataset.i;
        m.querySelector('.aisi-cmd-input[data-i="' + i + '"]').value = steps[i][1];
        toast('已恢复该命令默认值');
      };
    });
    m.querySelectorAll('.aisi-run').forEach((btn) => {
      btn.onclick = () => withBusy(btn, async () => {
        const i = +btn.dataset.i;
        const cmd = cmdOf(i);
        if (!cmd) { toast('命令为空，请填写'); return; }
        const res = m.querySelector('.aisi-res[data-i="' + i + '"]');
        res.innerHTML = '<span class="muted">执行中…（输出见上方执行日志）</span>';
        const r = await run(cmd, { timeout: 600000 });
        res.innerHTML = r.code === 0
          ? '<div class="notice">✅ 执行成功</div>'
          : '<div class="notice bad">❌ 失败（退出码 ' + r.code + '），详见上方执行日志</div><pre class="raw">' + esc((r.err || r.out || '').slice(-1000)) + '</pre>';
      });
    });
  });
}

/** ais_bench 逐条安装步骤：[说明, 命令]，一条一条下发执行 */
function aisInstallSteps(c) {
  return [
    ['① 克隆源码仓库（GitHub，容器初始路径下）', `docker exec ${c} bash -c 'git clone https://github.com/AISBench/benchmark.git'`],
    ['② 源码安装 ais_bench', `docker exec ${c} bash -c 'cd benchmark && pip3 install -e ./ --use-pep517 -i https://pypi.tuna.tsinghua.edu.cn/simple'`],
    ['③ 安装依赖 requirements/api.txt', `docker exec ${c} bash -c 'cd benchmark && pip3 install -r requirements/api.txt -i https://pypi.tuna.tsinghua.edu.cn/simple'`],
    ['④ 安装依赖 requirements/extra.txt', `docker exec ${c} bash -c 'cd benchmark && pip3 install -r requirements/extra.txt -i https://pypi.tuna.tsinghua.edu.cn/simple'`],
    ['验证安装', `docker exec ${c} bash -lc "python3 -c \\"import ais_bench, os; print('AIS_PATH', os.path.dirname(ais_bench.__file__))\\""`]
  ];
}

/* -------------------------------- UI 片段 -------------------------------- */
function card(title, hint, body, headExtra = '') {
  return `<section class="card">
    <div class="card-head"><div><h3 class="card-title">${title}</h3>${hint ? `<p class="card-hint">${hint}</p>` : ''}</div><div>${headExtra}</div></div>
    ${body}
  </section>`;
}
function field(id, label, value = '', placeholder = '', tip = '', type = 'text') {
  return `<div class="field"><label for="${id}">${label}</label>
    <input id="${id}" type="${type}" value="${esc(value)}" placeholder="${esc(placeholder)}" />
    ${tip ? `<span class="tip">${tip}</span>` : ''}</div>`;
}
function select(id, label, options, value, tip = '') {
  return `<div class="field"><label for="${id}">${label}</label>
    <select id="${id}">${options.map((o) => `<option value="${esc(o)}"${o === value ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>
    ${tip ? `<span class="tip">${tip}</span>` : ''}</div>`;
}
function checklist(items) {
  if (!items.length) return '';
  return `<div class="checks">${items.map((i) => `<div class="check ${i.state || 'info'}">
    <span class="ic">${i.state === 'ok' ? '✓' : i.state === 'bad' ? '✕' : i.state === 'warn' ? '!' : 'i'}</span>
    <div class="check-main"><div class="check-title">${esc(i.title)}</div>${i.note ? `<div class="check-note">${esc(i.note)}</div>` : ''}</div>
  </div>`).join('')}</div>`;
}
function kv(list) {
  return `<dl class="kv">${list.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v == null || v === '' ? '—' : v)}</dd>`).join('')}</dl>`;
}
function raw(text, limit = 4000) {
  const t = String(text || '').slice(0, limit);
  return `<details><summary class="muted" style="cursor:pointer;margin-top:12px">查看原始输出</summary><pre class="raw">${esc(t)}</pre></details>`;
}
function sectionValue(id) { const el = $('#' + id); return el ? el.value.trim() : ''; }

/* -------------------- 容器名下拉（查询全部容器 + 输入正则过滤） -------------------- */
function containerField(id, value, tip) {
  return `<div class="field"><label for="${id}">容器名</label>
    <div class="img-wrap">
      <input id="${id}" type="text" value="${esc(value)}" placeholder="点 ▼ 查询服务器容器，或手输（输入内容可按正则筛容器）" autocomplete="off" />
      <button type="button" class="img-dd-btn" id="${id}Btn" title="列出服务器所有容器">▼</button>
      <div class="img-dd" id="${id}DD" style="display:none"></div>
    </div>
    <span class="tip">${tip || '点 ▼ 实时查询 docker ps -a 显示所有容器名；输入内容时按正则（不区分大小写）仅显示匹配的容器名'}</span></div>`;
}
/** 绑定容器查询下拉：点 ▼ 查询全部容器；输入框有内容时用正则过滤容器名 */
function bindContainerPicker(host, id, opts = {}) {
  const inp = $('#' + id, host), dd = $('#' + id + 'DD', host), btn = $('#' + id + 'Btn', host);
  if (!inp || !dd || !btn) return;
  const onPick = opts.onPick || (() => {});
  let all = null; // 缓存最近一次查询结果
  let loading = null;
  function matchList() {
    const kw = inp.value.trim();
    if (!kw) return all || [];
    let re = null;
    try { re = new RegExp(kw, 'i'); } catch { re = null; } // 非法正则时退化为包含匹配
    const low = kw.toLowerCase();
    return (all || []).filter((x) => (re ? re.test(x.name) : x.name.toLowerCase().includes(low)));
  }
  function render() {
    if (!all || !all.length) { dd.innerHTML = `<div class="img-opt empty">${all ? '服务器上没有容器' : '正在查询服务器容器…'}</div>`; return; }
    const list = matchList();
    const kw = inp.value.trim();
    dd.innerHTML = list.length
      ? list.map((x) => `<div class="img-opt" data-name="${esc(x.name)}"><b>${esc(x.name)}</b><span>${esc(x.status)}${x.image ? ' · ' + esc(x.image) : ''}</span></div>`).join('')
      : `<div class="img-opt empty">没有匹配正则「${esc(kw)}」的容器（共 ${all.length} 个）</div>`;
  }
  async function query(force) {
    if (all && !force) return all;
    if (!state.session || state.session.mode !== 'ssh') {
      all = null;
      dd.innerHTML = '<div class="img-opt empty">请先登录服务器（SSH）后再查询容器</div>';
      return null;
    }
    dd.innerHTML = '<div class="img-opt empty">正在查询服务器容器…</div>';
    const r = await run(`docker ps -a --format '{{.Names}}|{{.Status}}|{{.Image}}' 2>&1 | head -200`, { silent: true });
    const list = (r.out || '').split('\n').map((x) => x.trim()).filter((x) => x.includes('|')).map((x) => {
      const [name, status, image] = x.split('|');
      return { name, status: status || '', image: image || '' };
    }).filter((x) => x.name);
    all = list;
    if (!list.length) {
      const msg = ((r.out || r.err || '').split('\n').map((s) => s.trim()).filter(Boolean)[0] || 'docker 不可用');
      dd.innerHTML = `<div class="img-opt empty">未查询到容器：${esc(msg)}</div>`;
      return null;
    }
    return list;
  }
  btn.onclick = async (e) => {
    e.stopPropagation();
    if (dd.style.display === 'block') { dd.style.display = 'none'; return; }
    dd.style.display = 'block';
    btn.disabled = true;
    const list = await query(true);
    btn.disabled = false;
    if (list) render();
  };
  inp.addEventListener('input', async () => {
    onPick(inp.value.trim());
    if (!state.session || state.session.mode !== 'ssh') return;
    if (!all) {
      if (!loading) loading = query(false).finally(() => { loading = null; });
      await loading;
    }
    if (all && all.length) { dd.style.display = 'block'; render(); }
  });
  inp.addEventListener('change', () => onPick(inp.value.trim()));
  dd.addEventListener('click', (e) => {
    const opt = e.target.closest('.img-opt[data-name]');
    if (!opt) return;
    inp.value = opt.dataset.name;
    onPick(opt.dataset.name);
    dd.style.display = 'none';
  });
  document.addEventListener('click', (e) => { if (!dd.contains(e.target) && e.target !== btn) dd.style.display = 'none'; });
  return { refresh: () => query(true) };
}

/* ------------------------------ 连接（含门禁） ------------------------------ */
function connectModal() {
  const html = `
    <h3>登录昇腾服务器</h3>
    <p class="sub">输入服务器 IP 与密码登录（密码仅保存在本机服务内存，用于建立 SSH 连接，不会写入文件）。</p>
    <div class="grid c2">
      ${field('mHost', '服务器 IP / 主机名', '', '192.168.20.11', '填写要登录的服务器 IP 或主机名')}
      ${field('mPort', '端口', '22', '22')}
      ${field('mUser', '用户名', 'root', 'root / fae')}
      ${field('mPass', '登录密码', '', '服务器登录密码', '', 'password')}
    </div>
    <div class="divider"></div>
    <div class="notice">需要服务器 sshd 开启密码登录（<b class="mono">PasswordAuthentication yes</b>）。密码错误或连接失败会给出具体原因。</div>
    <div class="modal-foot">
      <button class="btn ghost" id="mDemo">使用演示模式</button>
      <button class="btn" id="mConnect">登录服务器</button>
    </div>`;
  const modal = openModal(html);
  modal.querySelector('#mDemo').onclick = async () => {
    await withBusy(modal.querySelector('#mDemo'), async () => {
      const r = await api('/api/connect', { mode: 'demo' });
      if (r.ok) { state.session = r.session; state.sessions = { [r.session.id]: r.session }; closeModal(); renderAll(); toast('已进入演示模式'); }
    });
  };
  modal.querySelector('#mConnect').onclick = async () => {
    const payload = { mode: 'ssh', host: sectionValue('mHost'), port: Number(sectionValue('mPort') || 22), user: sectionValue('mUser') || 'root', password: modal.querySelector('#mPass').value };
    if (!payload.host) { toast('请填写服务器 IP'); return; }
    if (!payload.password) { toast('请填写登录密码'); return; }
    await withBusy(modal.querySelector('#mConnect'), async () => {
      Console.busy();
      const r = await api('/api/connect', payload);
      Console.end(r.ok ? 0 : 1);
      if (r.ok) {
        state.session = r.session;
        state.sessions[r.session.id] = r.session;
        Console.write(`已连接 ${r.session.host}（${r.session.user}）${sshHosts().length > 1 ? ` · 集群共 ${sshHosts().length} 台在线` : ''}\n`, 'k');
        closeModal(); renderAll(); toast('登录成功');
      } else {
        Console.write(String(r.error || '登录失败') + '\n', 'e');
        toast(r.error || '登录失败');
        if (r.raw) Console.write(r.raw + '\n', 'e');
      }
    });
  };
}

function disconnect() {
  api('/api/disconnect').then(() => {
    state.session = null;
    state.sessions = {};
    renderAll();
    toast('已断开全部连接');
  });
}

/* ------------------------------ 主机管理（多机） ------------------------------ */
function hostsModal() {
  const html = `
    <h3>主机管理 · 多机集群</h3>
    <p class="sub">可同时接入多台昇腾服务器（每台填写 IP 与密码登录）：最近连接的自动成为「主主机」，其余为工作节点。环境检查、容器创建可广播到全部节点。</p>
    <div id="hmList"></div>
    <div class="divider"></div>
    <div class="grid c2">
      ${field('hmHost', '新增主机 / IP', '', '192.168.20.12')}
      ${field('hmPort', '端口', '22', '22')}
      ${field('hmUser', '用户名', 'root', 'root')}
      ${field('hmPass', '登录密码', '', '服务器登录密码', '', 'password')}
    </div>
    <div class="modal-foot">
      <button class="btn" id="hmAdd">登录并加入集群</button>
    </div>`;
  const modal = openModal(html);
  const renderList = () => {
    const list = Object.values(state.sessions);
    modal.querySelector('#hmList').innerHTML = list.length ? list.map((s) => `
      <div class="rule" style="margin-bottom:8px">
        <div class="rule-head">
          <span class="tag">${s.id === (state.session && state.session.id) ? '主主机' : '工作节点'}</span>
          <b>${esc(s.host)}</b>
          <span class="muted" style="margin-left:auto">${esc(s.user)} · ${esc(s.banner || '')}</span>
        </div>
        <div class="rule-body" style="display:flex;gap:8px">
          ${s.id !== (state.session && state.session.id) && s.mode === 'ssh' ? '<button class="btn sm ghost hm-primary" data-id="' + esc(s.id) + '">设为主主机</button>' : ''}
          ${s.mode === 'ssh' ? '<button class="btn sm ghost hm-drop" data-id="' + esc(s.id) + '">断开该机</button>' : ''}
        </div>
      </div>`).join('') : '<div class="empty">暂无在线主机，请在下方连接</div>';
    $$('.hm-primary', modal).forEach((b) => (b.onclick = async () => {
      const r = await api('/api/hosts/primary', { id: b.dataset.id });
      if (r.ok) { state.session = state.sessions[r.primary]; renderList(); renderAll(); toast('已切换主主机'); }
    }));
    $$('.hm-drop', modal).forEach((b) => (b.onclick = async () => {
      const r = await api('/api/hosts/disconnect', { id: b.dataset.id });
      if (r.ok) {
        delete state.sessions[b.dataset.id];
        if (r.primary && state.sessions[r.primary]) state.session = state.sessions[r.primary];
        else if (!Object.keys(state.sessions).length) { state.session = null; }
        renderList(); renderAll();
      }
    }));
  };
  renderList();
  modal.querySelector('#hmAdd').onclick = async () => {
    const host = sectionValue('hmHost');
    const password = modal.querySelector('#hmPass').value;
    if (!host) { toast('请填写服务器 IP'); return; }
    if (!password) { toast('请填写登录密码'); return; }
    await withBusy(modal.querySelector('#hmAdd'), async () => {
      const r = await api('/api/connect', { mode: 'ssh', host, port: Number(sectionValue('hmPort') || 22), user: sectionValue('hmUser') || 'root', password });
      if (r.ok) {
        state.session = r.session; state.sessions[r.session.id] = r.session;
        renderList(); renderAll();
        Console.write(`已加入节点 ${r.session.host} · 集群 ${sshHosts().length} 台\n`, 'k');
        toast('节点已加入集群');
      } else { toast(r.error || '登录失败'); }
    });
  };
}

function refreshHostsFromServer() {
  return api('/api/hosts').then((r) => {
    if (r.ok) {
      state.sessions = {};
      r.hosts.forEach((h) => { state.sessions[h.id] = { ...h }; });
      if (r.primary && state.sessions[r.primary]) state.session = state.sessions[r.primary];
    }
  }).catch(() => {});
}

/* ------------------------------ 步骤条 & 框架 ------------------------------ */
const TABS = {
  pinfo: {
    name: '产品信息', crumb: '设备 · 产品信息',
    desc: '昇腾 Atlas 全系列芯片 / 板卡 / 服务器 / 超节点介绍与选型参考',
    steps: [
      { key: 'pintro', label: '产品总览' },
      { key: 'pspec', label: '详细规格' }
    ]
  },
  calc: {
    name: '算力计算', crumb: '设备 · 算力计算',
    desc: '根据模型规模、精度、并发估算所需算力卡数量与训练时长',
    steps: [
      { key: 'cinf', label: '推理算力' },
      { key: 'ctra', label: '训练算力' }
    ]
  },
  infer: {
    name: '推理部署', crumb: '推理部署',
    desc: '环境检查 → 权重校验 → 容器创建 → 推理服务 → 精度测试 → 性能测试 → 一键总结',
    steps: [
      { key: 'env', label: '环境检查' },
      { key: 'model', label: '选择权重' },
      { key: 'container', label: '创建容器' },
      { key: 'serve', label: '实际推理' },
      { key: 'accTest', label: '精度测试' },
      { key: 'perfTest', label: '性能测试' },
      { key: 'summary', label: '一键总结' }
    ]
  },
  train: {
    name: '训练任务', crumb: '训练任务',
    desc: '环境检查 → 权重转换 → 数据预处理 → 启动训练 → 训练监控 → 验证总结',
    steps: [
      { key: 'tenv', label: '环境检查' },
      { key: 'tckpt', label: '权重转换' },
      { key: 'tdata', label: '数据预处理' },
      { key: 'trun', label: '启动训练' },
      { key: 'tmon', label: '训练监控' },
      { key: 'tsum', label: '验证总结' }
    ]
  },
  tune: {
    name: '性能调优', crumb: '性能调优',
    desc: '基线采集 → 数据解析 → 瓶颈诊断 → 自动寻优 → 调优执行 → 复测对比',
    steps: [
      { key: 'ubase', label: '基线采集' },
      { key: 'uparse', label: '数据解析' },
      { key: 'udiag', label: '瓶颈诊断' },
      { key: 'uauto', label: '自动寻优' },
      { key: 'uapply', label: '调优执行' },
      { key: 'uverify', label: '复测对比' }
    ]
  },
  trouble: {
    name: '故障排查', crumb: '故障排查',
    desc: '采集报错 → 智能诊断 → 一键修复 → 排查报告',
    steps: [
      { key: 'terr', label: '采集报错' },
      { key: 'tdiag', label: '智能诊断' },
      { key: 'tfix', label: '一键修复' },
      { key: 'treport', label: '排查报告' }
    ]
  },
  migrate: {
    name: '模型迁移', crumb: '模型迁移',
    desc: '大模型迁移（LLM → 昇腾推理） · 小模型迁移（ONNX → OM 离线推理）',
    steps: [
      { key: 'llm', label: '大模型迁移' },
      { key: 'small', label: '小模型迁移' }
    ]
  },
  acc: {
    name: '精度测试', crumb: '精度测试',
    desc: '独立页（与推理部署 Step5 功能一致）：检查容器内 ais_bench → 选择数据集/样本 → 修改模型配置 → 运行精度评估',
    steps: [
      { key: 'accPage', label: '精度测试' },
      { key: 'accSummary', label: '一键总结' }
    ]
  },
  perf: {
    name: '性能测试', crumb: '性能测试',
    desc: '独立页（与推理部署 Step6 功能一致）：随机数据集配置 → 流式模型配置 → 压测 → 吞吐 / TTFT / TPOT 指标解析',
    steps: [
      { key: 'perfPage', label: '性能测试' },
      { key: 'perfSummary', label: '一键总结' }
    ]
  },
  kb: {
    name: '知识库', crumb: '知识库',
    desc: 'FAQ 上传管理 → 智能检索（一键修复） → 外接智能体全网搜索',
    steps: [
      { key: 'kbmgr', label: 'FAQ 管理' },
      { key: 'kbsearch', label: '智能检索' }
    ]
  }
};

const icons = {
  infer: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 7h16M4 12h10M4 17h7"/><circle cx="18" cy="16.5" r="2.5"/></svg>',
  train: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M3 17l5-6 4 3 4-6 5 4"/><path d="M3 21h18"/></svg>',
  tune: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/></svg>',
  trouble: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 3l9 16H3z"/><path d="M12 9v4M12 16h.01"/></svg>',
  kb: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 5a2 2 0 012-2h6v18H6a2 2 0 01-2-2V5z"/><path d="M12 3h6a2 2 0 012 2v14a2 2 0 01-2 2h-6"/><path d="M7 7h2M7 11h2"/></svg>',
  pinfo: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3" y="3" width="18" height="7" rx="1.5"/><rect x="3" y="14" width="18" height="7" rx="1.5"/><circle cx="7" cy="6.5" r="1"/><circle cx="7" cy="17.5" r="1"/><path d="M11 6.5h6M11 17.5h6"/></svg>',
  calc: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="4" y="2.5" width="16" height="19" rx="2"/><path d="M8 6.5h8"/><path d="M8 11h.01M12 11h.01M16 11h.01M8 15h.01M12 15h.01M16 15h.01M8 19h.01M12 19h.01M16 19h.01"/></svg>',
  migrate: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3" y="4" width="6" height="6" rx="1"/><rect x="15" y="14" width="6" height="6" rx="1"/><path d="M9 7h6M15 7l-2.5-2.5M15 7l-2.5 2.5"/><path d="M15 17H9M9 17l2.5-2.5M9 17l2.5 2.5"/></svg>',
  acc: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.5 2.5L16 9.5"/></svg>',
  perf: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/><path d="M20 5l-4 4"/></svg>'
};

const BUILDERS = {}; // 步骤构建器注册表（须在所有 BUILDERS.xxx 赋值之前声明）

/* ================================== 知识库 ================================== */
const KB_TEMPLATE = `[
  {
    "title": "HCCL 集合通信超时",
    "question": "HCCL execute failed, ret code is 4, wait timeout",
    "keywords": ["HCCL", "超时", "timeout"],
    "solution": "1) 核查各卡进程是否全部拉起；2) hccl_test 环回测试；3) 检查防火墙与网卡状态。",
    "commands": ["ps -ef | grep torchrun | grep -v grep", "npu-smi info | head -30"]
  }
]`;

function kbEntryHtml(e, opts = {}) {
  const del = opts.del ? `<button class="btn sm ghost kb-del" data-id="${esc(e.id)}">删除</button>` : '';
  return `<div class="rule">
    <div class="rule-head"><span class="tag">KB</span><b>${esc(e.title)}</b>
      <span class="muted" style="margin-left:auto">${e.score != null ? `匹配度 ${e.score} · ` : ''}来源 ${esc(e.source || 'manual')}${del}</span></div>
    <div class="rule-body">
      ${e.question ? `<div class="muted">问题 / 症状</div><div class="evidence">${esc(e.question)}</div>` : ''}
      ${e.keywords && e.keywords.length ? `<p style="margin-top:8px">${e.keywords.map((k) => `<span class="tag">${esc(k)}</span>`).join(' ')}</p>` : ''}
      ${e.solution ? `<p style="margin-top:8px"><span class="muted">解决方案：</span>${esc(e.solution).replace(/\n/g, '<br>')}</p>` : ''}
      ${(e.commands || []).length ? `<div class="muted" style="margin-top:8px">修复命令（可一键执行）</div>` : ''}
      ${(e.commands || []).map((c) => `<div class="evidence" style="display:flex;gap:8px;align-items:center"><code style="flex:1;white-space:pre-wrap">${esc(c)}</code><button class="btn sm kb-run" data-cmd="${esc(c)}">执行</button></div>`).join('')}
      <div class="kb-exec"></div>
    </div>
  </div>`;
}

function bindKbRun(root) {
  $$('.kb-run', root).forEach((b) => {
    b.onclick = () => withBusy(b, async () => {
      const r = await run(b.dataset.cmd, { confirm: true });
      const zone = b.closest('.rule') && b.closest('.rule').querySelector('.kb-exec');
      if (zone) zone.innerHTML = `<div class="muted" style="margin-top:6px">执行结果（exit ${r.code}）</div><pre class="raw">${esc(r.out || r.err)}</pre>`;
    });
  });
}

function kbWebHtml(wr) {
  let h = '';
  if (wr.answer) h += `<div class="divider"></div><div class="muted">🤖 智能体分析结论</div><pre class="raw">${esc(wr.answer)}</pre>`;
  const rs = wr.results || [];
  h += `<div class="divider"></div><div class="muted">🌐 全网搜索结果（${rs.length} 条${wr.llmConfigured === false ? ' · 未配置智能体接口，仅搜索结果' : ''}，可沉淀到知识库）</div>`;
  h += rs.map((r, i) => `<div class="rule"><div class="rule-head"><b>${i + 1}. ${esc(r.title)}</b></div>
    <div class="rule-body">
      <div class="evidence"><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.url)}</a></div>
      ${r.snippet ? `<p class="muted">${esc(r.snippet)}</p>` : ''}
      <button class="btn sm ghost kb-save" data-title="${esc(r.title)}" data-url="${esc(r.url)}" data-snippet="${esc(r.snippet)}">沉淀为 FAQ</button>
    </div></div>`).join('');
  if (!rs.length && !wr.answer) h += '<div class="empty">智能体未返回结果（网络受限或未配置 LLM 接口）。可在下方“外接智能体设置”配置 OpenAI 兼容接口后重试。</div>';
  return h;
}

function bindKbSave(root, query) {
  $$('.kb-save', root).forEach((b) => {
    b.onclick = () => withBusy(b, async () => {
      const r = await api('/api/kb/add', {
        title: b.dataset.title, question: query,
        solution: (b.dataset.snippet || '') + (b.dataset.url ? '\n参考: ' + b.dataset.url : ''),
        keywords: [], commands: [], source: 'web'
      });
      toast(r.ok ? '已沉淀到知识库' : '保存失败：' + (r.error || ''));
      if (r.ok) b.textContent = '✓ 已沉淀'; b.disabled = true;
    });
  });
}

BUILDERS.kbmgr = (host) => {
  host.innerHTML = card('FAQ 管理 · 知识库', '上传历史 FAQ（JSON / CSV / Markdown / TXT），作为智能诊断与一键修复的依据',
    `<div class="grid c2">
      <div class="field"><label>上传 FAQ 文件</label>
        <input id="kbFile" type="file" accept=".json,.csv,.md,.txt,.markdown,.docx" />
        <span class="tip">Word(.docx)：标题样式段落=条目标题 / JSON 数组 / CSV（title,question,keywords,solution,commands 列）/ 编号分块（1. 标题，下接 参考链接：xxx、缩进或 \`\`\` 包裹的命令块）/ Markdown·TXT 分块（问题：xxx 方案：xxx 命令：代码块），同名条目自动去重</span></div>
      <div class="field"><label>知识库操作</label>
        <div class="btn-row">
          <button class="btn ghost" id="kbTemplate">查看格式模板</button>
          <button class="btn ghost" id="kbExport">导出知识库</button>
          <button class="btn ghost" id="kbRefresh">刷新列表</button>
        </div>
        <div id="kbTemplateBox" style="margin-top:8px"></div></div>
     </div>
     <div class="divider"></div>
     <div class="muted">手动新增 FAQ</div>
     <div class="grid c2" style="margin-top:8px">
      ${field('kTitle', '标题', '', 'HCCL 超时处理')}
      ${field('kKeywords', '关键词（逗号分隔）', '', 'HCCL,超时,timeout')}
     </div>
     <div class="grid c2" style="margin-top:10px">
      ${field('kQuestion', '问题 / 报错现象', '', 'HCCL execute failed, ret code is 4')}
      ${field('kSolution', '解决方案', '', '核查进程、连通性、防火墙…')}
     </div>
     <div class="field" style="margin-top:10px"><label>修复命令（每行一条，可留空）</label>
       <textarea id="kCommands" rows="3" spellcheck="false" placeholder="npu-smi info | head -30"></textarea></div>
     <div class="btn-row" style="margin-top:10px"><button class="btn" id="kbAdd">新增条目</button></div>
     <div class="divider"></div>
     <div class="row-between"><div class="muted">已有条目</div><span class="muted" id="kbCount"></span></div>
     <div id="kbList" style="margin-top:8px"></div>`);

  const list = $('#kbList', host);
  async function refresh() {
    const r = await api('/api/kb/list', {});
    const entries = r.entries || [];
    $('#kbCount', host).textContent = `共 ${entries.length} 条`;
    list.innerHTML = entries.length ? entries.map((e) => kbEntryHtml(e, { del: true })).join('') : '<div class="empty">知识库为空。上传 FAQ 文件或手动新增。</div>';
    bindKbRun(list);
    $$('.kb-del', list).forEach((b) => {
      b.onclick = () => withBusy(b, async () => {
        if (!confirm('删除该条 FAQ？')) return;
        await api('/api/kb/delete', { id: b.dataset.id });
        refresh();
      });
    });
  }
  refresh();

  $('#kbFile', host).addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const send = (payload) => withBusy(e.target, async () => {
      const r = await api('/api/kb/import', payload);
      if (r.error) { toast('导入失败：' + r.error); return; }
      toast(`导入完成：解析 ${r.parsed} 条，新增 ${r.added} 条（同名去重）`);
      refresh();
    });
    if (/\.docx$/i.test(f.name)) {
      const rd = new FileReader();
      rd.onload = () => {
        // ArrayBuffer → base64
        const bytes = new Uint8Array(rd.result);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        send({ filename: f.name, content: btoa(bin), encoding: 'base64' });
      };
      rd.readAsArrayBuffer(f);
    } else {
      const rd = new FileReader();
      rd.onload = () => send({ filename: f.name, content: rd.result });
      rd.readAsText(f, 'utf-8');
    }
  });

  $('#kbTemplate', host).onclick = () => {
    $('#kbTemplateBox', host).innerHTML = `<pre class="raw">${esc(KB_TEMPLATE)}</pre>`;
  };
  $('#kbExport', host).onclick = async () => {
    const r = await fetch('/api/kb/export', { headers: authHeaders() });
    if (r.status === 401) { showAuthGate('登录已过期，请重新登录'); return; }
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'faq-kb.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  $('#kbRefresh', host).onclick = () => withBusy($('#kbRefresh', host), () => refresh());

  $('#kbAdd', host).onclick = () => withBusy($('#kbAdd', host), async () => {
    const payload = {
      title: sectionValue('kTitle').trim(),
      question: sectionValue('kQuestion').trim(),
      keywords: sectionValue('kKeywords').split(/[,，;；\s]+/).filter(Boolean),
      solution: sectionValue('kSolution').trim(),
      commands: $('#kCommands', host).value.split('\n').map((s) => s.trim().replace(/^\$\s*/, '')).filter(Boolean),
      source: 'manual'
    };
    if (!payload.title && !payload.question) { toast('请至少填写 标题 或 问题'); return; }
    const r = await api('/api/kb/add', payload);
    if (r.error) { toast('新增失败：' + r.error); return; }
    toast('已新增 FAQ 条目');
    ['kTitle', 'kKeywords', 'kQuestion', 'kSolution'].forEach((id) => { $('#' + id, host).value = ''; });
    $('#kCommands', host).value = '';
    refresh();
  });
};

BUILDERS.kbsearch = (host) => {
  const d = state.data.kb;
  const trouble = state.data.trouble;
  host.innerHTML = card('智能检索 · 知识库', '本地 FAQ 匹配（命中 → 一键修复）→ 未命中 → 外接智能体全网搜索',
    `<div class="field"><label>报错信息 / 问题描述</label>
       <textarea id="sQ" rows="6" spellcheck="false" placeholder="粘贴报错日志或描述问题……">${esc(d.lastQuery || (trouble.text || '').slice(0, 2000))}</textarea></div>
     <div class="btn-row" style="margin-top:10px">
       <button class="btn" id="sGo">本地知识库检索</button>
       <button class="btn ghost" id="sWeb">外接智能体全网搜索</button>
     </div>
     <div id="sOut"></div>
     <div class="divider"></div>
     <div class="row-between"><div class="muted">外接智能体设置（OpenAI 兼容接口，可选）</div>
       <button class="btn sm ghost" id="sCfgLoad">读取配置</button></div>
     <div class="grid c3" style="margin-top:8px">
      ${field('sApi', 'Base URL', d.optApi || '', 'https://api.xxx.com/v1')}
      ${field('sModel', '模型名', d.optModel || '', 'deepseek-chat / qwen-plus / glm-4…')}
      ${field('sKey', 'API Key', '', 'sk-…')}
     </div>
     <div class="btn-row" style="margin-top:8px"><button class="btn ghost" id="sCfgSave">保存智能体配置</button>
       <span class="tip">配置后“外接智能体”会先由大模型给出诊断与修复步骤，再附全网搜索结果；不配置则仅返回搜索结果</span></div>`);

  const out = $('#sOut', host);
  const q = () => $('#sQ', host).value.trim();

  $('#sGo', host).onclick = () => withBusy($('#sGo', host), async () => {
    const query = q();
    if (!query) { toast('请输入报错信息或问题描述'); return; }
    d.lastQuery = query;
    out.innerHTML = '<div class="muted">检索本地知识库…</div>';
    const r = await api('/api/kb/search', { query });
    const hits = r.entries || [];
    out.innerHTML = hits.length
      ? `<div class="muted">📚 命中 ${hits.length} 条 FAQ（按匹配度排序，可一键执行修复命令）</div>` + hits.map((e) => kbEntryHtml(e)).join('')
      : `<div class="notice">本地知识库未命中相似问题（匹配度过低）。可点“外接智能体全网搜索”。</div>`;
    bindKbRun(out);
  });

  $('#sWeb', host).onclick = () => withBusy($('#sWeb', host), async () => {
    const query = q();
    if (!query) { toast('请输入报错信息或问题描述'); return; }
    d.lastQuery = query;
    out.innerHTML = '<div class="muted">智能体检索中（全网搜索 + 智能体分析，最长约 60 秒）…</div>';
    const wr = await api('/api/kb/web', { query: query.slice(0, 3000) });
    if (wr.error) { out.innerHTML = `<div class="notice bad">智能体调用失败：${esc(wr.error)}</div>`; return; }
    out.innerHTML = kbWebHtml(wr);
    bindKbSave(out, query.slice(0, 120));
  });

  $('#sCfgLoad', host).onclick = () => withBusy($('#sCfgLoad', host), async () => {
    const r = await api('/api/kb/settings', {});
    $('#sApi', host).value = (r.settings.llm.baseUrl || '');
    $('#sModel', host).value = (r.settings.llm.model || '');
    $('#sKey', host).value = '';
    toast('已读取配置（API Key 不回显）');
  });
  $('#sCfgSave', host).onclick = () => withBusy($('#sCfgSave', host), async () => {
    const llm = { baseUrl: sectionValue('sApi').trim(), model: sectionValue('sModel').trim() };
    const key = sectionValue('sKey').trim();
    if (key) llm.apiKey = key;
    const r = await api('/api/kb/settings', { llm });
    if (r.ok) { d.optApi = llm.baseUrl; d.optModel = llm.model; toast('智能体配置已保存'); }
    else toast('保存失败');
  });
};

/* ============================== 模型迁移 ============================== */

BUILDERS.llm = (host) => {
  host.innerHTML = card('大模型迁移 · GPU/HF → 昇腾 NPU', '整理自昇腾社区官方文档与实战案例：迁移路径选型 → 权重准备 → 脚本适配 → 精度对齐 → 服务化',
    `<div class="rule"><div class="rule-head"><b>① 迁移路径选型（先定路线再动手）</b></div><div class="rule-body">
      <p><b>vLLM-Ascend 路线（推荐先跑通）</b>：直接加载 HuggingFace 格式 safetensors，无需手动转换权重，验证业务最快。</p>
      <p><b>MindIE 路线（性能优化阶段）</b>：不能直接读 HF 权重，需用官方脚本转换为 MindIE 格式（类似 TensorRT-LLM 转 engine），支持 W8A8 等量化模式，转换内置精度处理。</p>
      <p><b>torch_npu 原生路线（训练/自定义推理）</b>：GPU→NPU 接口替换 + 分布式改造，配合混合精度适配。</p>
      <p><b>ATB 加速库路线（深度适配）</b>：基于 ATB 算子与组图接口构建等价计算图，需模型迁移分析 → 框架接口调用 → 测试验证。</p>
    </div></div>
    <div class="rule"><div class="rule-head"><b>② 迁移前分析与环境检查</b></div><div class="rule-body">
      <p>调研模型在 GPU 上的精度/性能基线（留作对照）；用 PyTorch Analyse（msit 工具链）采集算子清单，识别不支持算子，评估可行性。</p>
      <p>版本配套是第一大坑：<b>CANN ↔ torch_npu ↔ transformers/torch 必须对照官方版本配套表</b>，不匹配会导致加载报错、算子缺失。</p>
      <pre class="raw"># 版本检查（连接服务器后可直接执行）
npu-smi info | head -12
cat /usr/local/Ascend/ascend-toolkit/latest/version.cfg 2>/dev/null || ls /usr/local/Ascend/
pip list 2>/dev/null | grep -E "torch|vllm|transformers|mindie" | head -10</pre>
    </div></div>
    <div class="rule"><div class="rule-head"><b>③ 权重准备与转换</b></div><div class="rule-body">
      <p>国内从 ModelScope 下载；下载后确认目录含 <b>config.json、tokenizer.json、model.safetensors.index.json</b>（转换强制依赖）。</p>
      <pre class="raw">pip install modelscope
modelscope download --model Qwen/Qwen2.5-7B-Instruct --local_dir /data/models/qwen2.5-7b</pre>
      <p>MindIE 权重转换（不同版本参数名可能是 --model_type 或 --model-type，先 --help 确认）：</p>
      <pre class="raw">cd /usr/local/Ascend/mindie/latest/mindie-llm/examples/convert
python convert_ckpt.py --help   # 先看参数说明再动手
python convert_ckpt.py --model_type qwen2 --dtype fp16 --input_dir /data/models/qwen2.5-7b --output_dir /data/models/qwen2.5-7b-mindie</pre>
      <p>避坑清单：<b>①</b> 内存要够（32B 模型 BF16 约 64GB，量化过程还需额外内存，建议 128GB+，不够会被 kill）；<b>②</b> 磁盘留 2 倍模型体量（输入输出并存）；<b>③</b> 路径不要中文/空格/特殊字符；<b>④</b> 先 FP16 跑通全链路，再转量化版本（W8A8/INT8/INT4），问题好定位；<b>⑤</b> 转换耗时长且无进度输出，用 tmux/screen 挂后台。</p>
    </div></div>
    <div class="rule"><div class="rule-head"><b>④ 推理脚本适配（GPU → NPU）</b></div><div class="rule-body">
      <p>先拿 <b>小参数模型（如 0.5B）验证环境</b>，把"框架装没装好"和"模型能不能跑"两个变量分开。</p>
      <pre class="raw"># 脚本级替换：import torch_npu 后 .cuda() → .to("npu")
import torch, torch_npu
torch.npu.set_device(0)
model = model.to("npu")          # 原来是 model.cuda()
inputs = inputs.to("npu")</pre>
      <p>多卡推理用 ASCEND_RT_VISIBLE_DEVICES 选卡（与推理页签一致）；分布式训练改造涉及 HCCL 与并行策略，参考 CANN 官方《PyTorch 模型迁移》文档。</p>
    </div></div>
    <div class="rule"><div class="rule-head"><b>⑤ 精度对齐与服务化</b></div><div class="rule-body">
      <p>同输入对比 GPU 与 NPU 输出（cosine 相似度 / max diff / topk）；对话格式异常先查模板与 tokenizer 配置，别急着怪硬件。</p>
      <p>跑通后到<b>推理页签</b>做服务化部署与精度/性能测试，到<b>性能调优页签</b>做基线采集与自动寻优。</p>
      <div class="btn-row"><span class="muted">参考：hiascend.com《MindIE LLM 迁移流程》《CANN PyTorch 模型迁移训练指南》</span></div>
    </div></div>`);
};

BUILDERS.small = (host) => {
  host.innerHTML = card('小模型迁移 · ONNX → OM 离线推理', '整理自昇腾社区官方文档与实战案例：导出 ONNX → ATC 转换 → 精度对齐 → 量化',
    `<div class="rule"><div class="rule-head"><b>① 迁移路线</b></div><div class="rule-body">
      <p>PyTorch / Paddle / TF → <b>ONNX</b> → <b>ATC 转换</b> → <b>OM 离线模型</b> → <b>ACL 推理</b>。OM 是昇腾专属离线格式，ATC 完成算子映射、图优化、权值重排，性能优于在线推理。</p>
      <p>标杆对照：onnxruntime（CPU）作基准，OM（NPU）对比同输入输出。</p>
    </div></div>
    <div class="rule"><div class="rule-head"><b>② 导出 ONNX（这一步决定后面顺不顺）</b></div><div class="rule-body">
      <p>要点：<b>opset 建议 ≥ 11</b>（太老会被新 CANN 全员报不支持）；固定输入 shape；权重不要混在 graph.input 里；确认真正的输入名；YOLO 类导出<b>关闭 NMS、慎用 simplify</b>（OM 推理不一致的高发原因）。</p>
      <pre class="raw"># PyTorch 导出示例
torch.onnx.export(model, dummy_input, "model.onnx", opset_version=13,
                  input_names=["input"], output_names=["output"])
# YOLO(ultralytics) 示例：dynamic=False 固定 shape
model.export(format="onnx", imgsz=640, opset=13, nms=False, dynamic=False)</pre>
    </div></div>
    <div class="rule"><div class="rule-head"><b>③ ATC 转换为 OM</b></div><div class="rule-body">
      <pre class="raw"># 先 source 环境，否则 atc/ACL 环境变量缺失
source /usr/local/Ascend/ascend-toolkit/set_env.sh
atc --model=model.onnx --framework=5 --output=model \\
    --soc_version=Ascend910B4 --input_shape="input:1,3,224,224" \\
    --log=error</pre>
      <p>参数速查：<b>--framework</b> 0=Caffe / 1=MindSpore / 3=TensorFlow / 5=ONNX；<b>--soc_version</b> 必须与实机一致（用 npu-smi 查，Atlas 800I A3 为 Ascend910B 系列），选错能转出来但运行报算子不支持；<b>--input_format</b> NCHW/NHWC 要与预处理对齐；精度模式 <b>--precision_mode=allow_fp32_to_fp16</b>、<b>--op_select_implmode=high_precision</b> 可缓解精度丢失。</p>
      <p>成功标志：日志输出 <b>ATC run success</b>，--output 路径生成 .om 文件。</p>
    </div></div>
    <div class="rule"><div class="rule-head"><b>④ 精度对齐（cosine + topk 双指标）</b></div><div class="rule-body">
      <p>同一份输入分别跑 onnxruntime（CPU）与 ACL（OM），对比：<b>cosine 相似度≈1、max_abs_diff、top1/top5 是否一致</b>。微小数值差来自 FP16 混合精度，topk 稳定即可认为转换成功。</p>
      <p>不一致排查顺序：<b>①</b> 关 simplify 重导出 ONNX；<b>②</b> ATC 加 precision_mode / op_select_implmode；<b>③</b> 严格对齐预处理（归一化、通道顺序 RGB/BGR、NCHW/NHWC）与后处理（NMS）；<b>④</b> 多进程并发自动转 OM 存在文件竞争读写，避免同时触发转换。</p>
    </div></div>
    <div class="rule"><div class="rule-head"><b>⑤ 量化提速与避坑清单</b></div><div class="rule-body">
      <p>量化优先 <b>PTQ（训练后量化）</b>，掉点严重时 QAT 兜底；技巧：只对几个掉点敏感层做伪量化，其余沿用 PTQ 结果，不用全模型重训。</p>
      <p>避坑：<b>①</b> ATC 用的 Python ≠ 终端默认 Python，缺包装到对应环境；<b>②</b> 动态 shape 支持有限，端侧尽量固定分辨率；<b>③</b> 高版本 opset 引入的新算子可能 Unsupported，先列算子再对照日志；<b>④</b> 每次转换前先 source set_env.sh。</p>
      <div class="btn-row"><span class="muted">参考：hiascend.com《ATC 模型转换》+ 昇腾开发者社区小模型精度定位方法论</span></div>
    </div></div>`);
};

/* 侧边栏分组（name 为空则不渲染组标题） */
const NAV_GROUPS = [
  { name: '设备', tabs: ['pinfo', 'calc'] },
  { name: '模型', tabs: ['infer', 'train', 'migrate', 'acc', 'perf', 'tune'] },
  { name: '排查', tabs: ['trouble'] },
  { name: '', tabs: ['kb'] }
];

/* ============================== 设备 · 产品信息 ============================== */
const tbl = (head, rows) => `<table class="table"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
  <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

BUILDERS.pintro = (host) => {
  host.innerHTML =
    card('昇腾芯片矩阵', '达芬奇架构 AI 芯片全家族（公开资料典型值，以官方最新口径为准）',
      tbl(['芯片', '定位', 'INT8 算力', 'FP16 算力', '显存 / 带宽', '备注'], [
        ['昇腾 310', '边缘推理', '16 TOPS', '8 TFLOPS', '—', '边缘 SoC，低功耗'],
        ['昇腾 310B', '边缘 / 开发', '8 TOPS', '4 TFLOPS', '—', 'Atlas 200I DK A2 套件'],
        ['昇腾 310P', '推理卡', '140 TOPS', '70 TFLOPS', '24GB LPDDR4X', '300I Pro / 300V Pro 核心芯片'],
        ['昇腾 910B4', '推理', '560 TOPS', '280 TFLOPS', '32GB HBM2e', '大模型推理性价比档'],
        ['昇腾 910B3', '训练 / 推理', '626 TOPS', '313 TFLOPS', '64GB HBM2e', 'Atlas 800I A2 常见配置'],
        ['昇腾 910B2', '训练', '752 TOPS', '376 TFLOPS', '64GB HBM2e', 'FP16 与 A100 同级'],
        ['昇腾 910B1', '训练', '828 TOPS', '414 TFLOPS', '64GB HBM2e', '910B 家族最高档'],
        ['<b>昇腾 910C ⭐</b>', '训练+推理旗舰', '1600 TOPS', '约 560~750 TFLOPS（稠密）', '128GB HBM3 / 3.2TB/s', '2026 主力，D2D 双向 784GB/s'],
        ['昇腾 950PR', '推理（Prefill）', '—', 'FP8 1P / FP4 1.56P', '112GB HiBL 1.0', '2026 商用，落地 Atlas 350'],
        ['昇腾 950DT', '训练 + 推理', '—', 'FP8 1P', '144GB HiZQ 2.0 / 4TB/s', '2026 Q4 预计，950 超节点'],
      ]))
    + card('整机与超节点矩阵', '从单机推理到 384 卡全对等超节点',
      tbl(['产品', '形态', 'NPU 配置', 'FP16 算力', '片上内存', '互联 / 网络', '定位'], [
        ['Atlas 800I A2', '4U 机架', '8×910B（B3/B4）', '约 2.2 PFLOPS', '8×32/64GB', 'HCCS 392GB/s · 8×200GE RoCE', '主流推理服务器'],
        ['Atlas 800T A2', '4U/10U 机架', '8×910B（B1~B3）', '约 3.0~3.3 PFLOPS', '8×64GB', 'HCCS · 风冷/液冷', 'A2 代训练主力'],
        ['<b>Atlas 800I A3 ⭐</b>', '10U 超节点', '8×昇腾 910C', '4.48 PFLOPS', '8×128GB HBM3（共 1TB）', '灵衢 D2D 784GB/s · 400GE', '旗舰推理（2026 主力）'],
        ['<b>Atlas 800T A3 ⭐</b>', '10U 超节点', '8×昇腾 910C', '6.016 PFLOPS', '8×128GB（共 1TB）', '灵衢 + 400GE · 风冷+LAAC 液冷', '旗舰训练（2026 主力）'],
        ['Atlas 900 A3 SuperPoD', '16 机柜', '384×910C 全互联', '288.7 PFLOPS', '48TB 统一内存池', '灵衢全对等 · 全液冷', '万亿参数训推一体超节点'],
        ['昇腾 950 超节点', '全液冷集群', '950DT / 950PR', 'FP8 1P/卡', '144GB / 128GB 每卡', '千芯统一架构', '下一代超节点（最大单体）'],
      ]))
    + card('板卡与边缘产品', 'PCIe 加速卡 / 边缘小站 / 开发者套件',
      tbl(['产品', '芯片', '算力', '显存', '功耗', '典型场景'], [
        ['Atlas 300I Pro', '310P', '140 TOPS INT8', '24GB LPDDR4X', '72W', '轻量推理、信创适配'],
        ['<b>Atlas 300I Duo ⭐</b>', '310P×2', '280 TOPS / 140 TFLOPS FP16', '48 / 96GB LPDDR4X', '150W', '大模型推理入门首选'],
        ['Atlas 300V Pro', '310P', '140 TOPS', '48GB LPDDR4X', '72W', '视频解析（单卡 128 路 1080P）'],
        ['Atlas 300T A2', '910B', '313~414 TFLOPS FP16', '64GB HBM2e', '约 310W', '训练节点配卡'],
        ['Atlas 500 智能小站', '310 / 310B', '—', '—', '低功耗宽温', '边缘站点、野外宽温部署'],
        ['Atlas 200I DK A2', '310B', '8 TOPS', '—', '约 24W', '开发者套件、嵌入集成'],
        ['Atlas 350（950PR）', '950PR', 'FP8 1P / FP4 1.56P', '112GB HiBL 1.0', '600W', '2026 推理新品'],
      ]))
    + card('场景选型建议', '按业务场景快速定位产品',
      tbl(['场景', '推荐产品', '参考价位（公开渠道）'], [
        ['视频分析 / 轻量推理', 'Atlas 300V Pro（48GB）', '0.8~1.3 万/卡'],
        ['大模型推理入门 / 私有化', 'Atlas 300I Duo（96GB）', '约 1.2 万/卡'],
        ['企业级推理服务器', 'Atlas 800I A2（8×910B3）', '125~165 万/台'],
        ['旗舰推理（2026 主力）', 'Atlas 800I A3（8×910C）', '290~410 万+/台'],
        ['科研 / 中小模型训练', 'Atlas 800T A2（8×910B2/B3）', '130~175 万/台'],
        ['千亿参数大模型训练', 'Atlas 800T A3 / 900 A3 SuperPoD', '320~430 万+/台'],
      ]) + '<p class="muted" style="margin-top:10px">📌 价位为市场公开参考价，波动较大，实际采购以华为授权渠道报价为准；单机详细规格见「详细规格」步骤，算不够用可到「算力计算」页签估算卡数。</p>');
};

BUILDERS.pspec = (host) => {
  const spec = (name, tag, rows, note) => card(name, tag,
    tbl(['项目', '规格'], rows) + (note ? `<p class="muted" style="margin-top:8px">📌 ${note}</p>` : ''));
  host.innerHTML =
    spec('Atlas 800I A3 推理服务器（910C）', '旗舰推理 · 2026 主力机型',
      [
        ['形态 / 结构', '10U 超节点服务器，标准 19 英寸机柜，正交盲插架构（CPU 抽屉 / NPU 抽屉 / 灵衢总线板 / IO 框）'],
        ['NPU', '8×昇腾 910C（128GB HBM3 / 卡，带宽 3.2TB/s）'],
        ['整机算力', '4.48 PFLOPS FP16（单卡约 560 TFLOPS 稠密）'],
        ['CPU / 内存', '4×鲲鹏 920 · DDR5 最大 2TB（IO 框最大 4TB）'],
        ['互联', '灵衢 UnifiedBus：任意两 NPU 模组双向 784GB/s，可组最大 384 卡超节点'],
        ['网络', '8×400GE RoCE'],
        ['散热 / 输入功耗', '风冷 · 最大输入约 14.6kW'],
        ['典型负载', '千亿参数大模型推理（vLLM-Ascend / MindIE）、智能客服、金融推理'],
      ], '实际对接的 Atlas 800I A3（8×910B4-1）即属该系列。')
    + spec('Atlas 800T A3 训练服务器（910C）', '旗舰训练 · 2026 主力机型',
      [
        ['形态 / 结构', '10U 超节点服务器，正交盲插架构'],
        ['NPU', '8×昇腾 910C（128GB / 卡）'],
        ['整机算力', '6.016 PFLOPS FP16（单卡约 750 TFLOPS 稠密）/ 12.032 POPS INT8（早期口径，已从官方页移除）'],
        ['CPU / 内存', '4×鲲鹏 920 · 内存最大 4096GB'],
        ['互联', '灵衢 D2D 双向 784GB/s；多机 + 灵衢总线设备组成 64/96/192/384 卡超节点'],
        ['供电 / 散热', '220VAC 或 336/240HVDC 双输入，最大 16.2kW，5+1 冗余；风冷 + LAAC 液冷模组'],
        ['典型负载', '百亿~千亿参数预训练 / 后训练、智算中心训练底座'],
      ], '')
    + spec('Atlas 800I A2 推理服务器（910B）', '主流推理 · 大模型一体机常用底座',
      [
        ['形态', '4U 机架服务器'],
        ['NPU', '8×昇腾 AI 模组（910B3 64GB 或 910B4 32GB）'],
        ['整机算力', '2.2 PFLOPS FP16 / 4.4 POPS INT8 / 0.60 PFLOPS FP32'],
        ['HBM', '256GB（8×32GB）或 512GB（8×64GB），带宽 800GB/s'],
        ['CPU / 内存', '4×鲲鹏 920 · 32×DDR4 插槽（最高 3200MT/s）'],
        ['互联 / 网络', 'HCCS Full mesh 双向 392GB/s · 8×200GE QSFP（RoCEv2）'],
        ['散热 / 电源', '风冷（8 热插拔风扇 N+1）· 4×2.6kW 电源 2+2 冗余'],
        ['典型负载', 'DeepSeek 等开源大模型推理、政务云 / 企业 AI 中台'],
      ], '')
    + spec('Atlas 800T A2 训练服务器（910B）', 'A2 代训练主力',
      [
        ['形态', '4U / 10U 机架'],
        ['NPU', '8×910B1~B3（64GB HBM2e / 卡）'],
        ['整机算力', '约 3.0~3.3 PFLOPS FP16（视 B1/B2/B3 档位）'],
        ['互联 / 网络', 'HCCS 卡间互联 · 8×200GE RoCE'],
        ['散热', '风冷 / 液冷可选，整机约 10.4kW'],
        ['典型负载', '70B 以下模型训练、科研机构、高校实验室'],
      ], '')
    + spec('Atlas 900 A3 SuperPoD（昇腾 384 超节点）', '超节点集群 · CloudMatrix 384',
      [
        ['发布', '2025-05-23（鲲鹏昇腾开发者大会），2025-07 WAIC 首展'],
        ['规模', '384×昇腾 910C + 192×鲲鹏 920 全对等互联；16 机柜（12 计算柜 + 4 总线设备柜）'],
        ['系统算力', '288.7 PFLOPS FP16（第三方评估稠密 BF16 约 300 PFLOPS）'],
        ['内存', '48TB 片上内存统一编址（全局共享内存池）'],
        ['互联', '灵衢总线全节点对等，延迟约 200ns，带宽较传统组网提升 15 倍'],
        ['部署', '48 台超节点服务器 + 56 台灵衢总线设备；全液冷'],
        ['落地', '截至 2025-09 交付 300+ 套，覆盖互联网 / 金融 / 电信等 20+ 行业；金融大模型训练较传统集群提升 2.5~3 倍'],
      ], '')
    + spec('推理板卡（PCIe）', '300I Duo / 300I Pro / 300V Pro',
      [
        ['Atlas 300I Duo', '310P×2 双芯 · 280 TOPS INT8 / 140 TFLOPS FP16 · 48 或 96GB LPDDR4X（408GB/s）· 150W · 1.86 TOPS/W'],
        ['Atlas 300I Pro', '310P · 140 TOPS INT8 / 70 TFLOPS FP16 · 24GB LPDDR4X（204.8GB/s）· 72W'],
        ['Atlas 300V Pro', '310P · 140 TOPS · 48GB · 72W · 单卡 128 路 1080P 视频解析（时延约 10µs）'],
      ], '')
    + spec('边缘与开发', 'Atlas 500 / 200I DK A2 / Atlas 350',
      [
        ['Atlas 500 智能小站', '310 / 310B 级 SoC · 低功耗宽温 · 边缘站点推理与视频解析'],
        ['Atlas 200I DK A2', '310B · 8 TOPS INT8 · 约 24W · 开发者套件（CANN / MindSpore 全栈）'],
        ['Atlas 350 加速卡', '950PR · FP8 1P / FP4 1.56P · 112GB HiBL 1.0 · 600W · 2026 推理新品'],
      ], '数据整理自华为官方资料与公开渠道（2025-2026），具体规格与价格以官方最新发布为准。');
};

/* ============================== 设备 · 算力计算 ============================== */
const selectKV = (id, label, opts, value, tip = '') => `<div class="field"><label for="${id}">${label}</label>
  <select id="${id}">${opts.map((o) => `<option value="${esc(o[0])}"${o[0] === value ? ' selected' : ''}>${esc(o[1])}</option>`).join('')}</select>
  ${tip ? `<span class="tip">${tip}</span>` : ''}</div>`;

const INF_MODELS = {
  qwen7: { label: 'Qwen2.5-7B', p: 7, layers: 28, kvDim: 512 },
  qwen14: { label: 'Qwen2.5-14B', p: 14, layers: 48, kvDim: 1024 },
  qwen32: { label: 'Qwen2.5-32B', p: 32, layers: 64, kvDim: 1024 },
  qwen72: { label: 'Qwen2.5-72B', p: 72, layers: 80, kvDim: 1024 },
  ds671: { label: 'DeepSeek-V3 671B（MLA 已压缩）', p: 671, layers: 61, kvDim: 576 },
  custom: { label: '自定义（手动填参数）', p: 13, layers: 40, kvDim: 1024 }
};
const INF_QUANT = { fp16: 2, w8a8: 1, w4a16: 0.55 };
const INF_CARDS = {
  c910c: { label: '昇腾910C · 128GB HBM3', mem: 128 },
  c910b3: { label: '昇腾910B3 · 64GB HBM2e', mem: 64 },
  c910b4: { label: '昇腾910B4 · 32GB HBM2e', mem: 32 },
  duo96: { label: 'Atlas 300I Duo · 96GB', mem: 96 },
  duo48: { label: 'Atlas 300I Duo · 48GB', mem: 48 },
  pro24: { label: 'Atlas 300I Pro · 24GB', mem: 24 },
  p950: { label: '昇腾950PR · 112GB', mem: 112 }
};

BUILDERS.cinf = (host) => {
  host.innerHTML = card('推理算力估算', '按「权重 + KV Cache + 框架开销」估算所需卡数与张量并行建议',
    `<div class="grid c2">
      ${selectKV('ciModel', '模型', Object.entries(INF_MODELS).map(([k, v]) => [k, v.label]), 'qwen32', '切换后自动填充下方参数，均可手改')}
      ${selectKV('ciQuant', '量化方案', [['fp16', 'FP16 / BF16（2B/参数）'], ['w8a8', 'W8A8 量化（1B/参数）'], ['w4a16', 'W4A16 量化（约 0.55B/参数）']], 'fp16', '权重显存按此折算；KV Cache 仍按 FP16 计')}
      ${field('ciParams', '参数量（B，十亿）', '32', '如 32')}
      ${field('ciLayers', 'Transformer 层数', '64', '如 64')}
      ${field('ciKv', 'KV 维度（kv_heads×head_dim）', '1024', '如 1024；MLA 模型填压缩后维度')}
      ${selectKV('ciCard', '算力卡型', Object.entries(INF_CARDS).map(([k, v]) => [k, v.label]), 'c910c')}
      ${field('ciSeq', '上下文长度（K tokens/请求）', '32', '如 32')}
      ${field('ciBatch', '并发数 batch', '8', '同时处理的请求数')}
     </div>
     <div class="divider"></div>
     <div id="ciResult"></div>
     <div class="divider"></div>
     <div class="muted">📐 计算口径：权重(GB) = 参数量 × 量化字节比；KV Cache(GB) = 2 × 层数 × KV维度 × 2字节(FP16) × 上下文 × 并发 ÷ 10⁹；框架/激活开销 ≈ 权重 × 8% + 2GB（vLLM / MindIE 经验值）。卡数 = ⌈总显存 ÷ 单卡显存⌉，张量并行建议取 2 的幂。</div>`);

  const calc = () => {
    const m = INF_MODELS[$('#ciModel', host).value] || INF_MODELS.custom;
    const p = Number($('#ciParams', host).value) || m.p;
    const layers = Number($('#ciLayers', host).value) || m.layers;
    const kvDim = Number($('#ciKv', host).value) || m.kvDim;
    const wb = INF_QUANT[$('#ciQuant', host).value] || 2;
    const card = INF_CARDS[$('#ciCard', host).value] || INF_CARDS.c910c;
    const seqK = Math.max(1, Number($('#ciSeq', host).value) || 32);
    const batch = Math.max(1, Number($('#ciBatch', host).value) || 8);

    const weights = p * wb;
    const kv = 2 * layers * kvDim * 2 * seqK * 1000 * batch / 1e9;
    const overhead = weights * 0.08 + 2;
    const total = weights + kv + overhead;
    const minCards = Math.ceil(total / card.mem);
    const tps = [1, 2, 4, 8, 16, 32, 64, 128];
    const tp = tps.find((t) => t * card.mem >= total) || minCards;
    const servers = Math.ceil(tp / 8);
    const avail = tp * card.mem - weights - overhead;
    const kvPerSeq = 2 * layers * kvDim * 2 * seqK * 1000 / 1e9;
    const maxBatch = avail > 0 ? Math.floor(avail / kvPerSeq) : 0;

    const fmt = (x) => x >= 100 ? Math.round(x) : Math.round(x * 10) / 10;
    $('#ciResult', host).innerHTML = `
      <table class="table">
        <tr><td>权重显存</td><td><b>${fmt(weights)} GB</b>（${p}B × ${wb}B/参数）</td></tr>
        <tr><td>KV Cache（${seqK}K × ${batch} 并发）</td><td><b>${fmt(kv)} GB</b></td></tr>
        <tr><td>框架 / 激活开销</td><td><b>${fmt(overhead)} GB</b></td></tr>
        <tr><td><b>总显存需求</b></td><td><b>${fmt(total)} GB</b> ÷ ${card.label.split('·')[0].trim()} ${card.mem}GB/卡</td></tr>
        <tr><td><b>最少卡数</b></td><td><b>${minCards} 张</b></td></tr>
        <tr><td><b>张量并行（TP）建议</b></td><td><b>TP = ${tp}</b> · 需 <b>${servers}</b> 台 8 卡整机${tp > 8 ? '（跨机，需确认互联带宽对推理时延的影响）' : ''}</td></tr>
        <tr><td>该档位可支撑并发</td><td>剩余 ${fmt(Math.max(0, avail))} GB 可缓存 KV · 同上下文下约 <b>${maxBatch}</b> 并发</td></tr>
      </table>
      ${maxBatch < batch ? `<p style="margin-top:10px;color:#c0392b">⚠️ ${tp} 卡下 KV 不足以支撑 ${batch} 并发（最多约 ${maxBatch}），建议：加大 TP、降低上下文长度、切换 W4A16 量化或更大显存卡型。</p>` : `<p class="muted" style="margin-top:10px">✅ 估算为静态显存口径，实际部署请预留 10%~15% 余量，并用「推理部署」页签实测。</p>`}`;
  };
  ['ciModel', 'ciQuant', 'ciCard'].forEach((id) => {
    $('#' + id, host).onchange = () => {
      if (id === 'ciModel') {
        const m = INF_MODELS[$('#ciModel', host).value];
        $('#ciParams', host).value = m.p; $('#ciLayers', host).value = m.layers; $('#ciKv', host).value = m.kvDim;
      }
      calc();
    };
  });
  $$('#ciParams,#ciLayers,#ciKv,#ciSeq,#ciBatch', host).forEach((el) => (el.oninput = calc));
  calc();
};

const TRA_CARDS = {
  c910c: { label: '昇腾910C · 128GB · 560 TFLOPS FP16', mem: 128, tf: 560 },
  c910b1: { label: '昇腾910B1 · 64GB · 414 TFLOPS', mem: 64, tf: 414 },
  c910b2: { label: '昇腾910B2 · 64GB · 376 TFLOPS', mem: 64, tf: 376 },
  c910b3: { label: '昇腾910B3 · 64GB · 313 TFLOPS', mem: 64, tf: 313 }
};

BUILDERS.ctra = (host) => {
  host.innerHTML = card('训练算力估算', '按「显存口径」算最少卡数，按「算力口径」估算训练时长',
    `<div class="grid c2">
      ${field('ctParams', '模型参数量（B）', '70', '如 70')}
      ${field('ctTokens', '训练 Token 数（B tokens）', '2000', '如 2000 = 2 万亿 tokens')}
      ${selectKV('ctZero', '并行 / 分片策略', [['z0', 'ZeRO-0 纯数据并行（每卡全量 16B/参数）'], ['z1', 'ZeRO-1 优化器分片'], ['z2', 'ZeRO-2 +梯度分片'], ['z3', 'ZeRO-3 全分片']], 'z1')}
      ${selectKV('ctCard', '训练卡型', Object.entries(TRA_CARDS).map(([k, v]) => [k, v.label]), 'c910c')}
      ${field('ctMfu', 'MFU 算力利用率（%）', '35', '昇腾集群经验值 30~40')}
      ${field('ctAct', '每卡激活+框架开销（GB）', '16', '与序列长度/微批相关，默认经验值')}
     </div>
     <div class="divider"></div>
     <div id="ctResult"></div>
     <div class="divider"></div>
     <div class="muted">📐 显存口径：混合精度 + AdamW 全量约 <b>16 字节/参数</b>（FP16 权重 2 + 梯度 2 + FP32 主权重/动量 12），按 ZeRO 分片折算单卡占用，最少卡数 = 满足「单卡占用 ≤ 卡显存 − 开销」的最小并行度。算力口径：训练算力 C ≈ 6 × 参数量 × Tokens（FLOPs），时长 = C ÷（卡数 × 单卡算力 × MFU）。参考：Chinchilla 最优约 20 tokens/参数。</div>`);

  const calc = () => {
    const p = Math.max(0.1, Number($('#ctParams', host).value) || 70);
    const tokens = Math.max(1, Number($('#ctTokens', host).value) || 2000);
    const zero = $('#ctZero', host).value;
    const card = TRA_CARDS[$('#ctCard', host).value] || TRA_CARDS.c910c;
    const mfu = Math.min(90, Math.max(5, Number($('#ctMfu', host).value) || 35)) / 100;
    const act = Math.max(0, Number($('#ctAct', host).value) || 16);

    const bytesPerParam = (dp) => zero === 'z0' ? 16 : zero === 'z1' ? 4 + 12 / dp : zero === 'z2' ? 2 + 14 / dp : 16 / dp;
    let dp = 1;
    while (dp < 4096 && bytesPerParam(dp) * p + act > card.mem) dp++;
    const impossible = dp >= 4096 && bytesPerParam(dp) * p + act > card.mem;
    const minCards = impossible ? null : dp;
    const perCard = impossible ? null : bytesPerParam(dp) * p + act;
    const round8 = impossible ? null : Math.max(8, Math.ceil(dp / 8) * 8);
    const servers = impossible ? null : Math.ceil(round8 / 8);

    const flops = 6 * p * 1e9 * tokens * 1e9;
    const cardsForTime = impossible ? 512 : round8;
    const days = flops / (cardsForTime * card.tf * 1e12 * mfu * 86400);
    const fmt = (x) => x >= 100 ? Math.round(x) : Math.round(x * 10) / 10;
    const flopsStr = flops >= 1e21 ? fmt(flops / 1e21) + ' ZFLOPs' : fmt(flops / 1e18) + ' EFLOPs';
    const impRow = impossible ? `
        <tr><td><b>最少卡数</b></td><td><b style="color:#c0392b">当前策略放不下</b>：权重+梯度每卡常驻 ${fmt((zero === 'z1' ? 4 : 2) * p)} GB 起步，${card.mem}GB 卡装不下</td></tr>
        <tr><td><b>建议</b></td><td>改用 <b>ZeRO-2 / ZeRO-3</b> 或在「训练任务」页签配置 TP（张量并行）切分权重后重算</td></tr>` : `
        <tr><td>${zero === 'z0' ? 'ZeRO-0' : zero.toUpperCase().replace('Z', 'ZeRO-')} 下最少卡数</td><td><b>${minCards} 张</b>（单卡占用 ${fmt(perCard)} GB / ${card.mem} GB）</td></tr>
        <tr><td><b>建议配置</b></td><td>取整 <b>${round8} 卡 = ${servers} 台 8 卡整机</b>（${card.label.split('·')[0].trim()}）</td></tr>`;
    $('#ctResult', host).innerHTML = `
      <table class="table">
        <tr><td>全量训练状态显存（ZeRO-0 口径）</td><td><b>${fmt(16 * p)} GB</b>（${p}B × 16B/参数）</td></tr>
        ${impRow}
        <tr><td>训练总算力需求</td><td><b>${flopsStr}</b>（6 × ${p}B × ${tokens}B tokens）</td></tr>
        <tr><td><b>预计训练时长</b></td><td><b>${days >= 1 ? fmt(days) + ' 天' : fmt(days * 24) + ' 小时'}</b>（按 ${cardsForTime} 卡 · MFU ${Math.round(mfu * 100)}% 线性理想值）</td></tr>
      </table>
      <p class="muted" style="margin-top:10px">📌 实际集群受通信 / 流水线气泡影响，线性度通常 60%~85%，建议在理想时长基础上上浮 20%~50% 排期；千卡以上建议 800T A3 / SuperPoD 并配合「训练任务」页签完成迁移与调优。</p>`;
  };
  ['ctParams', 'ctTokens', 'ctMfu', 'ctAct'].forEach((id) => ($('#' + id, host).oninput = calc));
  ['ctZero', 'ctCard'].forEach((id) => ($('#' + id, host).onchange = calc));
  calc();
};

function renderNav() {
  const nav = $('#nav');
  nav.innerHTML = NAV_GROUPS.map((g) => `
    ${g.name ? `<div class="nav-group">${g.name}</div>` : ''}
    ${g.tabs.map((k) => { const t = TABS[k]; return `
    <button class="nav-item ${state.tab === k ? 'active' : ''}" data-tab="${k}">
      ${icons[k]}<span>${t.name}</span>
      <span class="badge">${t.steps.length}</span>
    </button>`; }).join('')}`).join('');
  $$('.nav-item', nav).forEach((b) => (b.onclick = () => {
    state.tab = b.dataset.tab;
    renderAll();
  }));
}

function renderConn() {
  const s = state.session;
  const dot = $('#connDot'); const txt = $('#connText'); const meta = $('#connMeta');
  const pill = $('#pillServer');
  const nHosts = Object.keys(state.sessions).length;
  if (s) {
    dot.className = 'dot ' + (s.mode === 'demo' ? 'demo' : 'on');
    txt.textContent = s.mode === 'demo' ? '演示模式' : `已连接 ${s.host}`;
    meta.textContent = s.mode === 'demo' ? '样例数据，不下发真实命令'
      : `${s.user}@${s.host}:${s.port}${nHosts > 1 ? ` · 集群 ${nHosts} 台` : ''}`;
    pill.className = 'pill ' + (s.mode === 'demo' ? 'demo' : 'on');
    pill.textContent = s.mode === 'demo' ? '演示模式' : `在线 · ${s.host}${nHosts > 1 ? ` ×${nHosts}` : ''}`;
    $('#btnDisconnect').disabled = false;
    $('#btnConnect').textContent = '重新连接';
  } else {
    dot.className = 'dot off';
    txt.textContent = '未连接服务器';
    meta.textContent = '未登录 · 请输入服务器 IP 和密码';
    pill.className = 'pill'; pill.textContent = '未连接';
    $('#btnDisconnect').disabled = true;
    $('#btnConnect').textContent = '连接';
  }
}

function renderSteps() {
  const t = TABS[state.tab]; const cur = state.step[state.tab];
  const wrap = document.createElement('div');
  wrap.className = 'steps';
  wrap.innerHTML = t.steps.map((s, i) => `
    ${i ? '<span class="step-line"></span>' : ''}
    <button class="step ${i === cur ? 'active' : ''} ${i < cur ? 'done' : ''}" data-i="${i}">
      <span class="no">${i < cur ? '✓' : i + 1}</span>${s.label}
    </button>`).join('');
  $$('.step', wrap).forEach((b) => (b.onclick = () => {
    state.step[state.tab] = Number(b.dataset.i);
    renderAll();
  }));
  return wrap;
}

function renderAll() {
  renderNav(); renderConn();
  const t = TABS[state.tab];
  $('#crumb').textContent = t.crumb;
  $('#pageTitle').textContent = t.name;
  $('#pageDesc').textContent = t.desc;

  const stage = $('#stage');
  stage.innerHTML = '';
  if (!state.session && !['pinfo', 'calc'].includes(state.tab)) { stage.appendChild(renderGate(t)); return; }
  stage.appendChild(renderSteps());
  const body = document.createElement('div');
  stage.appendChild(body);
  const builder = BUILDERS[t.steps[state.step[state.tab]].key];
  if (builder) builder(body);
}

/** 每个页签自带登录入口（IP + 用户名 + 密码） */
function renderGate(t) {
  const div = document.createElement('div');
  div.className = 'gate';
  div.innerHTML = card(`登录服务器 · ${t.name}`, '填写服务器 IP 与密码登录，登录后各页签共享同一会话',
    `<div class="grid c2">
      ${field('gHost', '服务器 IP / 主机名', '', '192.168.20.11', '填写要登录的服务器 IP 或主机名')}
      ${field('gPort', '端口', '22', '22')}
      ${field('gUser', '用户名', 'root', 'root')}
      ${field('gPass', '登录密码', '', '服务器登录密码', '', 'password')}
     </div>
     <div class="btn-row" style="margin-top:16px">
       <button class="btn" id="gConnect">登录服务器</button>
       <button class="btn ghost" id="gDemo">演示模式</button>
       <span class="muted">需要服务器 sshd 开启密码登录（PasswordAuthentication yes）</span>
     </div>`);
  const gConnect = div.querySelector('#gConnect');
  gConnect.onclick = () => withBusy(gConnect, async () => {
    const payload = { mode: 'ssh', host: sectionValue('gHost'), user: sectionValue('gUser') || 'root', port: Number(sectionValue('gPort') || 22), password: div.querySelector('#gPass').value };
    if (!payload.host) { toast('请填写服务器 IP'); return; }
    if (!payload.password) { toast('请填写登录密码'); return; }
    Console.busy();
    const r = await api('/api/connect', payload);
    Console.end(r.ok ? 0 : 1);
    if (r.ok) { state.session = r.session; state.sessions[r.session.id] = r.session; Console.write(`已连接 ${r.session.host} · 集群 ${Object.keys(state.sessions).length} 台\n`, 'k'); renderAll(); toast('登录成功'); }
    else { toast(r.error || '登录失败'); if (r.raw) Console.write(r.raw + '\n', 'e'); Console.write((r.error || '') + '\n', 'e'); }
  });
  div.querySelector('#gDemo').onclick = async () => {
    const r = await api('/api/connect', { mode: 'demo' });
    if (r.ok) { state.session = r.session; state.sessions = { [r.session.id]: r.session }; renderAll(); toast('已进入演示模式'); }
  };
  return div;
}

/* ------------------------------ 目录选择器 ------------------------------ */
async function browse(startPath, onPick) {
  let current = startPath || '/';
  const modal = openModal('', true);
  async function load(p) {
    modal.innerHTML = `<h3>选择目录</h3><p class="sub">浏览服务器目录，选择模型权重所在文件夹</p>
      <div class="browser-head"><input id="bPath" value="${esc(p)}" />
        <button class="btn sm ghost" id="bGo">前往</button></div>
      <div class="browser-list" id="bList"><div class="empty">加载中…</div></div>
      <div class="modal-foot"><button class="btn ghost" id="bCancel">取消</button><button class="btn" id="bPick">选择当前目录</button></div>`;
    modal.querySelector('#bGo').onclick = () => load(modal.querySelector('#bPath').value.trim() || '/');
    modal.querySelector('#bPath').onkeydown = (e) => { if (e.key === 'Enter') load(e.target.value.trim() || '/'); };
    modal.querySelector('#bCancel').onclick = closeModal;
    modal.querySelector('#bPick').onclick = () => { closeModal(); onPick(current); };
    const r = await api('/api/ls', { path: p });
    if (!r.ok) { modal.querySelector('#bList').innerHTML = `<div class="empty">${esc(r.error || '目录不可读')}</div>`; return; }
    current = r.path || p;
    modal.querySelector('#bPath').value = current;
    const items = (r.entries || []).filter((e) => e.dir || /\.(safetensors|bin|json|txt)$/i.test(e.name));
    modal.querySelector('#bList').innerHTML = items.length ? items.map((e) => `
      <div class="browser-item" data-name="${esc(e.name)}" data-dir="${e.dir ? 1 : 0}">
        <span class="${e.dir ? 'dir' : ''}">${e.dir ? '📁' : '📄'}</span>
        <span class="name">${esc(e.name)}</span>
        <span class="size">${e.dir ? '' : fmtSize(e.size)}</span>
      </div>`).join('') : '<div class="empty">空目录</div>';
    $$('.browser-item', modal).forEach((el) => (el.onclick = () => {
      const name = el.dataset.name;
      if (el.dataset.dir === '1') load((current.replace(/\/$/, '')) + '/' + name);
      else { modal.querySelector('#bPick').onclick(); }
    }));
  }
  await load(current);
}

/* ================================== 推理 ================================== */
const ENV_SCRIPT = `echo "===HOST==="; hostname; uname -m; (cat /etc/os-release 2>/dev/null | head -2)
echo "===NPUCOUNT==="; (npu-smi info 2>&1 | grep -cE '^\\|[[:space:]]*[0-9]+[[:space:]]+910' || true)
echo "===NPULIST==="; npu-smi info -l 2>&1 | grep -E "Device Count|Total Count|NPU Name|Product Name" | head -8
echo "===NPU==="; npu-smi info 2>&1 | head -30
echo "===DRIVER==="; cat /usr/local/Ascend/driver/version.info 2>/dev/null | head -6
echo "===FIRMWARE==="; cat /usr/local/Ascend/firmware/version.info 2>/dev/null | head -4
echo "===CANN==="; (cat /usr/local/Ascend/ascend-toolkit/latest/version.cfg 2>/dev/null; cat /usr/local/Ascend/nnae/latest/version.cfg 2>/dev/null; ls /usr/local/Ascend 2>/dev/null) | head -12
echo "===DOCKER==="; docker --version 2>&1 | head -2; docker info --format '{{.ServerVersion}}' 2>&1 | head -2
echo "===PY==="; python3 -V 2>&1; python3 -c "import torch,torch_npu;print('torch',torch.__version__);print('torch_npu',torch_npu.__version__)" 2>&1 | head -4
echo "===RES==="; free -g 2>/dev/null | head -3; df -h / /data 2>/dev/null | head -5
echo "===PROC==="; ps -ef | grep -E "vllm|mindie|python3 -m" | grep -v grep | head -6`;

function sections(text) {
  const out = {};
  const re = /^===([A-Z]+)===$/gm;
  const marks = [];
  let m;
  while ((m = re.exec(text))) marks.push({ key: m[1], at: m.index, len: m[0].length });
  marks.forEach((mk, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].at : text.length;
    out[mk.key] = text.slice(mk.at + mk.len, end).trim();
  });
  return out;
}

function parseEnv(text) {
  const s = sections(text);
  // 卡数解析三级兜底：①专用计数段 ②-l 输出的 Device/Total Count ③info 表格逐卡行计数
  const countFromTable = (s.NPU || '').split('\n').filter((l) => /^\|\s*\d+\s+910/.test(l)).length;
  const npuCount = Number((s.NPUCOUNT || '').trim().split('\n').find((v) => /^\d+$/.test(v.trim())) || 0)
    || Number((s.NPULIST || '').match(/(?:Device|Total) Count\s*:\s*(\d+)/)?.[1] || 0)
    || countFromTable
    || (s.NPU ? (s.NPU.match(/\b910[A-Z][-\w]*/g) || []).length : 0);
  const driver = (s.DRIVER || '').match(/Version\s*=\s*([\d.]+)/)?.[1] || '';
  const firmware = (s.FIRMWARE || '').match(/Version\s*=\s*([\d.]+)/)?.[1] || '';
  const cann = (s.CANN || '').match(/Version\s*=\s*([\w.]+)/)?.[1]
    || (/ascend-toolkit|nnae|driver/i.test(s.CANN || '') ? '已安装（版本未读取）' : '');
  const docker = (s.DOCKER || '').match(/Docker version\s+([\d.]+)/)?.[1] || '';
  // 逐卡使用情况：AI Vector 利用率（n% / m%）+ HBM 占用（used/total MB，取行内最后一对非百分比数字）
  // 注意：新版驱动（26.x）每张卡拆成两行——主行只有健康/功耗，HBM 在同 NPU id 的续行里，需先合并
  const npuLines = (s.NPU || '').split('\n');
  const npuMerged = [];
  for (let i = 0; i < npuLines.length; i++) {
    const m = npuLines[i].match(/^\|\s*(\d+)(?:\s+\d+)?\s+(910\S*)/);
    if (!m) { npuMerged.push(npuLines[i]); continue; }
    let merged = npuLines[i];
    // 续行格式：| <ChipId> | 总线号 | ...（开头是 Chip id，不一定是 NPU id），只要不是新卡行就合并
    while (i + 1 < npuLines.length && /^\|\s*\d+(?:\s+\d+)?\s+\|/.test(npuLines[i + 1])) {
      merged += ' ' + npuLines[i + 1]; i++;
    }
    npuMerged.push(merged);
  }
  const npuCards = npuMerged.filter((l) => /^\|\s*\d+(?:\s+\d+)?\s+910/.test(l)).map((l, i) => {
    const id = Number((l.match(/^\|\s*(\d+)/) || [])[1] ?? i);
    const ai = Number((l.match(/(\d+(?:\.\d+)?)%\s*\//) || [])[1] ?? NaN);
    const cleaned = l.replace(/\d+(?:\.\d+)?%\s*\/\s*\d+(?:\.\d+)?%/g, '');
    const pairs = [...cleaned.matchAll(/(\d+)\s*\/\s*(\d+)/g)];
    const last = pairs[pairs.length - 1];
    const hbmUsed = last ? Number(last[1]) : NaN;
    const hbmTotal = last ? Number(last[2]) : NaN;
    const hbmPct = hbmTotal > 0 ? hbmUsed / hbmTotal : NaN;
    const busy = (!isNaN(ai) && ai >= 1) || (!isNaN(hbmPct) && hbmTotal > 0 && hbmPct >= 0.15) || (isNaN(ai) && isNaN(hbmPct));
    return { id, ai, hbmUsed, hbmTotal, busy };
  });
  const torch = (s.PY || '').match(/torch\s+([\d.]+)/)?.[1] || '';
  const torchNpu = (s.PY || '').match(/torch_npu\s+([\d.]+)/)?.[1] || '';
  const memLine = (s.RES || '').split('\n').find((l) => /^Mem:/.test(l.trim())) || '';
  const memGB = Number(memLine.trim().split(/\s+/)[1] || 0);
  const diskLines = (s.RES || '').split('\n').filter((l) => /^\S+\s+\S+\s+\S+\s+\S+\s+\d+%/.test(l.trim()));
  const worst = diskLines.map((l) => Number((l.match(/(\d+)%/) || [])[1] || 0)).reduce((a, b) => Math.max(a, b), 0);
  return { host: (s.HOST || '').split('\n')[0] || '', arch: (s.HOST || '').split('\n')[1] || '', npuCount, npuCards, driver, firmware, cann, docker, torch, torchNpu, memGB, diskUse: worst, raw: s };
}

function envChecks(e) {
  const items = [];
  items.push({
    state: e.npuCount >= 8 ? 'ok' : e.npuCount > 0 ? 'warn' : 'bad',
    title: `NPU 设备：${e.npuCount || 0} 张`,
    note: e.npuCount >= 8 ? '整机 8 卡齐全，可满足 TP8 部署' : e.npuCount > 0 ? '不足 8 卡，需确认是否被其他进程占用或容器未挂载全部设备' : '未识别到 NPU，检查驱动与 docker --device 挂载'
  });
  if (e.npuCards && e.npuCards.length) {
    const free = e.npuCards.filter((c) => !c.busy);
    const busy = e.npuCards.filter((c) => c.busy);
    items.push({
      state: free.length === e.npuCards.length ? 'ok' : free.length > 0 ? 'warn' : 'bad',
      title: `NPU 使用情况：空闲 ${free.length}/${e.npuCards.length} 张${busy.length ? `（占用：卡 ${busy.map((c) => c.id).join('、')}）` : ''}`,
      note: busy.length
        ? `判定依据：AI Vector 利用率 ≥1% 或 HBM 占用 ≥15%。查占用进程：npu-smi info -t proc -i <卡号>`
        : '全部空闲（AI Vector <1% 且 HBM <15%），可直接部署'
    });
  }
  items.push({ state: e.driver ? 'ok' : 'warn', title: `驱动版本：${e.driver || '未读取到'}`, note: e.driver ? '读取自 /usr/local/Ascend/driver/version.info' : '驱动信息缺失，确认容器内是否挂载 driver 目录' });
  items.push({ state: e.firmware ? 'ok' : 'warn', title: `固件版本：${e.firmware || '未读取到'}`, note: '驱动与固件需按官方配套表匹配' });
  items.push({ state: e.cann ? 'ok' : 'bad', title: `CANN 版本：${e.cann || '未安装或未挂载'}`, note: e.cann ? '读取自 ascend-toolkit/latest/version.cfg' : '未安装 Toolkit 或容器未挂载 /usr/local/Ascend' });
  items.push({ state: e.docker ? 'ok' : 'bad', title: `Docker：${e.docker || '不可用'}`, note: e.docker ? '' : '无法执行 docker，检查 docker 服务与权限' });
  items.push({
    state: e.torch && e.torchNpu ? 'ok' : 'warn',
    title: `Python 框架：torch ${e.torch || '—'} / torch_npu ${e.torchNpu || '—'}`,
    note: e.torch && e.torchNpu ? '版本需与 CANN 配套表一致' : '未导入 torch_npu，可能未 source set_env.sh 或版本不匹配'
  });
  items.push({
    state: e.memGB >= 256 ? 'ok' : e.memGB >= 128 ? 'warn' : 'bad',
    title: `主机内存：${e.memGB || 0} GB`,
    note: e.memGB >= 256 ? '' : '大模型权重加载峰值较高，建议 ≥256GB'
  });
  items.push({
    state: e.diskUse === 0 ? 'info' : e.diskUse < 80 ? 'ok' : e.diskUse < 90 ? 'warn' : 'bad',
    title: `磁盘最高使用率：${e.diskUse || 0}%`,
    note: e.diskUse >= 80 ? '权重与日志占用较快，建议清出空间后再拉取模型' : ''
  });
  return items;
}

/* 推理 · 步骤构建器 */

BUILDERS.env = (host) => {
  const data = state.data.infer;
  const nHosts = sshHosts().length;
  host.innerHTML = card('Step 1 · 环境检查', '一次性采集硬件、驱动固件、CANN、Docker、Python 依赖与资源水位',
    `<div class="btn-row">
       <label class="muted" style="display:inline-flex;align-items:center;gap:6px"><input type="radio" name="envMode" value="single" ${nHosts > 1 ? '' : 'checked'} /> 单机</label>
       ${nHosts > 1 ? `<label class="muted" style="display:inline-flex;align-items:center;gap:6px"><input type="radio" name="envMode" value="multi" checked /> 多机（全部 ${nHosts} 台在线节点）</label>` : ''}
       <button class="btn" id="btnEnv">开始环境检查</button>
       <span class="muted">约 10–20 秒 · 只读命令，不修改服务器${nHosts > 1 ? ' · 多机模式逐台采集并汇总' : ''}</span>
     </div>
     <div id="envOut"></div>`);
  const btn = $('#btnEnv', host);
  btn.onclick = () => withBusy(btn, async () => {
    const multi = host.querySelector('input[name="envMode"]:checked').value === 'multi' && nHosts > 1;
    if (multi) {
      const rs = await runEachHost(ENV_SCRIPT);
      const per = rs.map(({ session, r }) => ({ sess: session, e: parseEnv(r.out), code: r.code }));
      data.envAll = per; data.envMulti = true;
      const totalNpu = per.reduce((a, x) => a + (x.e.npuCount || 0), 0);
      const totalFree = per.reduce((a, x) => a + ((x.e.npuCards || []).filter((c) => !c.busy).length), 0);
      const cannSet = [...new Set(per.map((x) => x.e.cann || '未识别'))];
      const rows = per.map((x) => `<tr>
        <td>${esc(x.sess.host)}</td><td>${x.e.npuCount || 0} 张（空闲 ${(x.e.npuCards || []).filter((c) => !c.busy).length}）</td>
        <td>${esc(x.e.cann || '—')}</td><td>${esc(x.e.driver || '—')}</td><td>${esc(x.e.docker || '—')}</td>
        <td>${x.code === 0 ? '✅' : '❌ 连接/执行失败'}</td></tr>`).join('');
      $('#envOut', host).innerHTML = `
        <div class="divider"></div>
        ${kv([['集群节点', `${per.length} 台`], ['NPU 总数', `${totalNpu} 张（空闲 ${totalFree}）`], ['CANN 一致性', cannSet.length === 1 ? `✅ 各节点一致：${cannSet[0]}` : `⚠️ 版本不一致：${cannSet.join(' / ')}`]])}
        <div class="divider"></div>
        <table class="table"><thead><tr><th>节点</th><th>NPU</th><th>CANN</th><th>驱动</th><th>Docker</th><th>状态</th></tr></thead><tbody>${rows}</tbody></table>
        ${per.length === 1 ? '' : '<p class="muted" style="margin-top:8px">📌 多机推理需各节点 CANN / 驱动 / 镜像版本一致；NPU 空闲卡数决定跨机 TP 总规模。</p>'}
        ${raw(per.map((x) => `===== ${x.sess.host} =====\n` + (x.e.raw ? Object.values(x.e.raw).join('\n\n') : '')).join('\n\n\n'))}`;
      toast(`多机环境检查完成：${per.length} 台 · NPU ${totalNpu} 张`);
      return;
    }
    const r = await run(ENV_SCRIPT);
    const e = parseEnv(r.out);
    data.env = e; data.envMulti = false;
    const checks = envChecks(e);
    data.envOk = checks.filter((c) => c.state === 'bad').length === 0;
    $('#envOut', host).innerHTML = `
      <div class="divider"></div>
      ${kv([['主机', e.host], ['架构', e.arch], ['NPU', `${e.npuCount} 张${e.npuCards && e.npuCards.length ? `（空闲 ${e.npuCards.filter((c) => !c.busy).length}）` : ''}`], ['CANN', e.cann], ['驱动 / 固件', `${e.driver || '—'} / ${e.firmware || '—'}`]])}
      <div class="divider"></div>
      ${checklist(checks)}
      ${raw(r.out)}`;
    toast('环境检查完成');
  });
  if (data.env && !data.envMulti) {
    $('#envOut', host).innerHTML = `<div class="divider"></div>${checklist(envChecks(data.env))}${raw(data.env.raw ? Object.values(data.env.raw).join('\n\n') : '')}`;
  } else if (data.envAll && data.envMulti) {
    const per = data.envAll;
    const totalNpu = per.reduce((a, x) => a + (x.e.npuCount || 0), 0);
    $('#envOut', host).innerHTML = `<div class="divider"></div>${kv([['集群节点', `${per.length} 台`], ['NPU 总数', `${totalNpu} 张`]])}<p class="muted">重新点「开始环境检查」刷新各节点状态。</p>`;
  }
};

BUILDERS.model = (host) => {
  const data = state.data.infer;
  host.innerHTML = card('Step 2 · 选择权重路径', '校验模型目录完整性：config、分片权重、tokenizer',
    `<div class="grid c2">
       ${field('mPath', '权重目录（服务器绝对路径）', data.modelPath || '', '/data/models/DeepSeek-V4-Flash-w8a8')}
       <div class="field"><label>操作</label><div class="btn-row">
         <button class="btn ghost" id="btnBrowse">浏览目录</button>
         <button class="btn" id="btnValidate">校验完整性</button>
       </div></div>
     </div>
     <div id="modelOut"></div>`);
  $('#btnBrowse', host).onclick = () => {
    browse(sectionValue('mPath') || '/data/models', (p) => { $('#mPath').value = p; data.modelPath = p; toast('已选择 ' + p); });
  };
  // 权重路径实时同步到状态，Step3 创建容器时保持一致
  $('#mPath', host).addEventListener('input', (e) => { data.modelPath = e.target.value.trim(); });
  const btn = $('#btnValidate', host);
  btn.onclick = () => withBusy(btn, async () => {
    const p = sectionValue('mPath');
    if (!p) { toast('请填写权重目录'); return; }
    const script = `P=${JSON.stringify(p)}
echo "===LIST==="; ls -1 "$P" 2>&1 | head -40
echo "===SIZE==="; du -sh "$P" 2>/dev/null
echo "===FILES==="; for f in config.json generation_config.json tokenizer.json tokenizer_config.json model.safetensors.index.json; do if [ -e "$P/$f" ]; then echo "OK $f"; else echo "MISS $f"; fi; done
echo "===SHARDS==="; ls -1 "$P"/*.safetensors 2>/dev/null | wc -l; ls -1 "$P"/*.bin 2>/dev/null | wc -l`;
    const r = await run(script);
    const sec = sections(r.out);
    const files = (sec.FILES || '').split('\n').filter(Boolean);
    const size = (sec.SIZE || '').trim();
    const shardLines = (sec.SHARDS || '').trim().split('\n');
    const safetensors = Number(shardLines[0] || 0);
    const bins = Number(shardLines[1] || 0);
    const hasCfg = files.some((l) => l === 'OK config.json');
    const hasTok = files.some((l) => l.startsWith('OK tokenizer'));
    const count = safetensors || bins;
    const checks = [
      { state: hasCfg ? 'ok' : 'bad', title: '模型配置 config.json', note: hasCfg ? '存在' : '缺失，无法推断模型结构' },
      { state: count > 0 ? 'ok' : 'bad', title: `权重分片：${count} 个${safetensors ? '（safetensors）' : bins ? '（bin）' : ''}`, note: count ? '存在权重文件' : '未找到 .safetensors / .bin 权重' },
      { state: hasTok ? 'ok' : 'warn', title: 'Tokenizer 文件', note: hasTok ? '存在' : '缺失 tokenizer，部分引擎会启动失败' },
      { state: size ? 'ok' : 'warn', title: `目录体积：${size || '未读取到'}`, note: '体积异常偏小通常意味着分片下载不全' }
    ];
    data.modelPath = p; data.modelSize = size; data.modelShards = count; data.modelOk = hasCfg && count > 0;
    $('#modelOut', host).innerHTML = `<div class="divider"></div>${checklist(checks)}
      <div class="divider"></div><div class="muted">目录内容（前 40 项）</div><pre class="raw">${esc(sec.LIST || '')}</pre>`;
    toast('权重校验完成');
  });
};

BUILDERS.container = (host) => {
  const d = state.data.infer;
  const defName = d.containerName || 'fae-infer';
  host.innerHTML = card('Step 3 · 创建推理容器', '按官方推荐参数挂载 NPU 设备、驱动与权重目录',
    `<div class="grid c3">
      <div class="field"><label for="cImage">镜像</label>
        <div class="img-wrap">
          <input id="cImage" type="text" value="${esc(d.image || 'mindie:2.0.T3-800I-A3')}" placeholder="mindie / vllm-ascend 官方镜像" autocomplete="off" />
          <button type="button" class="img-dd-btn" id="cImageBtn" title="列出服务器已有镜像">▼</button>
          <div class="img-dd" id="cImageDD" style="display:none"></div>
        </div>
        <span class="tip">点 ▼ 列出服务器 docker images 镜像，可选可手输</span></div>
      ${field('cName', '容器名', defName, 'fae-infer')}
      ${field('cPort', '服务端口', d.port || '8000', '8000', '', 'number')}
      ${field('cWeights', '权重目录（宿主机）', d.modelPath || '/data/models', '/data/models/xxx')}
      ${field('cMount', '容器内挂载点', d.mount || '/mnt/models', '/mnt/models')}
      ${field('cShm', '共享内存 shm-size', d.shm || '100g', '100g', '大模型推理建议 ≥100g')}
     </div>
     <div class="btn-row" style="margin-top:4px">
       ${sshHosts().length > 1 ? `<label class="muted" style="display:inline-flex;align-items:center;gap:6px"><input type="radio" name="ctMode" value="multi" checked /> 多机广播（向全部 ${sshHosts().length} 台创建同名容器）</label>
       <label class="muted" style="display:inline-flex;align-items:center;gap:6px"><input type="radio" name="ctMode" value="single" /> 仅主主机</label>
       <span class="muted">多机部署时每台各建一个容器（同镜像同挂载），TP 由 Step4 跨机编排</span>` : ''}
     </div>
     <div class="divider"></div>
     <div class="field"><label>生成的 docker run 命令（可手动微调后执行）</label>
       <textarea id="cCmd" rows="7"></textarea></div>
     <div class="btn-row" style="margin-top:12px">
       <button class="btn ghost" id="cGen">生成命令</button>
       <button class="btn" id="cCreate">执行创建</button>
       <button class="btn ghost" id="cState">检查容器状态</button>
     </div>
     <div id="cOut"></div>`);

  // 服务器已有镜像 → 自定义下拉（docker images，含大小与创建时间）
  const imgIn = $('#cImage', host), imgDD = $('#cImageDD', host), imgBtn = $('#cImageBtn', host);
  async function loadImages(silent = false) {
    if (!state.session || state.session.mode !== 'ssh') { if (!silent) toast('请先连接服务器'); return null; }
    const r = await run(`docker images --format '{{.Repository}}:{{.Tag}}|{{.Size}}|{{.CreatedSince}}' 2>&1 | grep -v '<none>' | sort -u | head -100`, { silent: true });
    if (r.code === 0 && r.out.includes('|')) {
      const imgs = r.out.split('\n').map((x) => x.trim()).filter((x) => x.includes('|')).map((x) => {
        const [name, size, created] = x.split('|');
        return { name, size: size || '', created: created || '' };
      });
      d.imageOptions = imgs;
      return imgs;
    }
    if (!silent) toast('镜像查询失败：' + ((r.out || r.err || '').split('\n')[0] || 'docker 不可用'));
    return null;
  }
  function renderDD(imgs) {
    imgDD.innerHTML = imgs.length
      ? imgs.map((im) => `<div class="img-opt" data-name="${esc(im.name)}"><b>${esc(im.name)}</b><span>${esc(im.size)} · ${esc(im.created)}</span></div>`).join('')
      : '<div class="img-opt empty">服务器上没有 docker 镜像</div>';
    imgDD.style.display = 'block';
  }
  imgBtn.onclick = async () => {
    if (imgDD.style.display === 'block') { imgDD.style.display = 'none'; return; }
    let imgs = d.imageOptions;
    if (!imgs) { imgBtn.disabled = true; imgs = await loadImages(false); imgBtn.disabled = false; if (!imgs) return; }
    renderDD(imgs);
  };
  imgDD.addEventListener('click', (e) => {
    const opt = e.target.closest('.img-opt');
    if (!opt || !opt.dataset.name) return;
    imgIn.value = opt.dataset.name;
    imgDD.style.display = 'none';
    imgIn.dispatchEvent(new Event('change')); // 触发已有监听，同步更新 docker run 命令
  });
  document.addEventListener('click', (e) => {
    if (imgDD.style.display === 'block' && !imgDD.contains(e.target) && e.target !== imgBtn) imgDD.style.display = 'none';
  });
  if (state.session && state.session.mode === 'ssh') loadImages(true);

  function buildCmd() {
    const name = sectionValue('cName') || 'fae-infer';
    const image = sectionValue('cImage');
    const shm = sectionValue('cShm') || '100g';
    const hostW = sectionValue('cWeights');
    const mount = sectionValue('cMount') || '/mnt/models';
    const devs = Array.from({ length: 8 }, (_, i) => `  --device=/dev/davinci${i} \\`).join('\n');
    return `docker run -itd --name ${name} --privileged=true --net=host --ipc=host \\
  --shm-size=${shm} \\
  --device=/dev/davinci_manager --device=/dev/devmm_svm --device=/dev/hisi_hdc \\
${devs}
  -v /usr/local/dcmi:/usr/local/dcmi \\
  -v /usr/local/bin/npu-smi:/usr/local/bin/npu-smi \\
  -v /usr/local/Ascend/driver:/usr/local/Ascend/driver \\
  -v /etc/ascend_install.info:/etc/ascend_install.info \\
  -v ${hostW}:${mount} \\
  ${image} bash`;
  }
  const ta = $('#cCmd', host);
  ta.value = buildCmd();
  $('#cGen', host).onclick = () => { ta.value = buildCmd(); toast('已根据表单重新生成'); };
  $$('input, select', host).forEach((el) => el.addEventListener('change', () => { if (ta.value) ta.value = buildCmd(); }));
  // 权重目录与 Step2 选择的目录保持一致（双向同步）
  $('#cWeights', host).addEventListener('input', (e) => { d.modelPath = e.target.value.trim(); });
  // 容器内挂载点实时同步，供 Step4 模型路径默认值使用
  $('#cMount', host).addEventListener('input', (e) => { d.mount = e.target.value.trim(); });

  const create = $('#cCreate', host);
  create.onclick = () => withBusy(create, async () => {
    const name = sectionValue('cName');
    const cmd = ta.value.trim();
    if (!name || !cmd) { toast('容器名与命令不能为空'); return; }
    const script = `set -e
if docker ps -a --format '{{.Names}}' | grep -qx ${JSON.stringify(name)}; then
  echo "容器 ${name} 已存在，未重复创建"; docker ps -a --filter name=${JSON.stringify(name)} --format '{{.Names}}\\t{{.Status}}\\t{{.Image}}'; exit 0
fi
${cmd}
sleep 2
docker ps -a --filter name=${JSON.stringify(name)} --format '{{.Names}}\\t{{.Status}}\\t{{.Image}}'`;
    d.containerName = name; d.image = sectionValue('cImage'); d.port = sectionValue('cPort'); d.mount = sectionValue('cMount');
    const multi = sshHosts().length > 1 && host.querySelector('input[name="ctMode"]:checked')?.value === 'multi';
    if (multi) {
      const rs = await runEachHost(script, { confirm: true, timeout: 300000 });
      const okCnt = rs.filter((x) => x.r.code === 0).length;
      $('#cOut', host).innerHTML = `<div class="divider"></div>
        <div class="notice ${okCnt === rs.length ? '' : 'bad'}">多机广播完成：${okCnt}/${rs.length} 台成功${okCnt === rs.length ? '，请逐台确认容器状态为 Up。' : '，失败节点请查看原始输出。'}</div>
        ${rs.map((x) => `<div class="muted" style="margin-top:10px">节点 ${esc(x.session.host)}（exit ${x.r.code}）</div><pre class="raw">${esc(x.r.out || x.r.err)}</pre>`).join('')}`;
      toast(`多机创建完成：${okCnt}/${rs.length} 台成功`);
      return;
    }
    const r = await run(script, { confirm: true, timeout: 300000 });
    $('#cOut', host).innerHTML = `<div class="divider"></div>
      <div class="notice ${r.code === 0 ? '' : 'bad'}">${r.code === 0 ? '容器创建流程完成，请确认状态为 Up。' : '创建失败，请查看原始输出中的 docker 报错。'}</div>
      <pre class="raw">${esc(r.out || r.err)}</pre>`;
  });

  const st = $('#cState', host);
  st.onclick = () => withBusy(st, async () => {
    const name = sectionValue('cName') || 'fae-infer';
    const q = `docker ps -a --filter name=${JSON.stringify(name)} --format '{{.Names}}\\t{{.Status}}\\t{{.Image}}'`;
    const multi = sshHosts().length > 1 && host.querySelector('input[name="ctMode"]:checked')?.value === 'multi';
    if (multi) {
      const rs = await runEachHost(q);
      $('#cOut', host).innerHTML = `<div class="divider"></div>${rs.map((x) => `<div class="muted" style="margin-top:10px">节点 ${esc(x.session.host)}</div><pre class="raw">${esc(x.r.out || '未找到该容器')}</pre>`).join('')}`;
      return;
    }
    const r = await run(q);
    $('#cOut', host).innerHTML = `<div class="divider"></div><div class="muted">容器状态</div><pre class="raw">${esc(r.out || '未找到该容器')}</pre>`;
  });
};

BUILDERS.serve = (host) => {
  const d = state.data.infer;
  host.innerHTML = card('Step 4 · 实际推理操作', '生成启动脚本 → 拉起服务 → 健康检查 → 发一条测试请求',
    `<div class="grid c3">
      ${select('sEngine', '推理引擎', ['vLLM-Ascend', 'MindIE'], d.engine || 'vLLM-Ascend')}
      ${containerField('sContainer', d.containerName || 'fae-infer')}
      ${field('sModel', '模型路径（容器内）', d.serveModel || d.mount || '/mnt/models', '与 Step3 容器内挂载点保持一致')}
      ${field('sTP', '张量并行 TP', '8', '8', '8 卡整机一般 TP8 或 TP4×DP2', 'number')}
      ${field('sLen', 'max-model-len', '32768', '32768', '', 'number')}
      ${field('sPort', '服务端口', d.port || '8000', '8000', '', 'number')}
      ${select('sQuant', '量化方式', ['无', 'w8a8', 'w4a16', 'fp8（需芯片支持）'], d.quant || '无')}
      ${field('sName', 'served-model-name', d.servedName || 'fae-model', 'fae-model')}
      <div class="field"><label>附加参数</label><input id="sExtra" value="${esc(d.extra || '')}" placeholder="--enable-prefix-caching" /></div>
     </div>
     <div class="divider"></div>
     <div class="field"><label>model-name（选择权重目录中的模型子目录）</label>
       <div class="img-wrap">
         <input id="sMName" type="text" value="${esc(d.modelName || '')}" placeholder="点 ▼ 列出权重目录内容，或手输" autocomplete="off" />
         <button type="button" class="img-dd-btn" id="sMNameBtn" title="列出权重目录内容">▼</button>
         <div class="img-dd" id="sMNameDD" style="display:none"></div>
       </div>
       <span class="tip" id="sMNameTip">来自 Step2 权重目录，最终 --model = 模型路径/model-name</span></div>
     <div class="divider"></div>
     <div class="field"><label>空闲卡选择（多选，决定张量并行与可见卡）</label>
       <div class="img-wrap">
         <input id="sCards" type="text" value="${esc(d.selectedCards ? d.selectedCards.join(',') : '')}" placeholder="点 ▼ 多选空闲卡，如 0,1,2" autocomplete="off" />
         <button type="button" class="img-dd-btn" id="sCardsBtn" title="选择空闲卡（来自 Step1 环境检查）">▼</button>
         <div class="img-dd" id="sCardsDD" style="display:none"></div>
       </div>
       <span class="tip" id="sCardsTip">来自 Step1 环境检查的空闲卡；TP = 所选卡数</span></div>
     <div id="sMulti" style="margin-top:12px"></div>
     <div class="divider"></div>
     <div class="btn-row">
       <button class="btn ghost" id="sGen">重新生成脚本</button>
       <button class="btn" id="sStart">启动服务</button>
       <button class="btn ghost" id="sLog">查看日志</button>
       <button class="btn ghost" id="sHealth">健康检查</button>
       <button class="btn ghost" id="sTest">测试推理</button>
     </div>
     <div class="field" style="margin-top:12px"><label>启动脚本（可编辑，启动服务时按此内容下发执行）</label>
       <textarea id="sScript" rows="12" spellcheck="false"></textarea></div>
     <div id="sOut"></div>`);

  function buildScript() {
    const engine = sectionValue('sEngine');
    const base = (sectionValue('sModel') || '/mnt/models').replace(/\/+$/, '');
    const mname = sectionValue('sMName');
    const model = mname ? `${base}/${mname}` : base;
    const tp = sectionValue('sTP') || '8';
    const selCards = (d.selectedCards || []).map(Number).filter((n) => !isNaN(n)).sort((a, b) => a - b);
    const visDevs = selCards.length ? selCards.join(',') : `$(seq -s, 0 $(( ${tp} - 1 )))`;
    const len = sectionValue('sLen') || '32768';
    const port = sectionValue('sPort') || '8000';
    const quant = sectionValue('sQuant');
    const name = sectionValue('sName') || 'fae-model';
    const extra = sectionValue('sExtra');
    const q = quant === '无' || quant.startsWith('fp8') ? '' : `--quantization ${quant}`;
    if (engine === 'MindIE') {
      return `#!/bin/bash
source /usr/local/Ascend/ascend-toolkit/set_env.sh 2>/dev/null
export ASCEND_RT_VISIBLE_DEVICES=${visDevs}
export PYTORCH_NPU_ALLOC_CONF=expandable_segments:True
# MindIE 2.x 通过配置文件启动，请按镜像内版本调整 config.json 后执行
mindie_service --model_path ${model} --tp ${tp} --max_seq_len ${len} --port ${port} ${q} ${extra}`;
    }
    return `#!/bin/bash
source /usr/local/Ascend/ascend-toolkit/set_env.sh 2>/dev/null
export ASCEND_RT_VISIBLE_DEVICES=${visDevs}
export PYTORCH_NPU_ALLOC_CONF=expandable_segments:True
export OMP_PROC_BIND=false
export TASK_QUEUE_ENABLE=1
python3 -m vllm.entrypoints.openai.api_server \\
  --model ${model} \\
  --served-model-name ${name} \\
  --trust-remote-code \\
  --tensor-parallel-size ${tp} \\
  --max-model-len ${len} \\
  --port ${port} \\
  --gpu-memory-utilization 0.92 ${q} ${extra}`;
  }

  // 容器名下拉：查询服务器所有容器（docker ps -a），输入内容按正则过滤
  bindContainerPicker(host, 'sContainer', { onPick: (v) => { d.containerName = v; } });

  // 模型路径（容器内）与 Step3 容器内挂载点保持一致（双向同步）
  $('#sModel', host).addEventListener('input', (e) => { const v = e.target.value.trim(); d.serveModel = v; d.mount = v; });

  // model-name 下拉：列出 Step2 权重目录内容（服务器实时查询，可手输）
  const mIn = $('#sMName', host), mDD = $('#sMNameDD', host), mBtn = $('#sMNameBtn', host), mTip = $('#sMNameTip', host);
  let mLoaded = false;
  async function loadModelNames(silent = true) {
    const hostDir = d.modelPath;
    if (!state.session || state.session.mode !== 'ssh' || !hostDir) {
      if (!silent) toast(!state.session || state.session.mode !== 'ssh' ? '请先连接服务器' : '请先在 Step2 填写权重目录');
      return;
    }
    if (mLoaded && silent) return;
    // 优先列子目录；没有子目录时回退为全部条目
    const r = await run(`P=${JSON.stringify(hostDir)}; D=$(ls -1p "$P" 2>/dev/null | grep '/$' | sed 's:/$::' | head -60); if [ -n "$D" ]; then echo "$D"; else ls -1 "$P" 2>/dev/null | head -60; fi`, { silent });
    if (r.code === 0 && r.out.trim()) {
      const items = r.out.split('\n').map((x) => x.trim()).filter(Boolean);
      mDD.innerHTML = items.map((n) => `<div class="img-opt" data-name="${esc(n)}"><b>${esc(n)}</b><span>${esc(hostDir)}/${esc(n)}</span></div>`).join('');
      if (items.length) mLoaded = true;
    } else {
      mDD.innerHTML = `<div class="img-opt empty">权重目录为空或不可读：${esc(hostDir || '未填写')}</div>`;
      if (!silent) toast('无法读取权重目录内容');
    }
  }
  mBtn.onclick = async (e) => {
    e.stopPropagation();
    if (mDD.style.display === 'block') { mDD.style.display = 'none'; return; }
    mDD.style.display = 'block';
    if (!mLoaded) { mDD.innerHTML = '<div class="img-opt empty">正在读取权重目录…</div>'; await loadModelNames(false); }
  };
  mDD.addEventListener('click', (e) => {
    const opt = e.target.closest('.img-opt');
    if (!opt || !opt.dataset.name) return;
    mIn.value = opt.dataset.name;
    d.modelName = opt.dataset.name;
    mDD.style.display = 'none';
  });
  mIn.addEventListener('input', () => { d.modelName = mIn.value.trim(); });
  document.addEventListener('click', (e) => { if (!mDD.contains(e.target) && e.target !== mBtn) mDD.style.display = 'none'; });
  if (state.session && state.session.mode === 'ssh' && d.modelPath) loadModelNames(true);

  const scriptTa = $('#sScript', host);
  // 启动脚本持久化到 state，供 Step5 精度测试 / Step6 性能测试读取（以脚本实际内容为准）
  scriptTa.value = d.serveScript || buildScript();
  d.serveScript = scriptTa.value;
  const setScript = (v) => { scriptTa.value = v; d.serveScript = v; };
  let scriptDirty = false;
  scriptTa.addEventListener('input', () => { scriptDirty = true; d.serveScript = scriptTa.value; });
  $('#sGen', host).onclick = () => { setScript(buildScript()); scriptDirty = false; toast('已按当前表单重新生成脚本（可直接编辑）'); };

  // 空闲卡多选下拉（数据来自 Step1 环境检查），TP 与可见卡随所选卡数联动
  const cIn = $('#sCards', host), cDD = $('#sCardsDD', host), cBtn = $('#sCardsBtn', host);
  const envCards = (d.env && d.env.npuCards) || [];
  const freeIds = envCards.filter((c) => !c.busy).map((c) => c.id);
  if (!d.selectedCards && freeIds.length) {
    d.selectedCards = [...freeIds];
    cIn.value = freeIds.join(',');
    $('#sTP', host).value = String(freeIds.length);
    setScript(buildScript());
  }
  function syncCards(v) {
    const ids = [...new Set(String(v).split(/[,，\s]+/).map((x) => parseInt(x, 10)).filter((n) => !isNaN(n)))].sort((a, b) => a - b);
    d.selectedCards = ids;
    $('#sTP', host).value = String(ids.length || 8);
    if (!scriptDirty) setScript(buildScript());
    return ids;
  }
  function renderCardsDD() {
    if (!envCards.length) { cDD.innerHTML = '<div class="img-opt empty">请先在 Step1 运行环境检查</div>'; return; }
    const sel = d.selectedCards || [];
    const free = envCards.filter((c) => !c.busy);
    const busy = envCards.filter((c) => c.busy);
    cDD.innerHTML = (free.length
      ? free.map((c) => `<div class="img-opt" data-id="${c.id}"><b>${sel.includes(c.id) ? '☑' : '☐'} 卡 ${c.id}</b><span>空闲 · 点击切换选中</span></div>`).join('')
      : '<div class="img-opt empty">当前没有空闲卡（全部被占用）</div>')
      + busy.map((c) => `<div class="img-opt" style="opacity:.45"><b>⛔ 卡 ${c.id}</b><span>占用中，不可选</span></div>`).join('');
  }
  cBtn.onclick = (e) => { e.stopPropagation(); if (cDD.style.display === 'block') { cDD.style.display = 'none'; return; } renderCardsDD(); cDD.style.display = 'block'; };
  cDD.addEventListener('click', (e) => {
    const opt = e.target.closest('.img-opt[data-id]');
    if (!opt) return;
    const id = Number(opt.dataset.id);
    const sel = new Set(d.selectedCards || []);
    sel.has(id) ? sel.delete(id) : sel.add(id);
    const ids = [...sel].sort((a, b) => a - b);
    d.selectedCards = ids;
    cIn.value = ids.join(',');
    $('#sTP', host).value = String(ids.length || 8);
    if (!scriptDirty) setScript(buildScript());
    opt.querySelector('b').textContent = `${sel.has(id) ? '☑' : '☐'} 卡 ${id}`;
  });
  cIn.addEventListener('change', () => { syncCards(cIn.value); });
  document.addEventListener('click', (e) => { if (!cDD.contains(e.target) && e.target !== cBtn) cDD.style.display = 'none'; });

  /* ---- 多机部署面板（≥2 台在线 SSH 主机时出现） ---- */
  const multiBox = $('#sMulti', host);
  const cluster = sshHosts();
  const primary = state.session;
  const cNameOf = () => sectionValue('sContainer') || 'fae-infer';
  if (cluster.length > 1 && primary && primary.mode === 'ssh') {
    multiBox.innerHTML = `
      <div class="muted" style="margin-bottom:8px">🖥 多机部署（集群 ${cluster.length} 台在线 · Ray 跨机组网，vLLM 分布式后端）</div>
      <div class="grid c2">
        ${field('sMasterIp', '主节点 IP（Ray Head）', d.masterIp || primary.realHost || primary.host, '主主机 IP，工作节点需能访问')}
        ${field('sNNodes', '参与节点数', String(cluster.length), String(cluster.length), '', 'number')}
      </div>
      <div class="btn-row">
        <button class="btn ghost" id="sRayHead">① 主节点启动 Ray Head</button>
        <button class="btn ghost" id="sRayJoin">② 工作节点加入 Ray</button>
        <button class="btn" id="sMultiStart">③ 主节点启动跨机服务</button>
      </div>
      <div id="sMultiOut"></div>`;
    $('#sRayHead', host).onclick = () => withBusy($('#sRayHead', host), async () => {
      const cmd = `docker exec ${cNameOf()} bash -c "source /usr/local/Ascend/ascend-toolkit/set_env.sh 2>/dev/null; ray stop --force 2>/dev/null; ray start --head --port=6379 --num-cpus=8; sleep 3; ray status"`;
      const r = await runOn(cmd, primary, { confirm: true, timeout: 120000 });
      $('#sMultiOut', host).innerHTML = `<div class="divider"></div><div class="muted">主节点 Ray 状态</div><pre class="raw">${esc(r.out || r.err)}</pre>`;
    });
    $('#sRayJoin', host).onclick = () => withBusy($('#sRayJoin', host), async () => {
      const ip = sectionValue('sMasterIp');
      if (!ip) { toast('请填写主节点 IP'); return; }
      d.masterIp = ip;
      const workers = cluster.filter((h) => h.id !== primary.id);
      if (!workers.length) { toast('没有工作节点（其余主机未连接）'); return; }
      for (const w of workers) {
        Console.write(`\n════ 工作节点 ${w.host} 加入 Ray ════\n`, 'k');
        const r = await runOn(`docker exec ${cNameOf()} bash -c "ray stop --force 2>/dev/null; ray start --address=${JSON.stringify(ip)}:6379 --num-cpus=8"`, w, { silent: true });
        Console.write(r.out || r.err || '(无输出)'); Console.end(r.code);
        Console.write(`节点 ${w.host} exit ${r.code}\n`, r.code === 0 ? 'k' : 'e');
      }
      $('#sMultiOut', host).innerHTML = `<div class="divider"></div><div class="notice">工作节点下发完成（${workers.length} 台），可在主节点执行 ray status 验证组网。</div>`;
      toast(`已向 ${workers.length} 台工作节点下发加入命令`);
    });
    $('#sMultiStart', host).onclick = () => withBusy($('#sMultiStart', host), async () => {
      const nn = Number(sectionValue('sNNodes')) || cluster.length;
      const perCards = (d.selectedCards || []).length || 8;
      const totalTp = nn * perCards;
      let sc = (scriptTa.value || '').trim() || buildScript();
      if (!(scriptTa.value || '').trim()) setScript(sc);
      // 跨机适配：TP 改为总卡数，分布式后端强制 ray
      sc = sc.replace(/--tensor-parallel-size\s+\d+/, `--tensor-parallel-size ${totalTp}`);
      if (!sc.includes('--distributed-executor-backend')) {
        sc = sc.replace(/(\s--port\s)/, ' --distributed-executor-backend ray $1');
      }
      setScript(sc);
      const port = sectionValue('sPort') || '8000';
      const b64 = btoa(unescape(encodeURIComponent(sc)));
      const cmd = `set -e
docker exec ${cNameOf()} bash -c "echo ${b64} | base64 -d > /workspace/start_fae_multi.sh && chmod +x /workspace/start_fae_multi.sh"
docker exec -d ${cNameOf()} bash -c "cd /workspace && nohup bash /workspace/start_fae_multi.sh > /workspace/fae_serve.log 2>&1 &"
echo "跨机服务已启动：${nn} 节点 × ${perCards} 卡 = TP${totalTp}，端口 ${port}"
sleep 12
docker exec ${cNameOf()} bash -c "tail -n 30 /workspace/fae_serve.log" 2>/dev/null || true`;
      const r = await runOn(cmd, primary, { confirm: true, timeout: 300000 });
      $('#sMultiOut', host).innerHTML = `<div class="divider"></div><div class="notice">跨机启动命令已下发主节点。日志出现 ray 初始化与权重加载即正常；日志若出现 <b>listening on 0.0.0.0:${port}</b> 表示服务就绪。</div>
        <pre class="raw">${esc(r.out || r.err)}</pre>`;
      toast('跨机服务启动命令已下发');
    });
  } else {
    multiBox.innerHTML = cluster.length > 1 ? '' : '';
  }

  const start = $('#sStart', host);
  start.onclick = () => withBusy(start, async () => {
    const name = sectionValue('sContainer') || 'fae-infer';
    const port = sectionValue('sPort') || '8000';
    const script = (scriptTa.value || '').trim() || buildScript();
    if (!(scriptTa.value || '').trim()) setScript(script);
    d.serveScript = script; // 记录实际下发的启动脚本，供精度/性能测试配置对齐
    const b64 = btoa(unescape(encodeURIComponent(script)));
    const cmd = `set -e
docker exec ${name} bash -c "echo ${b64} | base64 -d > /workspace/start_fae.sh && chmod +x /workspace/start_fae.sh"
docker exec -d ${name} bash -c "cd /workspace && nohup bash /workspace/start_fae.sh > /workspace/fae_serve.log 2>&1 &"
echo "服务已在容器 ${name} 内后台启动，端口 ${port}"
sleep 12
docker exec ${name} bash -c "tail -n 30 /workspace/fae_serve.log" 2>/dev/null || true`;
    const r = await run(cmd, { confirm: true, timeout: 300000 });
    d.engine = sectionValue('sEngine'); d.serveModel = sectionValue('sModel');
    d.servePort = port; d.quant = sectionValue('sQuant'); d.extra = sectionValue('sExtra');
    $('#sOut', host).innerHTML = `<div class="divider"></div><div class="notice">启动命令已下发。日志若出现 <b>listening on 0.0.0.0:${port}</b> 表示服务就绪。</div>
      <pre class="raw">${esc(r.out || r.err)}</pre>`;
  });

  const log = $('#sLog', host);
  log.onclick = () => withBusy(log, async () => {
    const name = sectionValue('sContainer') || 'fae-infer';
    const r = await run(`docker exec ${name} bash -c "tail -n 120 /workspace/fae_serve.log" 2>/dev/null || docker logs --tail 120 ${name} 2>&1`);
    $('#sOut', host).innerHTML = `<div class="divider"></div><div class="muted">最近 120 行日志</div><pre class="raw">${esc(r.out || r.err)}</pre>`;
  });

  const health = $('#sHealth', host);
  health.onclick = () => withBusy(health, async () => {
    const port = sectionValue('sPort') || '8000';
    const r = await run(`echo "===HEALTH==="; curl -s -m 6 http://127.0.0.1:${port}/v1/models | head -c 800; echo; echo "===PORT==="; (ss -lnt 2>/dev/null || netstat -lnt) | grep ":${port} " | head -3`);
    const ok = /"id"\s*:|"object"\s*:/.test(r.out) || r.out.includes('"data"');
    d.healthOk = ok; d.servePort = port;
    $('#sOut', host).innerHTML = `<div class="divider"></div>
      <div class="notice ${ok ? '' : 'warn'}">${ok ? '服务健康：/v1/models 返回正常。' : '未取到模型列表，服务可能仍在加载权重，稍后重试或查看日志。'}</div>
      <pre class="raw">${esc(r.out)}</pre>`;
  });

  const test = $('#sTest', host);
  test.onclick = () => withBusy(test, async () => {
    const port = sectionValue('sPort') || '8000';
    const name = sectionValue('sName') || 'fae-model';
    const body = JSON.stringify({ model: name, messages: [{ role: 'user', content: '用一句话介绍昇腾 NPU 的推理优势' }], max_tokens: 64, temperature: 0.2 });
    const r = await run(`curl -s -m 60 http://127.0.0.1:${port}/v1/chat/completions -H "Content-Type: application/json" -d '${body}' | head -c 1200`);
    d.testOk = r.out.includes('choices');
    d.testSnippet = (r.out || '').slice(0, 300);
    $('#sOut', host).innerHTML = `<div class="divider"></div>
      <div class="notice ${d.testOk ? '' : 'warn'}">${d.testOk ? '推理请求成功返回。' : '未取到正常响应，请检查 served-model-name 与端口。'}</div>
      <pre class="raw">${esc(r.out)}</pre>`;
  });
};

/* --------------------------- Step5 · 精度测试（ais_bench） --------------------------- */
BUILDERS.accTest = (host, opts = {}) => {
  const d = state.data.infer;
  const DS_ROOT = '/workspace/benchmark/ais_bench/benchmark/configs/datasets';
  const DS_DATA = '/workspace/benchmark/ais_bench/datasets';
  const DS_DOC = 'https://ais-bench-benchmark.readthedocs.io/zh-cn/latest/get_started/datasets.html#id3';
  host.innerHTML = card(opts.standalone ? '精度测试（AISBench）' : 'Step 5 · 精度测试（AISBench）', '检查容器内 ais_bench → 修改模型配置 → 选择数据集 → 运行精度评估',
    `<div class="grid c3">
      ${containerField('aContainer', d.containerName || 'fae-infer')}
      <div class="field"><label>操作</label><div class="btn-row">
        <button class="btn" id="aCheck">检查 ais_bench 环境</button>
      </div></div>
      <div class="field"><label>数据集选取（容器内 configs/datasets 目录下的文件夹名）</label>
        <div class="img-wrap">
          <input id="aDataset" type="text" value="${esc(d.accDataset || '')}" placeholder="点 ▼ 列出容器内数据集目录" autocomplete="off" />
          <button type="button" class="img-dd-btn" id="aDsBtn" title="列出容器内数据集目录">▼</button>
          <div class="img-dd" id="aDsDD" style="display:none"></div>
        </div>
        <span class="tip" id="aDsTip">读取 ${esc(DS_ROOT)} 下的文件夹；选中后弹出提示框填写下载命令</span>
        <span class="tip" style="word-break:break-all">使用参考路径：<a href="${esc(DS_DOC)}" target="_blank" rel="noopener" style="color:var(--brand);text-decoration:underline">${esc(DS_DOC)}</a></span>
        <span class="tip" style="word-break:break-all">数据落地目录：${esc(DS_DATA)}/&lt;数据集&gt;</span></div>
     </div>
     <div class="divider"></div>
     <div class="field"><label>数据集样本选择（所选数据集文件夹下的文件名，不带后缀 → 即 --datasets 的值）</label>
        <div class="img-wrap">
          <input id="aSample" type="text" value="${esc(d.accSample || '')}" placeholder="点 ▼ 列出该数据集下的样本文件" autocomplete="off" />
          <button type="button" class="img-dd-btn" id="aSampleBtn" title="列出所选数据集下的样本文件">▼</button>
          <div class="img-dd" id="aSampleDD" style="display:none"></div>
        </div>
        <span class="tip">样本值自动填入下方精度测试命令的 --datasets，保持一致</span></div>
     <div class="divider"></div>
     <div class="field"><label>模型配置 vllm_api_general_chat.py（容器内内容，可编辑，写回后生效）</label>
       <textarea id="aCfg" rows="12" spellcheck="false" placeholder="点“检查 ais_bench 环境”后自动读取"></textarea></div>
     <div class="btn-row" style="margin-top:10px">
       <button class="btn ghost" id="aFill">按启动脚本填充 path / model / host_port</button>
       <button class="btn ghost" id="aWrite">写回配置</button>
       <button class="btn" id="aRun">运行精度测试</button>
       <button class="btn ghost" id="aLog">查看日志</button>
       <button class="btn ghost" id="aParse">解析结果</button>
     </div>
     <div class="field" style="margin-top:10px"><label>精度测试命令（可编辑，运行时按此内容下发）</label>
       <textarea id="aCmd" rows="4" spellcheck="false"></textarea></div>
     <div id="aOut"></div>`);

  const cName = () => sectionValue('aContainer') || d.containerName || 'fae-infer';
  const out = $('#aOut', host);
  const b64 = (s) => btoa(unescape(encodeURIComponent(s)));
  bindContainerPicker(host, 'aContainer', { onPick: (v) => { d.containerName = v; } });

  async function findAis() {
    const c = cName();
    const det = await aisDetect(c);
    if (!det.installed) return null;
    if (det.line) d.aisLine = det.line;
    if (det.path) { d.aisPath = det.path; d.aisContainer = c; }
    // 有 pip 记录但无法定位路径时，给个占位以继续走配置读取流程
    return det.path || 'ais_bench';
  }

  $('#aCheck', host).onclick = () => withBusy($('#aCheck', host), async () => {
    let p = await findAis();
    if (!p) {
      out.innerHTML = `<div class="divider"></div><div class="notice bad">容器内未检测到 ais_bench。</div>`;
      // 手动逐条安装：每条命令单独点执行，装完点「重新检测」
      const go = await aisInstallManual(cName());
      if (!go) return;
      p = await findAis();
      if (!p) {
        out.innerHTML += `<div class="notice bad">安装步骤执行完成，但 pip3 list | grep ais_bench 仍无输出，请查看上方日志定位（常见：无 git / pip 源不通 / 构建失败）。</div>`;
        return;
      }
      out.innerHTML += `<div class="divider"></div><div class="notice">检测到 ais_bench：${esc(p)}</div>`;
    }
    d.aisContainer = cName();
    const cfg = d.aisPath ? `${d.aisPath}/benchmark/configs/models/vllm_api/vllm_api_general_chat.py` : '';
    const rr = await run(`docker exec ${cName()} cat ${JSON.stringify(cfg)} 2>&1`);
    // 读取后自动按「实际推理」启动脚本对齐 path / model / host_port
    $('#aCfg', host).value = fillServeCfg((rr.out || '').trim());
    d.accCfg = $('#aCfg', host).value;
    const sa = serveArgs();
    out.innerHTML = `<div class="divider"></div><div class="notice">检测到 ais_bench：${esc(p)}<br>配置文件已读取：${esc(cfg)}<br>已按启动脚本对齐：path=<b>${esc(sa.path || '—')}</b>（--model）· model=<b>${esc(sa.model || '—')}</b>（--served-model-name）· host_port=<b>${esc(sa.port || '—')}</b>（--port）</div>`;
  });

  $('#aFill', host).onclick = () => {
    const sa = serveArgs();
    if (!sa.path && !sa.model && !sa.port) { toast('尚未解析到启动脚本参数，请先到 Step4「实际推理」生成/启动脚本'); return; }
    $('#aCfg', host).value = fillServeCfg($('#aCfg', host).value);
    d.accCfg = $('#aCfg', host).value;
    toast(`已按启动脚本填充：path=${sa.path || '—'} · model=${sa.model || '—'} · host_port=${sa.port || '—'}`);
  };

  $('#aWrite', host).onclick = () => withBusy($('#aWrite', host), async () => {
    const p = d.aisPath;
    if (!p) { toast('请先检查 ais_bench 环境'); return; }
    const cfg = `${p}/benchmark/configs/models/vllm_api/vllm_api_general_chat.py`;
    const content = $('#aCfg', host).value;
    d.accCfg = content;
    const cmd = `docker exec ${cName()} bash -c "cp ${JSON.stringify(cfg)} ${JSON.stringify(cfg + '.fae.bak')} 2>/dev/null; echo ${b64(content)} | base64 -d > ${JSON.stringify(cfg)}"`;
    const r = await run(cmd, { confirm: true });
    out.innerHTML = `<div class="divider"></div><div class="notice ${r.code === 0 ? '' : 'bad'}">配置已写回（原文件备份为 .fae.bak）。${r.code === 0 ? '' : '失败请查看输出。'}</div><pre class="raw">${esc(r.out || r.err)}</pre>`;
  });

  // 数据集目录：读取 DS_ROOT 下的「文件夹名」
  async function listDirs() {
    const r = await run(`docker exec ${cName()} bash -c 'for e in ${DS_ROOT}/*/; do [ -d "$e" ] && basename "$e"; done' 2>/dev/null | sort | head -100`, { silent: true });
    return r.code === 0 && r.out.trim() ? r.out.split('\n').map((x) => x.trim()).filter(Boolean) : [];
  }
  // 数据集样本：读取所选数据集文件夹下的「文件名（不带后缀）」
  async function listSamples(folder) {
    const safe = (folder || '').replace(/[^A-Za-z0-9_\-.]/g, '');
    if (!safe) return [];
    const r = await run(`docker exec ${cName()} bash -c 'for e in ${DS_ROOT}/${safe}/*.py; do [ -f "$e" ] && basename "$e" .py; done' 2>/dev/null | sort | head -100`, { silent: true });
    return r.code === 0 && r.out.trim() ? r.out.split('\n').map((x) => x.trim()).filter(Boolean) : [];
  }

  // 选中数据集后：弹出提示框，手动填写下载命令 → 执行
  function datasetDownloadModal(folder, done) {
    const dsDir = `${DS_DATA}/${folder}`;
    const tpl = [
      `# 数据集：${folder}`,
      `# 使用参考路径：${DS_DOC}`,
      `# 在容器 ${cName()} 内执行；请按实际来源手动填写下载命令（ModelScope / HuggingFace / wget 等）`,
      `# 数据落地目录：${dsDir}`,
      `mkdir -p ${dsDir}`,
      `# modelscope download --dataset <仓库名> --local_dir ${dsDir}`
    ].join('\n');
    return new Promise((resolve) => {
      const m = openModal(`<h3>填写数据集下载命令</h3>
        <p class="sub">数据集 <b>${esc(folder)}</b> · 命令将在容器 <b>${esc(cName())}</b> 的 <b>/workspace/benchmark</b> 目录下执行。执行前会先检查 unzip，缺失则按系统自动安装，然后才执行下方下载命令。</p>
        <div class="field"><textarea id="ddCmd" rows="9" spellcheck="false" style="font-family:var(--mono);font-size:12px">${esc(tpl)}</textarea></div>
        <div class="modal-foot"><button class="btn ghost" id="ddCancel">取消</button><button class="btn" id="ddRun">执行下载</button></div>`, true);
      const restoreMask = () => { $('#mask').onclick = (e) => { if (e.target.id === 'mask') closeModal(); }; };
      $('#mask').onclick = (e) => { if (e.target.id === 'mask') { closeModal(); restoreMask(); resolve(false); } };
      m.querySelector('#ddCancel').onclick = () => { closeModal(); restoreMask(); resolve(false); };
      m.querySelector('#ddRun').onclick = () => withBusy(m.querySelector('#ddRun'), async () => {
        const cmd = m.querySelector('#ddCmd').value.trim();
        if (!cmd) { toast('请填写下载命令'); return; }
        d.accDlCmd = cmd;
        closeModal(); restoreMask();
        // 在 /workspace/benchmark 下执行：先检查/安装 unzip（按系统选 apt/yum/dnf），再跑下载命令
        const script = [
          'mkdir -p /workspace/benchmark && cd /workspace/benchmark',
          'echo "[FAE] 工作目录：$(pwd)"',
          'if command -v unzip >/dev/null 2>&1; then',
          '  echo "[FAE] 已检测到 unzip，跳过安装"',
          'else',
          '  echo "[FAE] 未检测到 unzip，开始安装…"',
          '  if command -v apt-get >/dev/null 2>&1; then',
          '    apt-get update && apt-get install -y unzip',
          '  elif command -v yum >/dev/null 2>&1; then',
          '    yum install -y unzip',
          '  elif command -v dnf >/dev/null 2>&1; then',
          '    dnf install -y unzip',
          '  else',
          '    echo "[FAE] 无法识别包管理器（apt/yum/dnf），请手动安装 unzip"; exit 1',
          '  fi',
          'fi',
          'echo "[FAE] 开始执行数据集下载命令…"',
          cmd
        ].join('\n');
        const r = await run(`docker exec ${cName()} bash -lc "echo ${b64(script)} | base64 -d | bash"`, { timeout: 600000 });
        out.innerHTML = `<div class="divider"></div><div class="notice ${r.code === 0 ? '' : 'bad'}">unzip 检查/安装 + 数据集下载命令已执行（${esc(folder)}，工作目录 /workspace/benchmark）。${r.code === 0 ? '' : '有报错，请查看下方输出。'}</div><pre class="raw">${esc(r.out || r.err || '（无输出）')}</pre>`;
        resolve(true);
        if (done) await done(folder);
      });
    });
  }

  const dsIn = $('#aDataset', host), dsDD = $('#aDsDD', host), dsBtn = $('#aDsBtn', host);
  const smIn = $('#aSample', host), smDD = $('#aSampleDD', host), smBtn = $('#aSampleBtn', host);

  // 数据集下拉：列出 DS_ROOT 下的文件夹名
  dsBtn.onclick = async (e) => {
    e.stopPropagation();
    if (dsDD.style.display === 'block') { dsDD.style.display = 'none'; return; }
    smDD.style.display = 'none';
    dsDD.style.display = 'block';
    dsDD.innerHTML = '<div class="img-opt empty">正在读取容器内数据集目录…</div>';
    const dirs = await listDirs();
    dsDD.innerHTML = dirs.length
      ? dirs.map((n) => `<div class="img-opt" data-name="${esc(n)}"><b>${esc(n)}</b><span>数据集目录 · 点击选择并填写下载命令</span></div>`).join('')
      : `<div class="img-opt empty">未读取到 ${esc(DS_ROOT)} 下的文件夹（请确认已检测 ais_bench、路径正确）</div>`;
  };
  dsDD.addEventListener('click', (e) => {
    const opt = e.target.closest('.img-opt[data-name]');
    if (!opt) return;
    const folder = opt.dataset.name;
    dsIn.value = folder; d.accDataset = folder;
    dsDD.style.display = 'none';
    smIn.value = ''; d.accSample = ''; genCmd();
    // 选中数据集 → 弹窗手填下载命令 → 执行后自动展开样本选择
    datasetDownloadModal(folder, () => openSampleDD());
  });
  dsIn.addEventListener('input', () => { d.accDataset = dsIn.value.trim(); });

  // 样本下拉：列出所选数据集文件夹下的文件名（不带后缀）
  async function openSampleDD() {
    dsDD.style.display = 'none';
    smDD.style.display = 'block';
    smDD.innerHTML = '<div class="img-opt empty">正在读取样本文件…</div>';
    const samples = await listSamples(dsIn.value.trim());
    smDD.innerHTML = samples.length
      ? samples.map((n) => `<div class="img-opt" data-name="${esc(n)}"><b>${esc(n)}</b><span>样本文件 · 将作为 --datasets 的值</span></div>`).join('')
      : '<div class="img-opt empty">该数据集目录下未找到 .py 样本文件</div>';
  }
  smBtn.onclick = (e) => {
    e.stopPropagation();
    if (smDD.style.display === 'block') { smDD.style.display = 'none'; return; }
    if (!dsIn.value.trim()) { toast('请先选择数据集'); return; }
    openSampleDD();
  };
  smDD.addEventListener('click', (e) => {
    const opt = e.target.closest('.img-opt[data-name]');
    if (!opt) return;
    smIn.value = opt.dataset.name; d.accSample = opt.dataset.name;
    smDD.style.display = 'none';
    genCmd();
  });
  smIn.addEventListener('input', () => { d.accSample = smIn.value.trim(); genCmd(); });
  document.addEventListener('click', (e) => {
    if (!dsDD.contains(e.target) && e.target !== dsBtn) dsDD.style.display = 'none';
    if (!smDD.contains(e.target) && e.target !== smBtn) smDD.style.display = 'none';
  });

  function genCmd() {
    // --datasets 取「数据集样本选择」的值（样本文件名，不带后缀）
    const ds = sectionValue('aSample') || d.accSample || '<数据集样本>';
    $('#aCmd', host).value = `ais_bench --models vllm_api_general_chat --datasets ${ds} --summarizer example`;
    d.accCmd = $('#aCmd', host).value;
  }
  genCmd();
  $('#aCmd', host).addEventListener('input', () => { d.accCmd = $('#aCmd', host).value; });
  $('#aCfg', host).addEventListener('input', () => { d.accCfg = $('#aCfg', host).value; });

  $('#aRun', host).onclick = () => withBusy($('#aRun', host), async () => {
    const c = cName();
    const workdir = '/workspace/benchmark';
    const inner = (sectionValue('aCmd') || '').trim();
    if (!inner.includes('ais_bench')) { toast('请填写 ais_bench 命令'); return; }
    d.accCmd = inner;
    const cmd = `docker exec ${c} bash -lc "cd ${JSON.stringify(workdir)} && nohup ${inner.replace(/"/g, '\\\\"')} > /workspace/fae_acc.log 2>&1 &"
sleep 5
docker exec ${c} bash -c "tail -n 25 /workspace/fae_acc.log" 2>/dev/null || true`;
    const r = await run(cmd, { confirm: true, timeout: 120000 });
    out.innerHTML = `<div class="divider"></div><div class="notice">精度测试已在容器内后台启动（日志：/workspace/fae_acc.log）。长评测可能数十分钟，稍后点“查看日志 / 解析结果”。</div><pre class="raw">${esc(r.out || r.err)}</pre>`;
  });

  $('#aLog', host).onclick = () => withBusy($('#aLog', host), async () => {
    const r = await run(`docker exec ${cName()} bash -c "tail -n 100 /workspace/fae_acc.log" 2>/dev/null`);
    out.innerHTML = `<div class="divider"></div><div class="muted">最近 100 行日志</div><pre class="raw">${esc(r.out || r.err)}</pre>`;
  });

  $('#aParse', host).onclick = () => withBusy($('#aParse', host), async () => {
    const r = await run(`docker exec ${cName()} bash -c "grep -aiE 'accuracy|score|average|metric' /workspace/fae_acc.log | tail -20; ls outputs/default 2>/dev/null | tail -3" 2>/dev/null`);
    out.innerHTML = `<div class="divider"></div><div class="muted">精度结果摘要</div><pre class="raw">${esc(r.out || '暂无结果数据')}</pre>`;
  });

  if (d.accCfg) $('#aCfg', host).value = d.accCfg;
};

/* 独立「精度测试」页签：与 Step5 完全同一套功能（共享 state.data.infer 配置） */
BUILDERS.accPage = (host) => BUILDERS.accTest(host, { standalone: true });

/* ------------------------- 精度测试 · 一键总结（操作文档） ------------------------- */
BUILDERS.accSummary = (host) => {
  const d = state.data.infer;
  const sa = serveArgs();
  const DS_ROOT = '/workspace/benchmark/ais_bench/benchmark/configs/datasets';
  const DS_DATA = '/workspace/benchmark/ais_bench/datasets';
  const dsDataDir = d.accDataset ? `${DS_DATA}/${d.accDataset}` : '';
  const cmd = d.accCmd || (d.accSample ? `ais_bench --models vllm_api_general_chat --datasets ${d.accSample} --summarizer example` : '');
  const rows = [
    ['目标主机', state.session ? `${state.session.user || '—'}@${state.session.host}` : '未登录'],
    ['容器', d.containerName || '—'],
    ['ais_bench', d.aisLine || d.aisPath || '未检测'],
    ['数据集 / 样本', `${d.accDataset || '—'} / ${d.accSample || '—'}`],
    ['path（--model）', sa.path || '—'],
    ['model（--served-model-name）', sa.model || '—'],
    ['host_port（--port）', sa.port || '—'],
    ['精度测试命令', cmd || '未填写']
  ];
  host.innerHTML = card('一键总结 · 精度测试操作文档', '汇总精度测试全过程（环境、数据集、配置、命令与结果），生成可交付的操作文档',
    `<div class="btn-row">
       <button class="btn" id="asGen">一键总结（生成操作文档）</button>
       <button class="btn ghost" id="asCopy">复制 Markdown</button>
       <button class="btn ghost" id="asSave">保存到服务器</button>
       <button class="btn ghost" id="asDown">下载 .md</button>
     </div>
     <div class="divider"></div>
     ${kv(rows)}
     <div id="asOut"></div>`);

  async function collectLive() {
    if (!state.session || state.session.mode !== 'ssh') return null;
    const c = String(d.containerName || d.aisContainer || 'fae-infer').replace(/[^A-Za-z0-9_.-]/g, '') || 'fae-infer';
    const script = `docker exec ${c} bash -c "echo '===AIS==='; pip3 list 2>/dev/null | grep ais_bench | head -3; echo '===METRICS==='; grep -aiE 'accuracy|score|average|metric' /workspace/fae_acc.log 2>/dev/null | tail -20; echo '===LOG==='; tail -n 40 /workspace/fae_acc.log 2>/dev/null; echo '===OUTPUTS==='; ls -1t outputs/default 2>/dev/null | head -5"`;
    const r = await run(script, { silent: true, timeout: 25000 });
    if (r.code !== 0 || !(r.out || '').trim()) return null;
    const s = sections(r.out || '');
    return { ais: s.AIS || '', metrics: s.METRICS || '', log: s.LOG || '', outputs: s.OUTPUTS || '' };
  }

  function buildMd(live) {
    const ts = new Date().toLocaleString('zh-CN');
    const user = state.session ? state.session.user : '—';
    const hostTxt = state.session ? state.session.host : '—';
    const demo = state.session && state.session.mode === 'demo' ? '（演示模式，未真实下发命令）' : '';
    const c = d.containerName || 'fae-infer';
    const f = '```';
    const aisTxt = (live && live.ais) ? live.ais.replace(/\n+/g, ' / ') : (d.aisLine || (d.aisPath ? `已安装（${d.aisPath}）` : '未检测到（请在「精度测试」页点「检查 ais_bench 环境」）'));
    const cfgPath = d.aisPath ? `${d.aisPath}/benchmark/configs/models/vllm_api/vllm_api_general_chat.py` : '<ais_bench 路径>/benchmark/configs/models/vllm_api/vllm_api_general_chat.py';
    return `# 昇腾精度测试操作文档（AISBench）

- 生成时间：${ts}
- 执行人：${user}
- 目标主机：${hostTxt}${demo}

## 一、测试环境与关键配置
| 项目 | 内容 |
| --- | --- |
| 容器 | ${c} |
| ais_bench | ${aisTxt} |
| 数据集目录 | ${DS_ROOT} |
| 数据集（文件夹） | ${d.accDataset || '未选择'} |
| 数据集样本（--datasets） | ${d.accSample || '未选择'} |
| --model（path） | ${sa.path || '未解析'} |
| --served-model-name（model） | ${sa.model || '未解析'} |
| --port（host_port） | ${sa.port || '未解析'} |
| 精度测试命令 | ${cmd || '未填写'} |

## 二、操作步骤

### 1. 检查容器内 ais_bench 环境
${f}bash
docker exec ${c} bash -lc "pip3 list 2>/dev/null | grep ais_bench"
${f}
有输出（如 ais_bench 0.x.x）说明已安装；无输出则执行下一步安装。

### 2. 容器内安装 ais_bench（仅未安装时执行）
在容器初始路径下逐条执行，pip 已指定清华源：
${f}bash
git clone https://github.com/AISBench/benchmark.git
cd benchmark/
pip3 install -e ./ --use-pep517 -i https://pypi.tuna.tsinghua.edu.cn/simple
pip3 install -r requirements/api.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
pip3 install -r requirements/extra.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
pip3 list | grep ais_bench
${f}

### 3. 选择数据集并准备数据
- 数据集文件夹：${d.accDataset || '未选择'}
- 数据落地目录：${dsDataDir || '—'}
- 数据集使用参考：${DS_DOC}
- 数据下载命令（在容器 /workspace/benchmark 下执行，执行前自动检查/安装 unzip）：
${f}bash
${d.accDlCmd || '# （尚未执行数据集下载命令）'}
${f}

### 4. 对齐模型配置
配置文件：${cfgPath}
按推理启动脚本对齐：path = ${sa.path || '...'}；model = ${sa.model || '...'}；host_port = ${sa.port || '...'}

${d.accCfg ? `配置文件内容：\n${f}python\n${d.accCfg}\n${f}` : '（尚未读取配置内容：在「精度测试」页点「检查 ais_bench 环境」会自动读取）'}

### 5. 运行精度测试
${f}bash
cd /workspace/benchmark && ${cmd || 'ais_bench --models vllm_api_general_chat --datasets <数据集样本> --summarizer example'}
${f}
说明：在容器 /workspace/benchmark 目录下执行；--summarizer example 使用 example 总结器配置；输出写入容器内 /workspace/fae_acc.log。

### 6. 查看日志与解析结果
${f}bash
docker exec ${c} bash -c "tail -n 100 /workspace/fae_acc.log"
docker exec ${c} bash -c "grep -aiE 'accuracy|score|average|metric' /workspace/fae_acc.log | tail -20"
${f}

## 三、执行结果
${live && live.metrics ? `### 指标摘要\n${f}\n${live.metrics}\n${f}\n` : '尚未采集到指标（未运行，或生成时未登录 SSH）。\n'}
${live && live.log ? `### 最近日志（末尾 40 行）\n${f}\n${live.log}\n${f}\n` : ''}
${live && live.outputs ? `### 输出目录 outputs/default\n${f}\n${live.outputs}\n${f}\n` : ''}

## 四、注意事项
1. 数据集下拉只读取 configs/datasets 下的文件夹名；样本名取该文件夹下 .py 文件名（去后缀），即 --datasets 的值。
2. 写回配置前会备份原文件为 .fae.bak；写回前请确认 path / model / host_port 与服务实际启动参数一致。
3. 精度评测耗时较长（可能数十分钟），可在「精度测试」页点「查看日志 / 解析结果」跟踪进度。
4. 若运行报连接失败，请确认推理服务已启动且 host_port 与 vLLM 监听端口一致。
`;
  }

  const setMd = (md) => {
    host._md = md;
    $('#asOut', host).innerHTML = `<div class="divider"></div><div class="muted">操作文档预览（Markdown）</div><pre class="raw" style="max-height:460px">${esc(md)}</pre>`;
  };
  $('#asGen', host).onclick = () => withBusy($('#asGen', host), async () => {
    let live = null;
    try { live = await collectLive(); } catch {}
    setMd(buildMd(live));
    toast(live ? '已生成操作文档（含容器内实时采集结果）' : '已按当前配置生成操作文档（未登录 SSH 或未采集到结果）');
  });
  $('#asCopy', host).onclick = () => { navigator.clipboard.writeText(host._md || buildMd(null)); toast('已复制 Markdown'); };
  $('#asSave', host).onclick = () => withBusy($('#asSave', host), async () => {
    const r = await api('/api/report', { name: 'acc_test_doc', content: host._md || buildMd(null) });
    toast(r.ok ? '已保存到本地 reports 目录' : '保存失败');
  });
  $('#asDown', host).onclick = () => {
    const blob = new Blob([host._md || buildMd(null)], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `acc_test_doc_${Date.now()}.md`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
};

/* --------------------------- Step6 · 性能测试（ais_bench perf） --------------------------- */
BUILDERS.perfTest = (host, opts = {}) => {
  const d = state.data.infer;
  const PERF_CFG = '/workspace/benchmark/ais_bench/benchmark/configs/models/vllm_api/vllm_api_general_stream.py';
  host.innerHTML = card(opts.standalone ? '性能测试（AISBench perf · 随机数据集）' : 'Step 6 · 性能测试（AISBench perf · 随机数据集）', '随机数据集配置 → 流式模型配置 → 压测 → 吞吐 / TTFT / TPOT 指标解析',
    `     <div class="grid c3">
      ${containerField('pContainer', d.containerName || 'fae-infer')}
      ${field('pPort', '服务端口', d.servePort || d.port || '8000', '8000')}
      ${field('pBatch', 'batch_size', d.perfBatch || '8', '8', '', 'number')}
     </div>
     <div class="grid c3" style="margin-top:10px">
      <div class="field"><label>操作</label><div class="btn-row">
        <button class="btn" id="pCheckEnv">检查 ais_bench 环境</button>
      </div><span class="tip">检测容器内 ais_bench；未安装可手动逐条安装，装完再点下方读取配置</span></div>
     </div>
     <div class="grid c3" style="margin-top:10px">
      ${field('pInput', '输入长度（token）', d.perfInput || '128', '128', '', 'number')}
      ${field('pOutput', '输出长度（token）', d.perfOutput || '512', '512', '', 'number')}
      ${field('pRequests', '请求数 RequestCount', d.perfRequests || '100', '100', '', 'number')}
     </div>
     <div class="grid c3" style="margin-top:10px">
      ${field('pWarmup', 'warmup 请求数', d.perfWarmup || '16', '16', '', 'number')}
      ${field('pDataset', '数据集名（随机=synthetic_gen）', d.perfDataset || 'synthetic_gen', 'synthetic_gen')}
      <div class="field"><label>环境检查</label>
        <div class="btn-row"><button class="btn ghost" id="pCheck">检查 ais_bench 并读取流式配置</button></div>
        <span class="tip" style="word-break:break-all">读取 / 写回固定为 ${esc(PERF_CFG)}，并按表单填充</span></div>
     </div>
     <div class="divider"></div>
     <div class="field"><label>随机数据集 synthetic_config.py（按上方 输入/输出长度、请求数 生成，可编辑）</label>
       <textarea id="pDsCfg" rows="10" spellcheck="false"></textarea></div>
     <div class="btn-row" style="margin-top:8px">
       <button class="btn ghost" id="pFillDs">按表单重新填充</button>
       <button class="btn ghost" id="pGenDs">生成并写入随机数据集配置</button>
     </div>
     <div class="field" style="margin-top:10px"><label>模型配置（容器内内容，可编辑，写回后生效）</label>
       <textarea id="pCfg" rows="12" spellcheck="false" placeholder="点“检查 ais_bench 并读取流式配置”后自动读取并按表单填充；写回前请确认 stream=True、ignore_eos=True"></textarea></div>
     <div class="btn-row" style="margin-top:8px">
       <button class="btn ghost" id="pFill">按表单填充参数</button>
       <button class="btn ghost" id="pWrite">写回配置</button>
       <button class="btn" id="pRun">运行性能测试</button>
       <button class="btn ghost" id="pLog">查看日志</button>
       <button class="btn ghost" id="pParse">解析指标</button>
     </div>
     <div class="field" style="margin-top:10px"><label>性能测试命令（可编辑，运行时按此内容下发）</label>
       <textarea id="pCmd" rows="4" spellcheck="false"></textarea></div>
     <div id="pOut"></div>`);

  const cName = () => sectionValue('pContainer') || d.containerName || 'fae-infer';
  const out = $('#pOut', host);
  const b64 = (s) => btoa(unescape(encodeURIComponent(s)));
  bindContainerPicker(host, 'pContainer', { onPick: (v) => { d.containerName = v; } });

  function genCmd() {
    $('#pCmd', host).value = `ais_bench --models vllm_api_general_stream --datasets ${sectionValue('pDataset') || 'synthetic_gen'} --mode perf`;
    d.perfCmd = $('#pCmd', host).value;
  }
  ['pBatch', 'pWarmup', 'pDataset'].forEach((id) => { $('#' + id, host).addEventListener('change', genCmd); });
  $('#pCmd', host).addEventListener('input', () => { d.perfCmd = $('#pCmd', host).value; });
  $('#pCfg', host).addEventListener('input', () => { d.perfCfg = $('#pCfg', host).value; });
  $('#pDsCfg', host).addEventListener('input', () => { d.perfDsCfg = $('#pDsCfg', host).value; });
  [['pBatch', 'perfBatch'], ['pInput', 'perfInput'], ['pOutput', 'perfOutput'], ['pRequests', 'perfRequests'], ['pWarmup', 'perfWarmup'], ['pDataset', 'perfDataset']]
    .forEach(([id, key]) => { $('#' + id, host).addEventListener('change', (e) => { d[key] = e.target.value.trim(); }); });

  // 随机数据集 synthetic_config.py 生成（随机字符串数据集：输入/输出长度均匀取固定值）
  function genSynthetic() {
    const il = Number(sectionValue('pInput')) || 128;
    const ol = Number(sectionValue('pOutput')) || 512;
    const rc = Number(sectionValue('pRequests')) || 100;
    return `synthetic_config = {
    "Type": "string",
    "RequestCount": ${rc},
    "StringConfig": {
        "Input": {
            "Method": "uniform",
            "Params": {"MinValue": ${il}, "MaxValue": ${il}}
        },
        "Output": {
            "Method": "uniform",
            "Params": {"MinValue": ${ol}, "MaxValue": ${ol}}
        }
    }
}
`;
  }
  $('#pDsCfg', host).value = genSynthetic();
  d.perfDsCfg = $('#pDsCfg', host).value;
  $('#pFillDs', host).onclick = () => { $('#pDsCfg', host).value = genSynthetic(); d.perfDsCfg = $('#pDsCfg', host).value; toast('已按表单重新生成随机数据集配置'); };

  // 按表单填充流式模型配置关键字段；path/model/host_port 一律以「实际推理」启动脚本为准
  function fillStreamCfg(text) {
    const sa = serveArgs();
    const base = ((d.serveModel || sectionValue('sModel') || '/mnt/models') || '').replace(/\/+$/, '');
    const mname = d.serveModelName || sectionValue('sMName') || '';
    const fullPath = sa.path || (mname ? `${base}/${mname}` : (base || '.'));
    const served = sa.model || d.servedName || sectionValue('sName') || 'fae-model';
    const port = Number(sa.port) || Number(sectionValue('pPort')) || 8000;
    const ol = Number(sectionValue('pOutput')) || 512;
    const bs = Number(sectionValue('pBatch')) || 8;
    let t = text || '';
    const missing = [];
    const setKv = (key, val, quote) => {
      const re = new RegExp(`(\\b${key}\\s*=\\s*)("[^"]*"|'[^']*'|[^,\\n#}]+)`);
      if (re.test(t)) {
        t = t.replace(re, (m0, eq, old) => eq + (quote || /^["']/.test(old) ? `"${val}"` : String(val)));
      } else {
        missing.push(`${key} = ${quote ? `"${val}"` : val}`);
      }
    };
    setKv('path', fullPath, true);
    setKv('model', served, true);
    setKv('request_rate', 0, false);
    setKv('retry', 2, false);
    setKv('host_ip', 'localhost', true);
    setKv('host_port', port, false);
    setKv('max_out_len', ol, false);
    setKv('batch_size', bs, false);
    if (missing.length) t += `\n\n# [FAE] 以下字段在原配置中未找到，请手动加入 dict：\n# ${missing.join(', ')}\n`;
    return t;
  }
  $('#pFill', host).onclick = () => {
    $('#pCfg', host).value = fillStreamCfg($('#pCfg', host).value);
    d.perfCfg = $('#pCfg', host).value;
    const sa = serveArgs();
    toast(`已填充：path/model/host_port 取自启动脚本（${sa.path || '—'} · ${sa.model || '—'} · ${sa.port || '—'}），其余按表单`);
  };
  genCmd();

  // 独立的环境检查：只检测/安装 ais_bench，不读取配置
  $('#pCheckEnv', host).onclick = () => withBusy($('#pCheckEnv', host), async () => {
    let det = await aisDetect(cName());
    if (!det.installed) {
      out.innerHTML = `<div class="divider"></div><div class="notice bad">容器内未检测到 ais_bench（pip3 list | grep ais_bench 无输出）。</div>`;
      const go = await aisInstallManual(cName());
      if (!go) return;
      det = await aisDetect(cName());
      if (!det.installed) {
        out.innerHTML += `<div class="notice bad">仍未检测到 ais_bench，请查看上方日志定位。</div>`;
        return;
      }
    }
    d.aisPath = det.path || 'ais_bench';
    d.aisLine = det.line || '';
    d.aisContainer = cName();
    out.innerHTML += `<div class="divider"></div><div class="notice">✅ 容器内 ais_bench 环境正常：${esc(det.line || '已安装')}${det.path ? '<br>路径：' + esc(det.path) : ''}。接下来点「检查 ais_bench 并读取流式配置」继续。</div>`;
  });

  $('#pCheck', host).onclick = () => withBusy($('#pCheck', host), async () => {
    let det = await aisDetect(cName());
    if (!det.installed) {
      out.innerHTML = `<div class="divider"></div><div class="notice bad">容器内未检测到 ais_bench（pip3 list | grep ais_bench 无输出）。</div>`;
      // 手动逐条安装：每条命令单独点执行，装完点「重新检测」
      const go = await aisInstallManual(cName());
      if (!go) return;
      det = await aisDetect(cName());
      if (!det.installed) {
        out.innerHTML += `<div class="notice bad">安装执行完成，但仍未检测到 ais_bench，请查看上方日志定位（常见：无 git / pip 源不通 / 构建失败）。</div>`;
        return;
      }
      out.innerHTML += `<div class="divider"></div><div class="notice">检测到 ais_bench：${esc(det.line)}</div>`;
    }
    const m = [null, det.path || 'ais_bench'];
    d.aisPath = m[1];
    d.aisLine = det.line || '';
    // 读取 / 写回固定为同一个流式模型配置文件
    const cfg = PERF_CFG;
    d.perfCfgFile = cfg;
    const rr = await run(`docker exec ${cName()} bash -c 'if [ -f ${JSON.stringify(cfg)} ]; then echo FOUND ${JSON.stringify(cfg)}; else echo MISSING ${JSON.stringify(cfg)}; fi' 2>&1`);
    if (!(rr.out || '').includes('FOUND')) {
      out.innerHTML = `<div class="divider"></div><div class="notice bad">未找到流式模型配置：${esc(cfg)}</div><pre class="raw">${esc(rr.out || rr.err)}</pre>`;
      return;
    }
    const rc = await run(`docker exec ${cName()} cat ${JSON.stringify(cfg)} 2>&1`);
    const content = fillStreamCfg((rc.out || '').trim());
    $('#pCfg', host).value = content;
    d.perfCfg = content;
    genCmd();
    // 数据集路径探测（供"写入随机数据集"定位目录）
    const dsr = await run(`docker exec ${cName()} bash -c 'for p in ${JSON.stringify(m[1] + '/datasets/synthetic')} ${JSON.stringify(m[1] + '/benchmark/configs/datasets/synthetic')}; do [ -d "$p" ] && echo DSDIR "$p"; done' 2>&1`);
    const dm = (dsr.out || '').match(/DSDIR\s+(\S+)/);
    d.perfDsDir = dm ? dm[1] : `${m[1]}/datasets/synthetic`;
    out.innerHTML = `<div class="divider"></div><div class="notice">配置已读取并按表单填充：${esc(cfg)}<br>已填充 path / model / request_rate / retry / host_ip / host_port / max_out_len / batch_size；请确认 stream=True、generation_kwargs.ignore_eos=True。<br>随机数据集目标目录：${esc(d.perfDsDir)}（点"生成并写入随机数据集配置"写回，数据集名自动切换为 synthetic_gen）</div>`;
  });

  // 写入随机数据集配置（synthetic_config.py）
  $('#pGenDs', host).onclick = () => withBusy($('#pGenDs', host), async () => {
    if (!d.aisPath) { toast('请先点"检查 ais_bench 并读取流式配置"'); return; }
    const dir = d.perfDsDir || `${d.aisPath}/datasets/synthetic`;
    const content = $('#pDsCfg', host).value;
    d.perfDsCfg = content;
    const cmd = `docker exec ${cName()} bash -c 'mkdir -p ${JSON.stringify(dir)} && echo ${b64(content)} | base64 -d > ${JSON.stringify(dir + '/synthetic_config.py')} && echo WROTE_OK && cat ${JSON.stringify(dir + '/synthetic_config.py')}'`;
    const r = await run(cmd, { confirm: true });
    const ok = (r.out || '').includes('WROTE_OK');
    $('#pDataset', host).value = 'synthetic_gen';
    d.perfDataset = 'synthetic_gen';
    genCmd();
    out.innerHTML = `<div class="divider"></div><div class="notice ${ok ? '' : 'bad'}">${ok ? '随机数据集配置已写入 ' + esc(dir) + '/synthetic_config.py，数据集名已切换为 synthetic_gen，命令已更新。' : '写入失败，请检查容器与目录权限。'}</div><pre class="raw">${esc(r.out || r.err)}</pre>`;
  });

  $('#pWrite', host).onclick = () => withBusy($('#pWrite', host), async () => {
    if (!d.aisPath) { toast('请先检查并读取配置'); return; }
    const cfg = PERF_CFG;
    d.perfCfgFile = cfg;
    const content = $('#pCfg', host).value;
    d.perfCfg = content;
    const cmd = `docker exec ${cName()} bash -c "cp ${JSON.stringify(cfg)} ${JSON.stringify(cfg + '.fae.bak')} 2>/dev/null; echo ${b64(content)} | base64 -d > ${JSON.stringify(cfg)} && echo WROTE_OK"`;
    const r = await run(cmd, { confirm: true });
    const ok = (r.out || '').includes('WROTE_OK');
    out.innerHTML = `<div class="divider"></div><div class="notice ${ok ? '' : 'bad'}">${ok ? '模型配置已写回 ' + esc(cfg) + '（原文件备份 .fae.bak）。' : '写回失败，请检查容器状态。'}</div><pre class="raw">${esc(r.out || r.err)}</pre>`;
  });

  $('#pRun', host).onclick = () => withBusy($('#pRun', host), async () => {
    const inner = (sectionValue('pCmd') || '').trim();
    if (!inner.includes('ais_bench')) { toast('请填写 ais_bench 命令'); return; }
    d.perfCmd = inner;
    const workdir = d.aisPath ? `${d.aisPath}/../..` : '/root';
    const cmd = `docker exec ${cName()} bash -lc "cd ${JSON.stringify(workdir)} && nohup ${inner.replace(/"/g, '\\\\"')} > /workspace/fae_perf.log 2>&1 &"
sleep 5
docker exec ${cName()} bash -c "tail -n 25 /workspace/fae_perf.log" 2>/dev/null || true`;
    const r = await run(cmd, { confirm: true, timeout: 120000 });
    out.innerHTML = `<div class="divider"></div><div class="notice">性能测试已在后台启动（日志：/workspace/fae_perf.log）。压测期间请勿动推理服务。</div><pre class="raw">${esc(r.out || r.err)}</pre>`;
  });

  $('#pLog', host).onclick = () => withBusy($('#pLog', host), async () => {
    const r = await run(`docker exec ${cName()} bash -c "tail -n 100 /workspace/fae_perf.log" 2>/dev/null`);
    out.innerHTML = `<div class="divider"></div><div class="muted">最近 100 行日志</div><pre class="raw">${esc(r.out || r.err)}</pre>`;
  });

  $('#pParse', host).onclick = () => withBusy($('#pParse', host), async () => {
    const r = await run(`docker exec ${cName()} bash -c "grep -aiE 'throughput|ttft|tpot|latency|itl|requests' /workspace/fae_perf.log | tail -30" 2>/dev/null`);
    const lines = (r.out || '').split('\n').filter(Boolean);
    out.innerHTML = `<div class="divider"></div><div class="muted">性能指标摘要（吞吐 / TTFT / TPOT / 时延）</div><pre class="raw">${esc(lines.length ? r.out : '暂无指标数据，等压测完成后再解析')}${lines.length ? '\n\n[原始日志片段]\n' : ''}</pre>`;
  });

  if (d.perfCfg) $('#pCfg', host).value = d.perfCfg;
};

/* 独立「性能测试」页签：与 Step6 完全同一套功能（共享 state.data.infer 配置） */
BUILDERS.perfPage = (host) => BUILDERS.perfTest(host, { standalone: true });

/* ------------------------- 性能测试 · 一键总结（操作文档） ------------------------- */
BUILDERS.perfSummary = (host) => {
  const d = state.data.infer;
  const sa = serveArgs();
  const cmd = d.perfCmd || `ais_bench --models vllm_api_general_stream --datasets ${d.perfDataset || 'synthetic_gen'} --mode perf`;
  const rows = [
    ['目标主机', state.session ? `${state.session.user || '—'}@${state.session.host}` : '未登录'],
    ['容器', d.containerName || '—'],
    ['ais_bench', d.aisLine || d.aisPath || '未检测'],
    ['服务端口', d.servePort || d.port || '8000'],
    ['batch_size / 输入 / 输出', `${d.perfBatch || '8'} / ${d.perfInput || '128'} / ${d.perfOutput || '512'}`],
    ['请求数 / warmup / 数据集', `${d.perfRequests || '100'} / ${d.perfWarmup || '16'} / ${d.perfDataset || 'synthetic_gen'}`],
    ['path / model / host_port', `${sa.path || '—'} / ${sa.model || '—'} / ${sa.port || '—'}`],
    ['性能测试命令', cmd]
  ];
  host.innerHTML = card('一键总结 · 性能测试操作文档', '汇总性能测试全过程（随机数据集、流式配置、压测命令与吞吐/TTFT/TPOT 指标），生成可交付的操作文档',
    `<div class="btn-row">
       <button class="btn" id="psGen">一键总结（生成操作文档）</button>
       <button class="btn ghost" id="psCopy">复制 Markdown</button>
       <button class="btn ghost" id="psSave">保存到服务器</button>
       <button class="btn ghost" id="psDown">下载 .md</button>
     </div>
     <div class="divider"></div>
     ${kv(rows)}
     <div id="psOut"></div>`);

  async function collectLive() {
    if (!state.session || state.session.mode !== 'ssh') return null;
    const c = String(d.containerName || d.aisContainer || 'fae-infer').replace(/[^A-Za-z0-9_.-]/g, '') || 'fae-infer';
    const script = `docker exec ${c} bash -c "echo '===AIS==='; pip3 list 2>/dev/null | grep ais_bench | head -3; echo '===METRICS==='; grep -aiE 'throughput|ttft|tpot|latency|itl|requests' /workspace/fae_perf.log 2>/dev/null | tail -30; echo '===LOG==='; tail -n 40 /workspace/fae_perf.log 2>/dev/null"`;
    const r = await run(script, { silent: true, timeout: 25000 });
    if (r.code !== 0 || !(r.out || '').trim()) return null;
    const s = sections(r.out || '');
    return { ais: s.AIS || '', metrics: s.METRICS || '', log: s.LOG || '' };
  }

  function buildMd(live) {
    const ts = new Date().toLocaleString('zh-CN');
    const user = state.session ? state.session.user : '—';
    const hostTxt = state.session ? state.session.host : '—';
    const demo = state.session && state.session.mode === 'demo' ? '（演示模式，未真实下发命令）' : '';
    const c = d.containerName || 'fae-infer';
    const f = '```';
    const aisTxt = (live && live.ais) ? live.ais.replace(/\n+/g, ' / ') : (d.aisLine || (d.aisPath ? `已安装（${d.aisPath}）` : '未检测到（请在「性能测试」页点「检查 ais_bench 环境」）'));
    const dsCfg = d.perfDsCfg || `synthetic_config = {\n    "Type": "string",\n    "RequestCount": ${d.perfRequests || 100},\n    "StringConfig": {\n        "Input": {"Method": "uniform", "Params": {"MinValue": ${d.perfInput || 128}, "MaxValue": ${d.perfInput || 128}}},\n        "Output": {"Method": "uniform", "Params": {"MinValue": ${d.perfOutput || 512}, "MaxValue": ${d.perfOutput || 512}}}\n    }\n}`;
    return `# 昇腾性能测试操作文档（AISBench perf · 随机数据集）

- 生成时间：${ts}
- 执行人：${user}
- 目标主机：${hostTxt}${demo}

## 一、测试环境与关键配置
| 项目 | 内容 |
| --- | --- |
| 容器 | ${c} |
| ais_bench | ${aisTxt} |
| 服务端口（host_port） | ${sa.port || d.servePort || d.port || '8000'} |
| --model（path） | ${sa.path || '未解析'} |
| --served-model-name（model） | ${sa.model || '未解析'} |
| batch_size | ${d.perfBatch || '8'} |
| 输入长度 / 输出长度（token） | ${d.perfInput || '128'} / ${d.perfOutput || '512'} |
| 请求数 RequestCount | ${d.perfRequests || '100'} |
| warmup 请求数 | ${d.perfWarmup || '16'} |
| 数据集名 | ${d.perfDataset || 'synthetic_gen'} |
| 随机数据集配置目录 | ${d.perfDsDir || (d.aisPath ? `${d.aisPath}/datasets/synthetic` : '—')} |
| 性能测试命令 | ${cmd} |

## 二、操作步骤

### 1. 检查容器内 ais_bench 环境
${f}bash
docker exec ${c} bash -lc "pip3 list 2>/dev/null | grep ais_bench"
${f}
有输出说明已安装；无输出则执行下一步安装。

### 2. 容器内安装 ais_bench（仅未安装时执行）
在容器初始路径下逐条执行，pip 已指定清华源：
${f}bash
git clone https://github.com/AISBench/benchmark.git
cd benchmark/
pip3 install -e ./ --use-pep517 -i https://pypi.tuna.tsinghua.edu.cn/simple
pip3 install -r requirements/api.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
pip3 install -r requirements/extra.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
pip3 list | grep ais_bench
${f}

### 3. 生成并写入随机数据集配置 synthetic_config.py
写入路径：${d.perfDsDir || (d.aisPath ? `${d.aisPath}/datasets/synthetic` : '<ais_bench 路径>/datasets/synthetic')}/synthetic_config.py
${f}python
${dsCfg}
${f}

### 4. 流式模型配置（vllm_api_general_stream）
配置文件（读取与写回均为该路径）：${d.perfCfgFile || '/workspace/benchmark/ais_bench/benchmark/configs/models/vllm_api/vllm_api_general_stream.py'}
关键字段：path = ${sa.path || '...'}；model = ${sa.model || '...'}；host_port = ${sa.port || d.servePort || d.port || '8000'}；request_rate = 0；retry = 2；host_ip = "localhost"；batch_size = ${d.perfBatch || '8'}；max_out_len = ${d.perfOutput || '512'}
写回前请确认 stream=True、generation_kwargs.ignore_eos=True。

${d.perfCfg ? `配置文件内容：\n${f}python\n${d.perfCfg}\n${f}` : '（尚未读取配置内容：在「性能测试」页点「检查 ais_bench 并读取流式配置」会自动读取并按表单填充）'}

### 5. 运行性能测试
${f}bash
${cmd}
${f}
说明：--mode perf 为性能压测模式；日志写入容器内 /workspace/fae_perf.log；压测期间请勿操作推理服务。

### 6. 查看日志与解析指标
${f}bash
docker exec ${c} bash -c "tail -n 100 /workspace/fae_perf.log"
docker exec ${c} bash -c "grep -aiE 'throughput|ttft|tpot|latency|itl|requests' /workspace/fae_perf.log | tail -30"
${f}

## 三、执行结果
${live && live.metrics ? `### 指标摘要（吞吐 / TTFT / TPOT / 时延）\n${f}\n${live.metrics}\n${f}\n` : '尚未采集到指标（未运行，或生成时未登录 SSH）。\n'}
${live && live.log ? `### 最近日志（末尾 40 行）\n${f}\n${live.log}\n${f}\n` : ''}

## 四、注意事项
1. 压测前确认推理服务健康、无其他任务抢占 NPU；同一时间只跑一个压测任务。
2. 随机数据集不依赖真实数据文件，通过 synthetic_config.py 指定输入/输出长度与请求数；修改参数后需重新「生成并写入随机数据集配置」。
3. 写回配置前会备份原文件为 .fae.bak；host_port 必须与实际推理服务监听端口一致。
4. 吞吐/TTFT/TPOT 随并行度（batch_size）、输入输出长度变化明显，对比时请保证参数一致。
`;
  }

  const setMd = (md) => {
    host._md = md;
    $('#psOut', host).innerHTML = `<div class="divider"></div><div class="muted">操作文档预览（Markdown）</div><pre class="raw" style="max-height:460px">${esc(md)}</pre>`;
  };
  $('#psGen', host).onclick = () => withBusy($('#psGen', host), async () => {
    let live = null;
    try { live = await collectLive(); } catch {}
    setMd(buildMd(live));
    toast(live ? '已生成操作文档（含容器内实时采集指标）' : '已按当前配置生成操作文档（未登录 SSH 或未采集到指标）');
  });
  $('#psCopy', host).onclick = () => { navigator.clipboard.writeText(host._md || buildMd(null)); toast('已复制 Markdown'); };
  $('#psSave', host).onclick = () => withBusy($('#psSave', host), async () => {
    const r = await api('/api/report', { name: 'perf_test_doc', content: host._md || buildMd(null) });
    toast(r.ok ? '已保存到本地 reports 目录' : '保存失败');
  });
  $('#psDown', host).onclick = () => {
    const blob = new Blob([host._md || buildMd(null)], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `perf_test_doc_${Date.now()}.md`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
};

BUILDERS.summary = (host) => {
  const d = state.data.infer;
  const e = d.env || {};
  const rows = [
    ['主机 / 架构', `${e.host || '—'} · ${e.arch || '—'}`],
    ['NPU 卡数', `${e.npuCount || 0} 张`],
    ['CANN / 驱动', `${e.cann || '—'} / ${e.driver || '—'}`],
    ['权重目录', d.modelPath || '未选择'],
    ['权重体积 / 分片', `${d.modelSize || '—'} · ${d.modelShards || 0} 个分片`],
    ['容器', `${d.containerName || '—'}（镜像 ${d.image || '—'}）`],
    ['推理引擎 / 端口', `${d.engine || '—'} · ${d.servePort || d.port || '—'}`],
    ['量化方式', d.quant || '无'],
    ['健康检查', d.healthOk ? '通过' : d.healthOk === false ? '未通过' : '未执行'],
    ['测试推理', d.testOk ? '通过' : d.testOk === false ? '未通过' : '未执行']
  ];
  host.innerHTML = card('Step 5 · 一键总结', '汇总本次推理部署全过程，生成可交付报告',
    `<div class="btn-row">
       <button class="btn" id="sumGen">生成总结报告</button>
       <button class="btn ghost" id="sumCopy">复制 Markdown</button>
       <button class="btn ghost" id="sumSave">保存到服务器</button>
       <button class="btn ghost" id="sumDown">下载 .md</button>
     </div>
     <div class="divider"></div>
     ${kv(rows)}
     <div id="sumOut"></div>`);

  function buildMd() {
    const ts = new Date().toLocaleString('zh-CN');
    return `# 昇腾推理部署总结报告

- 生成时间：${ts}
- 执行人：${state.session ? state.session.user : '—'}
- 目标主机：${state.session ? state.session.host : '—'}${state.session && state.session.mode === 'demo' ? '（演示模式）' : ''}

## 一、环境基线
| 项目 | 结果 |
| --- | --- |
| 主机 / 架构 | ${e.host || '—'} / ${e.arch || '—'} |
| NPU | ${e.npuCount || 0} 张 |
| CANN | ${e.cann || '—'} |
| 驱动 / 固件 | ${e.driver || '—'} / ${e.firmware || '—'} |
| torch / torch_npu | ${e.torch || '—'} / ${e.torchNpu || '—'} |
| 内存 / 磁盘 | ${e.memGB || 0} GB / 使用率 ${e.diskUse || 0}% |

## 二、模型与部署
| 项目 | 结果 |
| --- | --- |
| 权重目录 | ${d.modelPath || '未选择'} |
| 体积 / 分片 | ${d.modelSize || '—'} / ${d.modelShards || 0} |
| 容器 | ${d.containerName || '—'} |
| 镜像 | ${d.image || '—'} |
| 引擎 / 端口 | ${d.engine || '—'} / ${d.servePort || d.port || '—'} |
| 量化 | ${d.quant || '无'} |
| 健康检查 | ${d.healthOk ? '通过' : '未执行或未通过'} |
| 测试推理 | ${d.testOk ? '通过' : '未执行或未通过'} |

## 三、结论与风险
${d.modelOk ? '- 权重完整性校验通过，具备启动条件。' : '- 权重未校验或校验未通过，需补齐 config / 分片权重。'}
${d.healthOk ? '- 推理服务已就绪，可对外提供 OpenAI 兼容接口。' : '- 服务健康检查未完成，建议查看容器内 fae_serve.log 定位。'}
${(e.npuCount || 0) < 8 ? '- ⚠ 可用 NPU 少于 8 张，TP 配置需按实际卡数调整。' : ''}
${d.quant && d.quant.startsWith('fp8') ? '- ⚠ 当前芯片不支持 FP8 硬件加速，FP8 权重需转 W8A8/W4A16。' : ''}

## 四、下一步
1. 若为投标/交付场景，补充压测数据（并发 100、输入 2K/输出 2K 下的 TTFT 与吞吐）。
2. 固化启动脚本与环境变量，纳入版本管理。
3. 配置监控：npu-smi 指标接入 Prometheus / Grafana。
`;
  }

  $('#sumGen', host).onclick = () => {
    const md = buildMd();
    host._md = md;
    $('#sumOut', host).innerHTML = `<div class="divider"></div><div class="muted">报告预览</div><pre class="raw" style="max-height:420px">${esc(md)}</pre>`;
  };
  $('#sumCopy', host).onclick = () => { const md = host._md || buildMd(); navigator.clipboard.writeText(md); toast('已复制 Markdown'); };
  $('#sumSave', host).onclick = () => withBusy($('#sumSave', host), async () => {
    const md = host._md || buildMd();
    const r = await api('/api/report', { name: 'infer_summary', content: md });
    toast(r.ok ? '已保存到本地 reports 目录' : '保存失败');
  });
  $('#sumDown', host).onclick = () => {
    const md = host._md || buildMd();
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `infer_summary_${Date.now()}.md`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
};

/* ================================== 训练 ================================== */
const TRAIN_ENV_SCRIPT = `echo "===HOST==="; hostname; uname -m
echo "===NPUCOUNT==="; (npu-smi info 2>&1 | grep -cE '^\\|[[:space:]]*[0-9]+[[:space:]]+910' || true)
echo "===NPULIST==="; npu-smi info -l 2>&1 | grep -E "Device Count|Total Count|NPU Name|Product Name" | head -8
echo "===DRIVER==="; cat /usr/local/Ascend/driver/version.info 2>/dev/null | head -4
echo "===CANN==="; (cat /usr/local/Ascend/ascend-toolkit/latest/version.cfg 2>/dev/null; cat /usr/local/Ascend/nnae/latest/version.cfg 2>/dev/null; ls /usr/local/Ascend 2>/dev/null) | head -8
echo "===PY==="; python3 -V; python3 -c "import torch,torch_npu;print('torch',torch.__version__);print('torch_npu',torch_npu.__version__);import apex;print('apex ok')" 2>&1 | head -5
echo "===REPO==="; for d in /home/MindSpeed-LLM /root/MindSpeed-LLM ./MindSpeed-LLM; do [ -d "$d" ] && echo "FOUND $d"; done
echo "===RES==="; free -g | head -2; df -h / /data 2>/dev/null | head -4
echo "===GPU==="; npu-smi info 2>&1 | grep -E "910|OK" | head -12`;

BUILDERS.tenv = (host) => {
  const d = state.data.train;
  host.innerHTML = card('Step 1 · 训练环境检查', '驱动固件、CANN、torch_npu、apex、MindSpeed-LLM 源码与资源水位',
    `<div class="grid c2">
      ${field('tRepo', 'MindSpeed-LLM 源码目录', d.repo || '/home/MindSpeed-LLM', '/home/MindSpeed-LLM')}
      <div class="field"><label>操作</label><div class="btn-row"><button class="btn" id="tEnv">开始检查</button></div></div>
     </div>
     <div id="tEnvOut"></div>`);
  const btn = $('#tEnv', host);
  btn.onclick = () => withBusy(btn, async () => {
    const repo = sectionValue('tRepo');
    const script = TRAIN_ENV_SCRIPT + `
echo "===REPOCHECK==="; ls -d ${JSON.stringify(repo)} 2>/dev/null && ls ${JSON.stringify(repo)}/examples/mcore 2>/dev/null | head -8`;
    const r = await run(script);
    const s = sections(r.out);
    const npu = Number((s.NPUCOUNT || '').trim().split('\n').find((v) => /^\d+$/.test(v.trim())) || 0)
      || Number((s.NPULIST || '').match(/(?:Device|Total) Count\s*:\s*(\d+)/)?.[1] || 0)
      || (s.NPU || s.GPU || '').split('\n').filter((l) => /^\|\s*\d+\s+910/.test(l)).length
      || (s.GPU || '').split('\n').filter((l) => /\b910[A-Z][-\w]*/.test(l)).length || 0;
    const cann = (s.CANN || '').match(/Version\s*=\s*([\w.]+)/)?.[1] || (/ascend-toolkit|nnae|driver/i.test(s.CANN || '') ? '已安装（版本未读取）' : '');
    const driver = (s.DRIVER || '').match(/Version\s*=\s*([\d.]+)/)?.[1] || '';
    const torch = (s.PY || '').match(/torch\s+([\d.]+)/)?.[1] || '';
    const npuPlugin = (s.PY || '').match(/torch_npu\s+([\d.]+)/)?.[1] || '';
    const apex = /apex ok/.test(s.PY || '');
    const found = /FOUND/.test(s.REPO || '') || /examples/.test(s.REPOCHECK || '');
    const checks = [
      { state: npu >= 8 ? 'ok' : npu > 0 ? 'warn' : 'bad', title: `NPU：${npu} 张`, note: npu >= 8 ? '整机训练可用' : '多机训练需各节点均可见全部卡' },
      { state: cann ? 'ok' : 'bad', title: `CANN：${cann || '未检测到'}`, note: '训练需 toolkit + kernels + nnal 三件套' },
      { state: driver ? 'ok' : 'warn', title: `驱动：${driver || '未读到'}`, note: '' },
      { state: torch && npuPlugin ? 'ok' : 'bad', title: `torch ${torch || '—'} / torch_npu ${npuPlugin || '—'}`, note: '版本需与 CANN 配套' },
      { state: apex ? 'ok' : 'warn', title: 'apex for Ascend', note: apex ? '已安装' : '未导入，部分融合算子不可用' },
      { state: found ? 'ok' : 'bad', title: `MindSpeed-LLM：${repo}`, note: found ? '源码存在' : '未找到源码目录，请先 clone 并安装依赖' }
    ];
    d.repo = repo; d.env = { npu, cann, driver, torch, npuPlugin, apex, found };
    $('#tEnvOut', host).innerHTML = `<div class="divider"></div>${checklist(checks)}${raw(r.out)}`;
    toast('训练环境检查完成');
  });
};

BUILDERS.tckpt = (host) => {
  const d = state.data.train;
  host.innerHTML = card('Step 2 · 权重转换（HF → Megatron-Mcore）', 'MindSpeed-LLM 要求 Megatron 格式权重，转换脚本需与并行切分保持一致',
    `<div class="grid c3">
      ${field('kRepo', 'MindSpeed-LLM 目录', d.repo || '/home/MindSpeed-LLM', '/home/MindSpeed-LLM')}
      ${field('kHf', 'HF 权重目录', d.hf || '/data/models/Qwen2.5-7B', '/data/models/Qwen2.5-7B')}
      ${field('kScript', '转换脚本（相对路径）', d.convertScript || 'examples/mcore/qwen25/ckpt_convert_qwen25_hf2mcore.sh', '按模型选择')}
      ${field('kOut', '输出目录（mg 权重）', d.mgDir || './model_weights/Qwen2.5-mcore', './model_weights/xxx-mcore')}
      ${field('kTP', 'TP', '8', '8', '', 'number')}
      ${field('kPP', 'PP', '1', '1', '', 'number')}
     </div>
     <div class="btn-row" style="margin-top:14px">
       <button class="btn" id="kRun">执行权重转换</button>
       <button class="btn ghost" id="kCheck">校验转换结果</button>
     </div>
     <div id="kOut"></div>`);
  function convScript() {
    const repo = sectionValue('kRepo');
    const hf = sectionValue('kHf');
    const sc = sectionValue('kScript');
    const out = sectionValue('kOut');
    const tp = sectionValue('kTP'); const pp = sectionValue('kPP');
    return `set -e
source /usr/local/Ascend/ascend-toolkit/set_env.sh 2>/dev/null
cd ${JSON.stringify(repo)}
export CUDA_DEVICE_MAX_CONNECTIONS=1
echo "转换配置：HF=${hf} TP=${tp} PP=${pp} OUT=${out}"
# MindSpeed-LLM 转换脚本通过环境变量或脚本内变量控制切分，如不一致请直接编辑脚本
bash ${sc} 2>&1 | tail -n 40
echo "===RESULT==="
ls -1 ${JSON.stringify(out)} 2>/dev/null | head -20
du -sh ${JSON.stringify(out)} 2>/dev/null`;
  }
  const runBtn = $('#kRun', host);
  runBtn.onclick = () => withBusy(runBtn, async () => {
    const r = await run(convScript(), { timeout: 1800000 });
    d.hf = sectionValue('kHf'); d.mgDir = sectionValue('kOut'); d.convertScript = sectionValue('kScript');
    $('#kOut', host).innerHTML = `<div class="divider"></div>
      <div class="notice ${r.code === 0 ? '' : 'bad'}">${r.code === 0 ? '转换命令执行完成，请核对输出目录中的迭代次数目录（如 iter_0000001）。' : '转换失败，检查脚本内的 TP/PP 与模型名是否匹配。'}</div>
      <pre class="raw">${esc((r.out || r.err).slice(-4000))}</pre>`;
  });
  const chk = $('#kCheck', host);
  chk.onclick = () => withBusy(chk, async () => {
    const out = sectionValue('kOut');
    const r = await run(`echo "===LIST==="; ls -1 ${JSON.stringify(out)} 2>/dev/null | head -30; echo "===SIZE==="; du -sh ${JSON.stringify(out)} 2>/dev/null; echo "===ITER==="; ls -d ${JSON.stringify(out)}/iter_* 2>/dev/null | tail -3`);
    const ok = /iter_/.test(r.out);
    d.mgOk = ok;
    $('#kOut', host).innerHTML = `<div class="divider"></div>
      <div class="notice ${ok ? '' : 'warn'}">${ok ? '已生成 Megatron 格式权重目录。' : '未发现 iter_* 目录，转换可能未完成。'}</div>
      <pre class="raw">${esc(r.out)}</pre>`;
  });
};

BUILDERS.tdata = (host) => {
  const d = state.data.train;
  host.innerHTML = card('Step 3 · 数据预处理', '按数据集风格选择 Handler，生成训练所需的 input_ids / attention_mask 索引',
    `<div class="grid c3">
      ${field('dRepo', 'MindSpeed-LLM 目录', d.repo || '/home/MindSpeed-LLM', '/home/MindSpeed-LLM')}
      ${field('dData', '数据集路径', d.dataset || '/data/dataset/alpaca', '目录或 parquet/jsonl 文件')}
      ${field('dTok', 'Tokenizer 目录', d.hf || '/data/models/Qwen2.5-7B', '一般与 HF 权重同目录')}
      ${field('dScript', '预处理脚本', d.dataScript || 'examples/mcore/qwen25/data_convert_qwen25_instruction.sh', '指令微调 / 预训练脚本不同')}
      ${field('dPrefix', '输出前缀', d.prefix || './finetune_dataset/alpaca', './finetune_dataset/xxx')}
      ${field('dWorkers', 'workers', '8', '8', '', 'number')}
     </div>
     <div class="btn-row" style="margin-top:14px">
       <button class="btn" id="dRun">执行数据预处理</button>
       <button class="btn ghost" id="dCheck">校验输出</button>
     </div>
     <div id="dOut"></div>`);
  const runBtn = $('#dRun', host);
  runBtn.onclick = () => withBusy(runBtn, async () => {
    const repo = sectionValue('dRepo'); const data = sectionValue('dData'); const tok = sectionValue('dTok');
    const sc = sectionValue('dScript'); const prefix = sectionValue('dPrefix'); const w = sectionValue('dWorkers');
    const script = `set -e
cd ${JSON.stringify(repo)}
export DATA_PATH=${JSON.stringify(data)}
export TOKENIZER_PATH=${JSON.stringify(tok)}
export OUTPUT_PREFIX=${JSON.stringify(prefix)}
bash ${sc} --workers ${w} 2>&1 | tail -n 40
echo "===OUT==="; ls -lh $(dirname ${JSON.stringify(prefix)}) 2>/dev/null | head -12`;
    const r = await run(script, { timeout: 1800000 });
    d.dataset = data; d.prefix = prefix; d.dataScript = sc;
    $('#dOut', host).innerHTML = `<div class="divider"></div>
      <div class="notice ${r.code === 0 ? '' : 'bad'}">${r.code === 0 ? '预处理命令完成，确认输出目录出现 *_text_document 等索引文件。' : '预处理失败，核对数据集格式与 Handler 是否匹配。'}</div>
      <pre class="raw">${esc((r.out || r.err).slice(-4000))}</pre>`;
  });
  const chk = $('#dCheck', host);
  chk.onclick = () => withBusy(chk, async () => {
    const prefix = sectionValue('dPrefix');
    const r = await run(`D=$(dirname ${JSON.stringify(prefix)}); echo "===FILES==="; ls -lh "$D" 2>/dev/null | head -15; echo "===BIN==="; ls -1 "$D"/*.bin 2>/dev/null | wc -l; ls -1 "$D"/*.idx 2>/dev/null | wc -l`);
    const ok = /\.bin/.test(r.out) || /\.idx/.test(r.out);
    d.dataOk = ok;
    $('#dOut', host).innerHTML = `<div class="divider"></div><div class="notice ${ok ? '' : 'warn'}">${ok ? '已生成数据索引文件。' : '未发现 .bin/.idx，可能输出路径不同。'}</div><pre class="raw">${esc(r.out)}</pre>`;
  });
};

BUILDERS.trun = (host) => {
  const d = state.data.train;
  host.innerHTML = card('Step 4 · 启动分布式训练', '按节点与并行策略生成启动命令，后台运行并落盘日志',
    `<div class="grid c3">
      ${field('rRepo', 'MindSpeed-LLM 目录', d.repo || '/home/MindSpeed-LLM', '/home/MindSpeed-LLM')}
      ${field('rScript', '训练脚本', d.trainScript || 'examples/mcore/qwen25/tune_qwen25_7b_full_ptd.sh', '与模型/方案对应')}
      ${field('rNodes', '节点数', '1', '1', '', 'number')}
      ${field('rRank', '当前节点 RANK', '0', '0', '多机时各节点不同', 'number')}
      ${field('rMaster', 'MASTER_ADDR', '127.0.0.1', '主节点 IP')}
      ${field('rMasterPort', 'MASTER_PORT', '6000', '6000', '', 'number')}
      ${field('rTP', 'TP', '8', '8', '', 'number')}
      ${field('rPP', 'PP', '1', '1', '', 'number')}
      ${field('rMBS', 'micro-batch-size', '1', '1', '', 'number')}
      ${field('rGAS', '梯度累积', '8', '8', '', 'number')}
      ${field('rSteps', 'max-steps', '1000', '1000', '', 'number')}
      ${field('rCkpt', 'CKPT 保存目录', d.ckptDir || './ckpt', './ckpt')}
      ${field('rLog', '日志路径', d.logPath || '/tmp/fae_train.log', '/tmp/fae_train.log')}
     </div>
     <div class="btn-row" style="margin-top:14px">
       <button class="btn" id="rGen">生成启动命令</button>
       <button class="btn" id="rStart">后台启动训练</button>
       ${sshHosts().length > 1 ? `<button class="btn ghost" id="rMulti" title="向全部在线节点下发，自动分配 NODE_RANK（主主机为 RANK 0）">多机下发（自动 RANK）</button>` : ''}
       <button class="btn ghost" id="rTail">查看训练日志</button>
     </div>
     <div id="rOut"></div>`);

  function launch() {
    const repo = sectionValue('rRepo'); const sc = sectionValue('rScript');
    const nodes = sectionValue('rNodes'); const rank = sectionValue('rRank');
    const master = sectionValue('rMaster'); const mport = sectionValue('rMasterPort');
    const tp = sectionValue('rTP'); const pp = sectionValue('rPP');
    const mbs = sectionValue('rMBS'); const gas = sectionValue('rGAS');
    const steps = sectionValue('rSteps'); const ckpt = sectionValue('rCkpt'); const log = sectionValue('rLog');
    return `source /usr/local/Ascend/ascend-toolkit/set_env.sh 2>/dev/null
cd ${repo}
export MASTER_ADDR=${master}
export MASTER_PORT=${mport}
export NNODES=${nodes}
export NODE_RANK=${rank}
export TP=${tp}
export PP=${pp}
export MBS=${mbs}
export GRAD_ACC=${gas}
export TRAIN_ITERS=${steps}
export CKPT_SAVE_DIR=${ckpt}
export ASCEND_RT_VISIBLE_DEVICES=$(seq -s, 0 7)
export HCCL_CONNECT_TIMEOUT=1200
export PYTORCH_NPU_ALLOC_CONF=expandable_segments:True
torchrun --nnodes=$NNODES --node_rank=$NODE_RANK --master_addr=$MASTER_ADDR --master_port=$MASTER_PORT \\
  --nproc_per_node=8 ${sc} \\
  --tensor-model-parallel-size $TP --pipeline-model-parallel-size $PP \\
  --micro-batch-size $MBS --gradient-accumulation-steps $GRAD_ACC \\
  --train-iters $TRAIN_ITERS --save $CKPT_SAVE_DIR`;
  }

  $('#rGen', host).onclick = () => {
    $('#rOut', host).innerHTML = `<div class="divider"></div><div class="muted">启动命令</div><pre class="raw">${esc(launch())}</pre>`;
  };

  const start = $('#rStart', host);
  start.onclick = () => withBusy(start, async () => {
    const log = sectionValue('rLog') || '/tmp/fae_train.log';
    const script = `cat > /tmp/fae_train_launch.sh <<'FAEEOF'
${launch()}
FAEEOF
chmod +x /tmp/fae_train_launch.sh
nohup bash /tmp/fae_train_launch.sh > ${log} 2>&1 &
echo "训练已后台启动，日志：${log}"
sleep 15
tail -n 25 ${log}`;
    const r = await run(script, { confirm: true, timeout: 300000 });
    d.trainScript = sectionValue('rScript'); d.ckptDir = sectionValue('rCkpt'); d.logPath = log;
    $('#rOut', host).innerHTML = `<div class="divider"></div><div class="notice">训练已提交后台运行，请在下一步“训练监控”观察 loss 与吞吐。</div><pre class="raw">${esc(r.out)}</pre>`;
  });

  /* 多机下发：逐台写入启动脚本并后台拉起，NODE_RANK 按主机顺序自动分配（主主机 RANK 0） */
  const multiBtn = $('#rMulti', host);
  if (multiBtn) multiBtn.onclick = () => withBusy(multiBtn, async () => {
    const hosts = sshHosts();
    const primary = state.session;
    if (hosts.length < 2) { toast('请先在「主机管理」接入第二台节点'); return; }
    const master = primary.realHost || primary.host;
    // 预填主节点地址（用户手填的非回环值优先）
    if (!sectionValue('rMaster') || sectionValue('rMaster') === '127.0.0.1') $('#rMaster', host).value = master;
    const log = sectionValue('rLog') || '/tmp/fae_train.log';
    d.trainScript = sectionValue('rScript'); d.ckptDir = sectionValue('rCkpt'); d.logPath = log;
    const outLines = [];
    for (let i = 0; i < hosts.length; i++) {
      const sess = hosts[i];
      $('#rRank', host).value = String(i);
      const body = launch();
      const script = `cat > /tmp/fae_train_launch.sh <<'FAEEOF'
${body}
FAEEOF
chmod +x /tmp/fae_train_launch.sh
nohup bash /tmp/fae_train_launch.sh > ${log} 2>&1 &
echo "节点 RANK=${i} 训练已后台启动，日志：${log}"`;
      Console.write(`\n════ 节点 ${sess.host} → RANK ${i} ════\n`, 'k');
      const r = await runOn(script, sess, { confirm: true, timeout: 120000, silent: true });
      Console.write(r.out || r.err || '(无输出)'); Console.end(r.code);
      outLines.push(`节点 ${sess.host}（RANK ${i}）：${r.code === 0 ? '✅ 已下发' : '❌ 失败 exit ' + r.code}\n` + (r.out || r.err || '').slice(-400));
    }
    $('#rOut', host).innerHTML = `<div class="divider"></div>
      <div class="notice">多机下发完成：MASTER=${esc(sectionValue('rMaster'))}:${esc(sectionValue('rMasterPort'))} · NNODES=${hosts.length}。各节点 torchrun 会互相等待组网（HCCL_CONNECT_TIMEOUT 内完成握手）。</div>
      <pre class="raw">${esc(outLines.join('\n\n'))}</pre>`;
    $('#rRank', host).value = '0';
    toast(`多机训练已向 ${hosts.length} 台节点下发`);
  });

  const tail = $('#rTail', host);
  tail.onclick = () => withBusy(tail, async () => {
    const log = sectionValue('rLog') || '/tmp/fae_train.log';
    const r = await run(`tail -n 120 ${log} 2>/dev/null || echo "日志不存在：${log}"`);
    $('#rOut', host).innerHTML = `<div class="divider"></div><pre class="raw">${esc(r.out)}</pre>`;
  });
};

BUILDERS.tmon = (host) => {
  const d = state.data.train;
  host.innerHTML = card('Step 5 · 训练监控', '解析 iteration / loss / lr，观察收敛与卡利用率',
    `<div class="grid c2">
      ${field('mLog', '日志路径', d.logPath || '/tmp/fae_train.log', '/tmp/fae_train.log')}
      <div class="field"><label>操作</label><div class="btn-row">
        <button class="btn" id="mRefresh">刷新指标</button>
        <button class="btn ghost" id="mNpu">查看 NPU 利用率</button>
      </div></div>
     </div>
     <div id="mOut"></div>`);
  const refresh = $('#mRefresh', host);
  refresh.onclick = () => withBusy(refresh, async () => {
    const log = sectionValue('mLog');
    const r = await run(`tail -n 300 ${log} 2>/dev/null | grep -E "iteration|loss|learning rate|tokens/s|elapsed" | tail -40`);
    const lines = r.out.split('\n').filter(Boolean);
    const rows = [];
    for (const l of lines) {
      const iter = (l.match(/iteration\s+(\d+)/i) || [])[1];
      const loss = (l.match(/lm loss:\s*([\d.eE+-]+)/) || l.match(/loss:\s*([\d.]+)/) || [])[1];
      const lr = (l.match(/learning rate:\s*([\d.eE+-]+)/) || [])[1];
      const tps = (l.match(/([\d.]+)\s*tokens\/s/i) || [])[1];
      if (iter || loss) rows.push({ iter: iter || '—', loss: loss || '—', lr: lr || '—', tps: tps || '—' });
    }
    d.lastMetrics = rows.slice(-12);
    $('#mOut', host).innerHTML = rows.length ? `
      <div class="divider"></div>
      <table class="table"><thead><tr><th>iteration</th><th>lm loss</th><th>learning rate</th><th>tokens/s</th></tr></thead>
      <tbody>${rows.slice(-12).map((x) => `<tr><td>${esc(x.iter)}</td><td>${esc(x.loss)}</td><td>${esc(x.lr)}</td><td>${esc(x.tps)}</td></tr>`).join('')}</tbody></table>
      ${raw(lines.join('\n'))}`
      : `<div class="divider"></div><div class="empty">未从日志中解析到训练迭代信息，确认日志路径与格式。</div>`;
  });
  const npu = $('#mNpu', host);
  npu.onclick = () => withBusy(npu, async () => {
    const r = await run(`npu-smi info 2>&1 | head -30`);
    $('#mOut', host).innerHTML = `<div class="divider"></div><pre class="raw">${esc(r.out)}</pre>`;
  });
};

BUILDERS.tsum = (host) => {
  const d = state.data.train;
  host.innerHTML = card('Step 6 · 验证与总结', '用保存的 ckpt 做一次生成验证，并输出训练过程报告',
    `<div class="grid c2">
      ${field('vGen', '推理验证脚本', 'examples/mcore/qwen25/generate_qwen25_7b_ptd.sh', '与模型对应')}
      ${field('vCkpt', '验证权重目录', d.ckptDir || './ckpt', './ckpt')}
     </div>
     <div class="btn-row" style="margin-top:14px">
       <button class="btn ghost" id="vRun">执行验证</button>
       <button class="btn" id="tSum">生成训练报告</button>
       <button class="btn ghost" id="tSave">保存到服务器</button>
     </div>
     <div id="vOut"></div>`);
  const v = $('#vRun', host);
  v.onclick = () => withBusy(v, async () => {
    const sc = sectionValue('vGen'); const ck = sectionValue('vCkpt');
    const r = await run(`cd ${JSON.stringify(d.repo || '/home/MindSpeed-LLM')} && CHECKPOINT=${JSON.stringify(ck)} bash ${sc} 2>&1 | tail -n 30`);
    d.verifyOk = r.code === 0;
    $('#vOut', host).innerHTML = `<div class="divider"></div><div class="notice ${r.code === 0 ? '' : 'warn'}">${r.code === 0 ? '验证脚本执行完成，确认输出文本合理。' : '验证失败，检查 ckpt 路径与 tokenizer 配置。'}</div><pre class="raw">${esc((r.out || r.err).slice(-3000))}</pre>`;
  });
  function md() {
    return `# 昇腾大模型训练过程报告

- 生成时间：${new Date().toLocaleString('zh-CN')}
- 主机：${state.session ? state.session.host : '—'}${state.session && state.session.mode === 'demo' ? '（演示模式）' : ''}

## 一、环境
- NPU：${(d.env && d.env.npu) || 0} 张
- CANN：${(d.env && d.env.cann) || '—'}
- torch / torch_npu：${(d.env && d.env.torch) || '—'} / ${(d.env && d.env.npuPlugin) || '—'}
- MindSpeed-LLM：${d.repo || '—'}

## 二、流程执行
| 步骤 | 状态 |
| --- | --- |
| 环境检查 | ${d.env ? '完成' : '未执行'} |
| 权重转换（HF→Mcore） | ${d.mgOk ? '已完成并校验' : '未完成'} |
| 数据预处理 | ${d.dataOk ? '已生成索引' : '未完成'} |
| 启动训练 | ${d.logPath ? `已提交，日志 ${d.logPath}` : '未启动'} |
| 推理验证 | ${d.verifyOk ? '通过' : '未执行或未通过'} |

## 三、关键指标（最近迭代）
${(d.lastMetrics || []).length ? `| iteration | loss | lr | tokens/s |\n| --- | --- | --- | --- |\n${d.lastMetrics.map((x) => `| ${x.iter} | ${x.loss} | ${x.lr} | ${x.tps} |`).join('\n')}` : '（未采集，请在训练监控页刷新）'}

## 四、结论与建议
- 全参微调建议学习率 1e-5 ~ 2e-5，小数据集下调至 5e-6，配 cosine + warmup。
- 7B 推荐 TP4×PP2，13B 推荐 TP8×PP2；并行参数必须与权重转换时保持一致。
- 显存受限时优先 micro-batch=1 + 梯度累积，再考虑开启重计算。
- 长稳训练建议开启 save-interval 定期保存，并使用 MindSpeed 断点续训恢复。
`;
  }
  $('#tSum', host).onclick = () => {
    const text = md(); host._md = text;
    $('#vOut', host).innerHTML = `<div class="divider"></div><div class="muted">报告预览</div><pre class="raw" style="max-height:420px">${esc(text)}</pre>`;
  };
  $('#tSave', host).onclick = () => withBusy($('#tSave', host), async () => {
    const r = await api('/api/report', { name: 'train_summary', content: host._md || md() });
    toast(r.ok ? '已保存到 reports 目录' : '保存失败');
  });
};

/* ================================== 调优 ================================== */
BUILDERS.ubase = (host) => {
  const d = state.data.tune;
  host.innerHTML = card('Step 1 · 基线采集', '用 msprof 采集算子级数据，或用压测脚本采集吞吐基线',
    `<div class="grid c3">
      ${field('pApp', '采集目标命令', d.app || 'bash /workspace/start_fae.sh', '被采集的启动脚本 / 推理请求')}
      ${field('pOut', '输出目录', d.profDir || './fae_prof', './fae_prof')}
      ${field('pDur', '采集时长（秒，可选）', '', '留空则采完整个进程')}
     </div>
     <div class="btn-row" style="margin-top:14px">
       <button class="btn" id="pRun">执行 msprof 采集</button>
       <button class="btn ghost" id="pAlt">仅生成采集命令</button>
     </div>
     <div id="pOut"></div>`);
  const gen = () => {
    const app = sectionValue('pApp'); const out = sectionValue('pOut'); const dur = sectionValue('pDur');
    return `mkdir -p ${out}
msprof --application="${app}" --output=${out} \\
  --ai-core=on --runtime-api=on --task-time=on --hccl=on \\
  ${dur ? `--duration=${dur} ` : ''}--sys-hardware-mem=on 2>&1 | tail -n 20
echo "===DATA==="; find ${out} -maxdepth 2 -name "*.csv" | head -10`;
  };
  $('#pAlt', host).onclick = () => {
    $('#pOut', host).innerHTML = `<div class="divider"></div><div class="muted">采集命令（可复制到业务容器执行）</div><pre class="raw">${esc(gen())}</pre>`;
  };
  const runBtn = $('#pRun', host);
  runBtn.onclick = () => withBusy(runBtn, async () => {
    const r = await run(gen(), { timeout: 1800000 });
    d.profDir = sectionValue('pOut'); d.app = sectionValue('pApp');
    $('#pOut', host).innerHTML = `<div class="divider"></div>
      <div class="notice ${r.code === 0 ? '' : 'warn'}">${r.code === 0 ? '采集完成，进入下一步解析关键指标。' : '采集异常，检查 msprof 权限、驱动支持与目录可写。'}</div>
      <pre class="raw">${esc((r.out || r.err).slice(-3000))}</pre>`;
  });
};

BUILDERS.uparse = (host) => {
  const d = state.data.tune;
  host.innerHTML = card('Step 2 · 数据解析', '从采集结果与压测脚本提取：AI Core 利用率、HBM 带宽、HCCL 占比、吞吐与时延',
    `<div class="grid c3">
      ${field('mAicore', 'AI Core 利用率 %', d.metrics?.aicoreUtil ?? '', '如 42', 'msprof 汇总或 npu-smi 采样', 'number')}
      ${field('mHbm', 'HBM 带宽利用率 %', d.metrics?.hbmUtil ?? '', '如 83', '', 'number')}
      ${field('mHccl', 'HCCL 通信占比 %', d.metrics?.hcclRatio ?? '', '如 26', '', 'number')}
      ${field('mHost', 'Host 下发占比 %', d.metrics?.hostRatio ?? '', '如 12', '', 'number')}
      ${field('mTps', '吞吐 tokens/s', d.metrics?.tps ?? '', '如 1180', '', 'number')}
      ${field('mTtft', 'TTFT ms', d.metrics?.ttft ?? '', '如 620', '', 'number')}
     </div>
     <div class="btn-row" style="margin-top:14px">
       <button class="btn ghost" id="uFetch">从服务器提取辅助信息</button>
       <button class="btn" id="uSave">保存指标</button>
     </div>
     <div id="uOut"></div>`);
  const fetchBtn = $('#uFetch', host);
  fetchBtn.onclick = () => withBusy(fetchBtn, async () => {
    const dir = d.profDir || './fae_prof';
    const r = await run(`echo "===FILES==="; find ${dir} -maxdepth 3 -name "*.csv" 2>/dev/null | head -12
echo "===HEAD==="; f=$(find ${dir} -maxdepth 3 -name "op_summary*.csv" 2>/dev/null | head -1); [ -n "$f" ] && head -3 "$f" | cut -c1-300
echo "===NPU==="; npu-smi info 2>&1 | grep -E "AICore|910" | head -12
echo "===SAMPLE==="; npu-smi info -t usages -i 0 2>/dev/null | head -8`);
    $('#uOut', host).innerHTML = `<div class="divider"></div><div class="notice">已提取采集目录与实时利用率，可据此填写上方指标；msprof 导出的 CSV 也可直接下载分析。</div><pre class="raw">${esc(r.out)}</pre>`;
  });
  $('#uSave', host).onclick = () => {
    d.metrics = {
      aicoreUtil: sectionValue('mAicore'), hbmUtil: sectionValue('mHbm'), hcclRatio: sectionValue('mHccl'),
      hostRatio: sectionValue('mHost'), tps: sectionValue('mTps'), ttft: sectionValue('mTtft')
    };
    toast('指标已保存，进入瓶颈诊断');
    state.step.tune = Math.min(state.step.tune + 1, 4);
    renderAll();
  };
  if (d.metrics) {
    $('#uOut', host).innerHTML = `<div class="divider"></div><div class="notice">已保存指标：AI Core ${d.metrics.aicoreUtil || '—'}% · HBM ${d.metrics.hbmUtil || '—'}% · HCCL ${d.metrics.hcclRatio || '—'}% · 吞吐 ${d.metrics.tps || '—'} tok/s</div>`;
  }
};

BUILDERS.udiag = (host) => {
  const d = state.data.tune;
  host.innerHTML = card('Step 3 · 瓶颈诊断', '基于指标组合判断算力 / 访存 / 通信 / Host 侧的瓶颈类型',
    `<div class="btn-row"><button class="btn" id="uDiag">运行诊断</button><span class="muted">基于已保存指标生成建议</span></div>
     <div id="uDiagOut"></div>`);
  const btn = $('#uDiag', host);
  btn.onclick = () => withBusy(btn, async () => {
    const r = await api('/api/tune', { metrics: d.metrics || {} });
    d.advice = r.advice || [];
    $('#uDiagOut', host).innerHTML = `<div class="divider"></div>` + d.advice.map((a) => `
      <div class="advice">
        <div class="row-between"><h4>${esc(a.title)} <span class="tag ${a.level}">${a.level === 'high' ? '高优先级' : a.level === 'medium' ? '中优先级' : '参考'}</span></h4></div>
        <div class="finding">${esc(a.finding)}</div>
        <ul>${a.actions.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
      </div>`).join('');
    toast('诊断完成');
  });
  if (d.advice) {
    $('#uDiagOut', host).innerHTML = `<div class="divider"></div>` + d.advice.map((a) => `
      <div class="advice"><div class="row-between"><h4>${esc(a.title)} <span class="tag ${a.level}">${a.level === 'high' ? '高优先级' : a.level === 'medium' ? '中优先级' : '参考'}</span></h4></div>
      <div class="finding">${esc(a.finding)}</div><ul>${a.actions.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>`).join('');
  }
};

BUILDERS.uapply = (host) => {
  const d = state.data.tune;
  const list = d.advice || [];
  host.innerHTML = card('Step 5 · 调优执行', '把建议固化为可复用环境变量文件，随启动脚本 source 生效',
    list.length ? list.map((a, i) => `
      <div class="advice">
        <div class="row-between"><h4>${esc(a.title)}</h4>
          <button class="btn sm ghost" data-apply="${i}">下发到服务器</button></div>
        <pre class="raw" style="margin-top:8px">${esc(a.script)}</pre>
      </div>`).join('') : `<div class="notice warn">尚未生成调优建议，请先在“瓶颈诊断”执行诊断。</div>`,
    `<button class="btn sm ghost" id="uAll">全部下发</button>`);

  async function applyOne(a) {
    const script = `cat > /tmp/fae_tune_env.sh <<'FAEEOF'
# 由 Ascend FAE 平台生成 · ${a.title}
${a.script}
FAEEOF
echo "已写入 /tmp/fae_tune_env.sh："
echo "----"
cat /tmp/fae_tune_env.sh`;
    const r = await run(script, { confirm: true });
    d.applied = (d.applied || []).concat([{ title: a.title, at: new Date().toLocaleTimeString('zh-CN'), code: r.code }]);
    toast(r.code === 0 ? '已下发调优配置' : '下发失败');
  }
  $$('[data-apply]', host).forEach((b) => (b.onclick = () => withBusy(b, () => applyOne(list[Number(b.dataset.apply)]))));
  const all = $('#uAll', host);
  if (all) all.onclick = () => withBusy(all, async () => { for (const a of list) await applyOne(a); });
};

BUILDERS.uauto = (host) => {
  const d = state.data.tune;
  const b64 = (s) => btoa(unescape(encodeURIComponent(s)));
  function genCfg() {
    const np = Number(sectionValue('oNp')) || 10;
    const it = Number(sectionValue('oIters')) || 20;
    const tp = Number(sectionValue('oTp')) || 0.05;
    const bmin = Number(sectionValue('oBmin')) || 10;
    const bmax = Number(sectionValue('oBmax')) || 400;
    return `# msserviceprofiler 服务化自动寻优配置（寻优参数 / 服务化参数 / benchmark 参数）
# 注：不同版本字段结构可能有差异，建议以工具仓内原始 config.toml 为骨架微调

# ---- 寻优参数 ----
n_particles = ${np}          # 粒子寻优每轮生成的服务化参数组数
iters = ${it}                # 粒子寻优轮数
decode_constraint = ${tp}    # time_per_output_token 时延约束（秒），按业务 SLO 填写

# ---- 服务化参数（寻优搜索空间，可增删条目） ----
[[service_params]]
name = "max_batch_size"
config_position = "BackendConfig.ScheduleConfig.maxBatchSize"
min = ${bmin}
max = ${bmax}
dtype = "int"

# ---- benchmark 参数 ----
[benchmark]
dataset = "synthetic_gen"    # 按 -b 所选测评工具填写数据集 / 并发 / 请求速率等
`;
  }
  host.innerHTML = card('Step 4 · 自动寻优（msserviceprofiler optimizer）', 'PSO 粒子群自动搜索服务化参数：环境检查 → config.toml 生成 → 一键寻优 → 结果筛选',
    `<div class="grid c3">
      ${select('oEngine', '推理框架（-e）', ['mindie', 'vllm'], d.optEngine || 'mindie')}
      ${select('oBench', '测评工具（-b）', ['ais_bench', 'vllm_benchmark'], d.optBench || 'ais_bench')}
      ${select('oDeploy', '部署策略（-d）', ['single', 'multiple'], d.optDeploy || 'single')}
     </div>
     <div class="grid c3" style="margin-top:10px">
      ${select('oPd', 'PD 模式（--pd）', ['competition', 'disaggregation'], d.optPd || 'competition')}
      ${select('oMode', '寻优模式', ['real（轻量化·真机实测）', 'speed（仿真·XGBoost）'], d.optMode || 'real（轻量化·真机实测）')}
      ${select('oLb', '断点恢复（-lb）', ['关闭', '开启'], d.optLb || '关闭', '开启后中断可从断点继续，长时寻优建议开启')}
     </div>
     <div class="grid c3" style="margin-top:10px">
      ${field('oNp', 'n_particles（每轮参数组数）', d.optNp || '10', '10', '', 'number')}
      ${field('oIters', 'iters（寻优轮数）', d.optIters || '20', '20', '', 'number')}
      ${field('oTp', 'decode 时延约束 TPOT（秒）', d.optTp || '0.05', '0.05', '业务 SLO，约束下寻最大吞吐', 'number')}
     </div>
     <div class="grid c2" style="margin-top:10px">
      ${field('oBmin', 'max_batch_size 搜索下限', d.optBmin || '10', '10', '', 'number')}
      ${field('oBmax', 'max_batch_size 搜索上限', d.optBmax || '400', '400', '受 KVCache/显存理论边界约束', 'number')}
     </div>
     <div class="grid c2" style="margin-top:10px">
      ${field('oWork', '工具工作目录', d.optWork || '/root/msserviceprofiler/ms_serviceparam_optimizer', '/root/msserviceprofiler/ms_serviceparam_optimizer')}
      ${field('oCfgPath', 'config.toml 路径', d.optCfgPath || '/root/msserviceprofiler/ms_serviceparam_optimizer/msserviceparamoptimizer/config.toml', '.../msserviceparamoptimizer/config.toml')}
     </div>
     <div class="btn-row" style="margin-top:12px">
       <button class="btn ghost" id="oCheck">检查安装环境</button>
       <button class="btn ghost" id="oGen">生成 config.toml</button>
       <button class="btn ghost" id="oWrite">写回 config.toml</button>
     </div>
     <div class="field" style="margin-top:10px"><label>config.toml 内容（可编辑，写回后生效）</label>
       <textarea id="oCfg" rows="12" spellcheck="false">${esc(genCfg())}</textarea></div>
     <div class="divider"></div>
     <div class="field"><label>寻优命令（可编辑；仿真模式启动时自动前置 MODEL_EVAL_STATE_ALL=True）</label>
       <textarea id="oCmd" rows="3" spellcheck="false"></textarea></div>
     <div class="btn-row" style="margin-top:8px">
       <button class="btn" id="oStart">启动自动寻优</button>
       <button class="btn ghost" id="oLog">查看寻优日志</button>
       <button class="btn ghost" id="oResult">解析寻优结果</button>
       <button class="btn ghost" id="oVis">可视化指引</button>
     </div>
     <div id="oOut"></div>`);

  const out = $('#oOut', host);
  const wd = () => (sectionValue('oWork').trim() || '/root/msserviceprofiler/ms_serviceparam_optimizer');
  const OPT_FIELDS = [['oEngine', 'optEngine'], ['oBench', 'optBench'], ['oDeploy', 'optDeploy'], ['oPd', 'optPd'], ['oMode', 'optMode'], ['oLb', 'optLb'], ['oNp', 'optNp'], ['oIters', 'optIters'], ['oTp', 'optTp'], ['oBmin', 'optBmin'], ['oBmax', 'optBmax'], ['oWork', 'optWork'], ['oCfgPath', 'optCfgPath']];
  OPT_FIELDS.forEach(([id, key]) => { $('#' + id, host).addEventListener('change', (e) => { d[key] = e.target.value.trim(); }); });

  function genCmd() {
    const parts = ['msserviceprofiler optimizer', `-e ${sectionValue('oEngine')}`, `-b ${sectionValue('oBench')}`, `-d ${sectionValue('oDeploy')}`, `--pd ${sectionValue('oPd')}`];
    if (sectionValue('oLb') === '开启') parts.push('-lb');
    $('#oCmd', host).value = parts.join(' ');
  }
  ['oEngine', 'oBench', 'oDeploy', 'oPd', 'oLb'].forEach((id) => $('#' + id, host).addEventListener('change', genCmd));
  genCmd();

  $('#oCheck', host).onclick = () => withBusy($('#oCheck', host), async () => {
    const r = await run(`which msserviceprofiler >/dev/null 2>&1 && (which msserviceprofiler; msserviceprofiler --help 2>&1 | head -5) || echo NOT_INSTALLED`);
    if ((r.out || '').includes('NOT_INSTALLED')) {
      out.innerHTML = `<div class="divider"></div><div class="notice bad">未检测到 msserviceprofiler，请在服务器上安装（可直接复制执行）：</div>
        <pre class="raw">git clone https://gitcode.com/Ascend/msserviceprofiler.git
cd msserviceprofiler/ms_serviceparam_optimizer
pip install -e .[real]     # 轻量化模式（真机实测，精度可靠）
pip install -e .[speed]    # 仿真模式（XGBoost 预测，NPU 占用低）</pre>`;
    } else {
      out.innerHTML = `<div class="divider"></div><div class="notice">✅ 已检测到 msserviceprofiler：</div><pre class="raw">${esc(r.out)}</pre>`;
    }
  });

  $('#oGen', host).onclick = () => { $('#oCfg', host).value = genCfg(); toast('已按表单生成 config.toml，可编辑后写回'); };

  $('#oWrite', host).onclick = () => withBusy($('#oWrite', host), async () => {
    const cfgPath = sectionValue('oCfgPath').trim();
    if (!cfgPath) { toast('请填写 config.toml 路径'); return; }
    const content = $('#oCfg', host).value;
    const cmd = `mkdir -p "$(dirname ${JSON.stringify(cfgPath)})" && cp ${JSON.stringify(cfgPath)} ${JSON.stringify(cfgPath + '.fae.bak')} 2>/dev/null; echo ${b64(content)} | base64 -d > ${JSON.stringify(cfgPath)} && echo WROTE_OK`;
    const r = await run(cmd, { confirm: true });
    const ok = (r.out || '').includes('WROTE_OK');
    out.innerHTML = `<div class="divider"></div><div class="notice ${ok ? '' : 'bad'}">${ok ? 'config.toml 已写回 ' + esc(cfgPath) + '（原文件备份 .fae.bak）。' : '写回失败，请检查路径与权限。'}</div><pre class="raw">${esc(r.out || r.err)}</pre>`;
  });

  $('#oStart', host).onclick = () => withBusy($('#oStart', host), async () => {
    const inner = (sectionValue('oCmd') || '').trim();
    if (!inner.includes('msserviceprofiler')) { toast('请填写 msserviceprofiler 命令'); return; }
    const sim = sectionValue('oMode').startsWith('speed');
    const pre = sim ? 'export MODEL_EVAL_STATE_ALL=True\n' : '';
    const cmd = `${pre}cd ${JSON.stringify(wd())} && nohup ${inner.replace(/"/g, '\\\\"')} > /workspace/fae_optimize.log 2>&1 &
sleep 5
tail -n 25 /workspace/fae_optimize.log`;
    const r = await run(cmd, { confirm: true, timeout: 120000 });
    out.innerHTML = `<div class="divider"></div><div class="notice">自动寻优已在后台启动（日志 /workspace/fae_optimize.log）。轻量化模式一般需 4~8 小时（由模型大小和数据集决定），建议开启 -lb 支持中断恢复。${sim ? '<br><b>仿真模式</b>：需先完成 XGBoost 训练 —— 先做一次服务化 profiling 采集，再执行 <code>msserviceprofiler train -i=/path/to/profiling -o=/path/to/model</code>；仿真误差约 5%，建议筛选 2~3 组推荐参数真机复测。' : ''}</div><pre class="raw">${esc(r.out || r.err)}</pre>`;
  });

  $('#oLog', host).onclick = () => withBusy($('#oLog', host), async () => {
    const r = await run(`tail -n 100 /workspace/fae_optimize.log 2>/dev/null || echo "暂无日志（寻优未启动或日志路径不同）"`);
    out.innerHTML = `<div class="divider"></div><div class="muted">寻优日志最近 100 行</div><pre class="raw">${esc(r.out || r.err)}</pre>`;
  });

  $('#oResult', host).onclick = () => withBusy($('#oResult', host), async () => {
    const py = `import csv, sys
rows = list(csv.DictReader(open(sys.argv[1], encoding='utf-8')))
if not rows:
    print('csv 为空'); sys.exit()
cols = list(rows[0].keys())
print('字段:', ', '.join(cols))
tp = [c for c in cols if 'throughput' in c.lower()]
if tp:
    c = tp[0]
    print()
    print('按 ' + c + ' 排序 Top5：')
    for r in sorted(rows, key=lambda x: float(x.get(c) or 0), reverse=True)[:5]:
        print({k: r[k] for k in cols})
else:
    print()
    print('未找到 throughput 列，输出前 5 行：')
    for r in rows[:5]:
        print(r)`;
    const cmd = `cd ${JSON.stringify(wd())} && CSV=$(ls -t result/store/data_storage_*.csv 2>/dev/null | head -1); echo "结果文件: $CSV"; [ -n "$CSV" ] && echo ${b64(py)} | base64 -d | python3 - "$CSV"`;
    const r = await run(cmd);
    out.innerHTML = `<div class="divider"></div><div class="muted">寻优结果（data_storage_*.csv，每行一组参数实测，按吞吐排序 Top5）</div><pre class="raw">${esc(r.out || r.err || '未找到结果文件——寻优可能尚未完成')}</pre>`;
  });

  $('#oVis', host).onclick = () => {
    out.innerHTML = `<div class="divider"></div><div class="notice">寻优结果支持 TensorBoard 平行坐标可视化（红线指向高吞吐，绿色为选中参数组合）：</div>
      <pre class="raw">python tensorboard_hparam_visualize.py --saved_csv_result result/store/data_storage_*.csv --target average_decode_throughput
tensorboard --logdir mindie_hpo_results --bind_all</pre>
      <div class="muted" style="margin-top:6px">解读：最右轴为优化目标 average_decode_throughput，左侧各轴为寻优参数；连线颜色越红表示该参数组合吞吐越高。筛选吞吐最佳且满足 TPOT 约束的参数组后，到「调优执行」落地。</div>`;
  };
};

BUILDERS.uverify = (host) => {
  const d = state.data.tune;
  host.innerHTML = card('Step 6 · 复测对比', '记录调优前后的关键指标，量化收益并输出报告',
    `<div class="grid c3">
      ${field('bTps', '调优前 吞吐', d.before?.tps ?? '', 'tokens/s', '', 'number')}
      ${field('bTtft', '调优前 TTFT', d.before?.ttft ?? '', 'ms', '', 'number')}
      ${field('bAicore', '调优前 AI Core', d.before?.aicore ?? '', '%', '', 'number')}
      ${field('aTps', '调优后 吞吐', d.after?.tps ?? '', 'tokens/s', '', 'number')}
      ${field('aTtft', '调优后 TTFT', d.after?.ttft ?? '', 'ms', '', 'number')}
      ${field('aAicore', '调优后 AI Core', d.after?.aicore ?? '', '%', '', 'number')}
     </div>
     <div class="btn-row" style="margin-top:14px">
       <button class="btn" id="uvCalc">计算收益</button>
       <button class="btn ghost" id="uvSave">保存调优报告</button>
     </div>
     <div id="uvOut"></div>`);
  const calc = $('#uvCalc', host);
  calc.onclick = () => {
    const before = { tps: Number(sectionValue('bTps') || 0), ttft: Number(sectionValue('bTtft') || 0), aicore: Number(sectionValue('bAicore') || 0) };
    const after = { tps: Number(sectionValue('aTps') || 0), ttft: Number(sectionValue('aTtft') || 0), aicore: Number(sectionValue('aAicore') || 0) };
    const pct = (a, b) => (b ? ((a - b) / b) * 100 : 0);
    d.before = before; d.after = after;
    d.gain = { tps: pct(after.tps, before.tps), ttft: pct(after.ttft, before.ttft), aicore: pct(after.aicore, before.aicore) };
    $('#uvOut', host).innerHTML = `<div class="divider"></div>
      <table class="table"><thead><tr><th>指标</th><th>调优前</th><th>调优后</th><th>变化</th></tr></thead><tbody>
      <tr><td>吞吐 tokens/s</td><td>${before.tps}</td><td>${after.tps}</td><td>${d.gain.tps >= 0 ? '+' : ''}${d.gain.tps.toFixed(1)}%</td></tr>
      <tr><td>TTFT ms</td><td>${before.ttft}</td><td>${after.ttft}</td><td>${d.gain.ttft.toFixed(1)}%</td></tr>
      <tr><td>AI Core %</td><td>${before.aicore}</td><td>${after.aicore}</td><td>${d.gain.aicore >= 0 ? '+' : ''}${d.gain.aicore.toFixed(1)}%</td></tr>
      </tbody></table>
      <div class="notice" style="margin-top:12px">结论：${d.gain.tps > 5 ? '吞吐提升明显，建议固化该配置' : d.gain.tps > 0 ? '有小幅收益，可继续单变量迭代' : '未见收益，回退配置并重新定位瓶颈'}</div>`;
  };
  $('#uvSave', host).onclick = () => withBusy($('#uvSave', host), async () => {
    const md = `# 昇腾推理性能调优报告

- 时间：${new Date().toLocaleString('zh-CN')}
- 主机：${state.session ? state.session.host : '—'}

## 一、诊断结论
${(d.advice || []).map((a) => `- **${a.title}**：${a.finding}\n  - 措施：${a.actions.join('；')}`).join('\n') || '（未执行诊断）'}

## 二、收益对比
| 指标 | 调优前 | 调优后 | 变化 |
| --- | --- | --- | --- |
| 吞吐 tokens/s | ${d.before?.tps ?? '—'} | ${d.after?.tps ?? '—'} | ${d.gain ? d.gain.tps.toFixed(1) + '%' : '—'} |
| TTFT ms | ${d.before?.ttft ?? '—'} | ${d.after?.ttft ?? '—'} | ${d.gain ? d.gain.ttft.toFixed(1) + '%' : '—'} |
| AI Core % | ${d.before?.aicore ?? '—'} | ${d.after?.aicore ?? '—'} | ${d.gain ? d.gain.aicore.toFixed(1) + '%' : '—'} |

## 三、已下发配置
${(d.applied || []).map((x) => `- ${x.at} ${x.title}（exit ${x.code}）`).join('\n') || '（无）'}
`;
    const r = await api('/api/report', { name: 'tune_report', content: md });
    toast(r.ok ? '报告已保存到 reports 目录' : '保存失败');
  });
};

/* ================================== 排查 ================================== */
BUILDERS.terr = (host) => {
  const d = state.data.trouble;
  host.innerHTML = card('Step 1 · 采集报错', '粘贴报错，或直接从容器 / 日志文件抓取',
    `<div class="grid c3">
      ${field('eContainer', '容器名（抓取 docker logs）', d.container || 'fae-infer', 'fae-infer')}
      ${field('eFile', '日志文件（tail 抓取）', d.logFile || '/workspace/fae_serve.log', '/workspace/fae_serve.log')}
      <div class="field"><label>操作</label><div class="btn-row">
        <button class="btn ghost sm" id="eFromDocker">抓容器日志</button>
        <button class="btn ghost sm" id="eFromFile">抓文件日志</button>
      </div></div>
     </div>
     <div class="divider"></div>
     <div class="field"><label>报错内容</label>
       <textarea id="eText" rows="9" placeholder="粘贴完整报错，包含 Traceback / ERROR 行，行数越多定位越准">${esc(d.text || '')}</textarea></div>
     <div class="btn-row" style="margin-top:12px">
       <button class="btn" id="eDiagnose">开始诊断</button>
       <span class="muted">支持昇腾常见报错：HCCL 超时、OOM、设备不可见、算子不支持、版本不配套等</span>
     </div>`);

  async function grab(script, assign) {
    const r = await run(script);
    if (r.out.trim()) { $('#eText').value = r.out.slice(-8000); assign(r.out); toast('已抓取日志'); }
    else toast('未抓到日志内容');
  }
  const bd = $('#eFromDocker', host);
  bd.onclick = () => withBusy(bd, () => grab(`docker logs --tail 200 ${sectionValue('eContainer') || 'fae-infer'} 2>&1 | tail -200`, (t) => { d.container = sectionValue('eContainer'); d.text = t; }));
  const bf = $('#eFromFile', host);
  bf.onclick = () => withBusy(bf, () => grab(`tail -n 200 ${sectionValue('eFile') || '/workspace/fae_serve.log'} 2>&1`, (t) => { d.logFile = sectionValue('eFile'); d.text = t; }));
  const dg = $('#eDiagnose', host);
  dg.onclick = () => withBusy(dg, async () => {
    const text = $('#eText').value.trim();
    if (!text) { toast('请先粘贴或抓取报错'); return; }
    d.text = text;
    const r = await api('/api/diagnose', { text });
    d.matches = r.matches || [];
    if (!d.matches.length) { toast('未匹配到已知规则，可进入报告页手工记录'); }
    state.step.trouble = 1;
    renderAll();
  });
};

BUILDERS.tdiag = (host) => {
  const d = state.data.trouble;
  const list = d.matches || [];
  host.innerHTML = card('Step 2 · 智能诊断', `共匹配 ${list.length} 条规则，按严重程度排序`,
    (list.length ? list.map((m, i) => `
      <div class="rule">
        <div class="rule-head">
          <span class="tag ${m.severity}">${m.severity === 'high' ? '高' : m.severity === 'medium' ? '中' : '低'}</span>
          <b>${esc(m.title)}</b>
          <span class="muted" style="margin-left:auto">第 ${m.line} 行</span>
        </div>
        <div class="rule-body">
          <p>${esc(m.reason)}</p>
          <div class="muted">命中日志</div>
          <div class="evidence">${esc(m.evidence)}</div>
          <p style="margin-top:10px"><span class="muted">建议核查项：</span>${m.checks.map((c) => `<span class="tag">${esc(c)}</span>`).join(' ')}</p>
        </div>
      </div>`).join('') : `<div class="empty">未匹配到规则。可在“采集报错”中补充更完整的日志，或直接进入报告页记录人工分析。</div>`)
    + '<div id="kbZone"></div>',
    `<button class="btn sm" id="dNext">下一步：修复</button>`);
  const next = $('#dNext', host);
  if (next) next.onclick = () => { state.step.trouble = 2; renderAll(); };

  // 知识库联动：检索本地 FAQ → 命中给方案与一键修复；未命中提供外接智能体全网搜索
  const kbZone = $('#kbZone', host);
  const qtext = (d.text || '').trim();
  if (kbZone && qtext) {
    kbZone.innerHTML = '<div class="divider"></div><div class="muted">📚 正在检索本地知识库…</div>';
    api('/api/kb/search', { query: qtext.slice(0, 3000) }).then((r) => {
      const hits = (r.entries || []).filter((e) => e.score >= 2);
      if (hits.length) {
        kbZone.innerHTML = `<div class="divider"></div><div class="muted">📚 知识库命中 ${hits.length} 条 FAQ（按 FAQ 方案可一键修复）</div>`
          + hits.map((e) => kbEntryHtml(e)).join('');
        bindKbRun(kbZone);
      } else {
        kbZone.innerHTML = `<div class="divider"></div><div class="notice">📚 本地知识库未命中相似问题。<button class="btn sm" id="kbWebBtn">外接智能体全网搜索</button></div><div id="kbWebOut"></div>`;
        const btn = $('#kbWebBtn', kbZone);
        btn.onclick = () => withBusy(btn, async () => {
          const out2 = $('#kbWebOut', kbZone);
          out2.innerHTML = '<div class="muted">智能体检索中（全网搜索 + 智能体分析，最长约 60 秒）…</div>';
          const wr = await api('/api/kb/web', { query: qtext.slice(0, 3000) });
          out2.innerHTML = wr.error ? `<div class="notice bad">智能体调用失败：${esc(wr.error)}</div>` : kbWebHtml(wr);
          bindKbSave(out2, qtext.slice(0, 120));
        });
      }
    }).catch(() => { kbZone.innerHTML = ''; });
  }
};

BUILDERS.tfix = (host) => {
  const d = state.data.trouble;
  const list = d.matches || [];
  if (!list.length) {
    host.innerHTML = card('Step 3 · 一键修复', '', `<div class="notice warn">没有可执行的修复项，请先完成诊断。</div>`);
    return;
  }
  host.innerHTML = list.map((m, ri) => card(`修复方案 · ${m.title}`, '每条操作均可先预览再执行；高风险操作会二次确认',
    m.fixes.map((f, fi) => `
      <div class="fix">
        <div class="fix-head">
          <span class="fix-name">${esc(f.name)}</span>
          <span class="tag ${f.risk === 'high' ? 'high' : f.risk === 'medium' ? 'medium' : 'low'}">${f.risk === 'high' ? '高风险' : f.risk === 'medium' ? '中风险' : '只读/低风险'}</span>
          <div style="margin-left:auto" class="btn-row">
            <button class="btn sm ghost" data-run="${ri}-${fi}">执行</button>
            <button class="btn sm ghost" data-script="${ri}-${fi}">查看脚本</button>
          </div>
        </div>
        <div class="fix-detail">${esc(f.detail)}</div>
        <pre class="raw" id="fixout-${ri}-${fi}" style="display:none"></pre>
      </div>`).join(''))).join('');

  $$('[data-script]', host).forEach((b) => (b.onclick = () => {
    const [ri, fi] = b.dataset.script.split('-').map(Number);
    const f = list[ri].fixes[fi];
    const m = openModal(`<h3>${esc(f.name)}</h3><p class="sub">${esc(f.detail)}</p><pre class="raw">${esc(f.script)}</pre>
      <div class="modal-foot"><button class="btn ghost" id="fxClose">关闭</button><button class="btn" id="fxRun">确认执行</button></div>`);
    m.querySelector('#fxClose').onclick = closeModal;
    m.querySelector('#fxRun').onclick = () => { closeModal(); execFix(list, ri, fi); };
  }));

  async function execFix(l, ri, fi) {
    const f = l[ri].fixes[fi];
    if (f.risk === 'high') {
      const m = openModal(`<h3>高风险操作确认</h3>
        <p class="sub">该操作会修改服务器状态，请确认已了解影响后再执行。</p>
        <pre class="raw">${esc(f.script)}</pre>
        <div class="modal-foot"><button class="btn ghost" id="hc">取消</button><button class="btn danger" id="hy">我已确认，执行</button></div>`);
      m.querySelector('#hc').onclick = closeModal;
      const go = await new Promise((res) => { m.querySelector('#hy').onclick = () => { closeModal(); res(true); }; m.querySelector('#hc').onclick = () => { closeModal(); res(false); }; });
      if (!go) return;
    }
    const out = $(`#fixout-${ri}-${fi}`, host);
    if (out) { out.style.display = 'block'; out.textContent = '执行中…'; }
    const r = await run(f.script, { confirm: true });
    if (out) out.textContent = (r.out || '') + (r.err ? '\n[stderr]\n' + r.err : '');
    d.executed = (d.executed || []).concat([{ rule: l[ri].title, fix: f.name, code: r.code, at: new Date().toLocaleString('zh-CN') }]);
    toast(r.code === 0 ? '执行完成' : '执行返回非 0，请检查输出');
  }
  $$('[data-run]', host).forEach((b) => {
    b.onclick = () => withBusy(b, async () => {
      const [ri, fi] = b.dataset.run.split('-').map(Number);
      await execFix(list, ri, fi);
    });
  });
};

BUILDERS.treport = (host) => {
  const d = state.data.trouble;
  host.innerHTML = card('Step 4 · 排查报告', '汇总诊断结论、执行记录与后续建议',
    `<div class="btn-row">
       <button class="btn" id="rpGen">生成报告</button>
       <button class="btn ghost" id="rpCopy">复制</button>
       <button class="btn ghost" id="rpSave">保存到服务器</button>
     </div>
     <div id="rpOut"></div>`);
  const build = () => `# 昇腾算力故障排查报告

- 时间：${new Date().toLocaleString('zh-CN')}
- 主机：${state.session ? state.session.host : '—'}${state.session && state.session.mode === 'demo' ? '（演示模式）' : ''}

## 一、报错摘要
\`\`\`
${(d.text || '').split('\n').slice(-12).join('\n')}
\`\`\`

## 二、诊断结论
${(d.matches || []).map((m, i) => `${i + 1}. **${m.title}**（${m.severity === 'high' ? '高' : m.severity === 'medium' ? '中' : '低'}风险）
   - 成因：${m.reason}
   - 命中：\`${m.evidence}\`
   - 核查项：${m.checks.join('、')}
   - 方案：${m.fixes.map((f) => f.name).join('；')}`).join('\n') || '未匹配到已知规则，需人工分析。'}

## 三、执行记录
${(d.executed || []).map((x) => `- ${x.at} · ${x.rule} → ${x.fix}（exit ${x.code}）`).join('\n') || '- 尚未执行修复动作'}

## 四、后续建议
1. 修复后重新触发原业务命令，确认报错消失。
2. 保留 /root/ascend/log/plog 最近日志与 dmesg，便于原厂进一步定位。
3. 若为版本配套问题，按官方配套表统一驱动 / 固件 / CANN / torch_npu。
4. 重复出现的问题建议纳入知识库，形成巡检项。
`;
  $('#rpGen', host).onclick = () => {
    const md = build(); host._md = md;
    $('#rpOut', host).innerHTML = `<div class="divider"></div><pre class="raw" style="max-height:440px">${esc(md)}</pre>`;
  };
  $('#rpCopy', host).onclick = () => { navigator.clipboard.writeText(host._md || build()); toast('已复制'); };
  $('#rpSave', host).onclick = () => withBusy($('#rpSave', host), async () => {
    const r = await api('/api/report', { name: 'trouble_report', content: host._md || build() });
    toast(r.ok ? `已保存：${r.file}` : '保存失败');
  });
};

/* ------------------------------ 登录遮罩与启动 ------------------------------ */
let booted = false;
function showAuthGate(msg) {
  const g = $('#authGate');
  if (!g) return;
  g.classList.remove('hidden');
  $('#authErr').textContent = msg || '';
  const pass = $('#authPass');
  if (pass) { pass.value = ''; setTimeout(() => pass.focus(), 60); }
}
function hideAuthGate() { const g = $('#authGate'); if (g) g.classList.add('hidden'); }

async function tryLogin() {
  const user = $('#authUser').value.trim();
  const password = $('#authPass').value;
  if (!user || !password) { $('#authErr').textContent = '请填写用户名和密码'; return; }
  const btn = $('#authLogin');
  btn.disabled = true; $('#authErr').textContent = '';
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user, password })
    });
    const r = await res.json();
    if (r.ok && r.token) {
      localStorage.setItem(AUTH_KEY, r.token);
      hideAuthGate();
      if (!booted) { booted = true; boot(); }
    } else { $('#authErr').textContent = r.error || '登录失败'; }
  } catch (e) { $('#authErr').textContent = '请求失败：' + e.message; }
  btn.disabled = false;
}

async function startApp() {
  $('#authLogin').onclick = tryLogin;
  ['#authUser', '#authPass'].forEach((id) => {
    $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') tryLogin(); });
  });
  $('#btnLogout').onclick = async () => {
    try { await fetch('/api/auth/logout', { method: 'POST', headers: authHeaders() }); } catch {}
    localStorage.removeItem(AUTH_KEY);
    showAuthGate('已退出登录');
  };
  try {
    const res = await fetch('/api/auth/check', { headers: authHeaders() });
    const r = await res.json();
    if (r.ok) { hideAuthGate(); if (!booted) { booted = true; boot(); } return; }
  } catch {}
  showAuthGate();
}

/* ---------------------------------- 启动 ---------------------------------- */
function boot() {
  Console.init();
  $('#btnConnect').onclick = connectModal;
  $('#btnDisconnect').onclick = disconnect;
  $('#btnHosts').onclick = hostsModal;
  const hash = location.hash.replace('#', '');
  if (TABS[hash]) state.tab = hash;
  renderAll();
  // 恢复已有会话（刷新页面时）：恢复全部主机 + 主主机；未登录则自动弹出登录框
  refreshHostsFromServer().then(() => { renderAll(); if (!state.session) connectModal(); });
}
document.addEventListener('DOMContentLoaded', startApp);
