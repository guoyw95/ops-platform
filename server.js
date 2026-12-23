#!/usr/bin/env node
/**
 * 昇腾 FAE 算力运维平台 · 本地服务
 * 依赖：Node 18+ 与 ssh2（纯 JS SSH 客户端，网页填写 IP + 用户名 + 密码登录）
 * 默认监听 0.0.0.0（允许外部访问）；可用 BIND=127.0.0.1 回到仅本机。
 * 访问需先登录：FAE_USER / FAE_PASS 环境变量，或 data/auth.json 生成的默认账号。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client: SshClient } = require('ssh2');
const { diagnose, tuneAdvice } = require('./lib/rules');
const { demoOutput } = require('./lib/demo');

const PORT = Number(process.env.PORT || 7788);
const BIND = process.env.BIND || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const REPORT_DIR = path.join(__dirname, 'reports');

/* ------------------------------ 访问登录（HTTP 层鉴权） ------------------------------ */
const AUTH_FILE = path.join(__dirname, 'data', 'auth.json');
const AUTH_TTL = 24 * 60 * 60 * 1000; // 登录态 24 小时
const authTokens = new Map(); // token -> 过期时间（仅存内存，重启需重新登录）

function authCredentials() {
  if (process.env.FAE_USER && process.env.FAE_PASS) {
    return { user: process.env.FAE_USER, pass: process.env.FAE_PASS, source: 'env' };
  }
  try {
    const a = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
    if (a && a.salt && a.hash) return { user: a.user || 'admin', salt: a.salt, hash: a.hash, source: 'file' };
  } catch {}
  // 首次启动：生成默认账号并落盘（仅存 salt/hash，不存明文）
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync('fae@123456', salt, 64).toString('hex');
  fs.mkdirSync(path.dirname(AUTH_FILE), { recursive: true });
  fs.writeFileSync(AUTH_FILE, JSON.stringify({ user: 'admin', salt, hash }, null, 2), 'utf8');
  console.log('  [登录] 首次启动已生成默认账号：admin / fae@123456');
  console.log('  [登录] 建议用环境变量 FAE_USER / FAE_PASS 覆盖后再对外提供服务');
  return { user: 'admin', salt, hash, source: 'file' };
}
const AUTH = authCredentials();

function verifyLogin(user, pass) {
  if (String(user || '') !== AUTH.user) return false;
  if (AUTH.source === 'env') return String(pass || '') === AUTH.pass;
  try {
    const h = crypto.scryptSync(String(pass || ''), AUTH.salt, 64);
    return crypto.timingSafeEqual(h, Buffer.from(AUTH.hash, 'hex'));
  } catch { return false; }
}
function issueToken() {
  const t = crypto.randomBytes(32).toString('hex');
  authTokens.set(t, Date.now() + AUTH_TTL);
  return t;
}
function bearer(req) {
  return String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
}
function authOk(req) {
  const t = bearer(req);
  if (!t) return false;
  const exp = authTokens.get(t);
  if (!exp) return false;
  if (Date.now() > exp) { authTokens.delete(t); return false; }
  return true;
}

let session = null; // 主机（最近连接的会话，兼容旧逻辑）
const sessions = new Map(); // 全部在线会话：id -> session（多机支持）

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

/* ------------------------------ 基础工具 ------------------------------ */

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

function readJson(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { req.destroy(); resolve({}); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function getSession(req) {
  // 多机：按请求头 x-session-id 定位目标主机；缺省回主主机
  const sid = req.headers['x-session-id'];
  if (sid && sessions.has(sid)) return sessions.get(sid);
  if (!session) return null;
  if (sid && sid !== session.id) return null;
  return session;
}

function storeSession(sess) {
  sessions.set(sess.id, sess);
  session = sess; // 最近连接的作为主主机
  return sess;
}

/** 高危命令拦截（不阻断只读诊断，仅拦截破坏性操作） */
function dangerHit(script) {
  const s = script.replace(/\s+/g, ' ');
  const rules = [
    [/rm\s+-rf?\s+\/(\s|$|\*)/, 'rm -rf /'],
    [/rm\s+-rf?\s+\/(usr|etc|var|boot|home)(\/|\s|$)/, '删除系统目录'],
    [/mkfs\./, '格式化文件系统'],
    [/dd\s+.*of=\/dev\//, '裸写块设备'],
    [/shutdown|reboot|init\s+0|poweroff/, '关机/重启'],
    [/:\(\)\s*\{\s*:\|:&\s*\};:/, 'fork 炸弹'],
    [/>\s*\/dev\/sd/, '覆写磁盘']
  ];
  for (const [re, name] of rules) if (re.test(s)) return name;
  return null;
}

const SOFT_DANGER = /(rm\s+-|docker\s+rm|docker\s+stop|kill\s+-9|pkill|systemctl\s+(restart|stop)|mv\s+\S+\s+\/dev\/null)/;

function b64(s) { return Buffer.from(s, 'utf8').toString('base64'); }

/* ------------------------- SSH 密码登录（ssh2，纯 JS） ------------------------- */
/** 用「IP + 用户名 + 密码」建立 SSH 连接（不依赖本机 ssh / 免密密钥） */
function sshConnect(cfg, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const conn = new SshClient();
    let settled = false;
    const fail = (e) => { if (settled) return; settled = true; try { conn.end(); } catch {} reject(e); };
    // 部分服务器走 keyboard-interactive，同样回填密码
    conn.on('keyboard-interactive', (name, instr, lang, prompts, finish) => {
      finish((prompts || []).map(() => cfg.password));
    });
    conn.once('ready', () => { if (settled) return; settled = true; resolve(conn); });
    conn.on('error', fail);
    conn.on('timeout', () => fail(new Error('连接超时')));
    conn.connect({
      host: cfg.host, port: cfg.port, username: cfg.user, password: cfg.password,
      tryKeyboard: true, readyTimeout: timeoutMs,
      keepaliveInterval: 15000, keepaliveCountMax: 4
    });
  });
}

/** 把底层 SSH 错误翻译成易懂提示 */
function sshHint(msg) {
  const s = String(msg || '');
  if (/All configured authentication methods failed|authentication/i.test(s)) {
    return '用户名或密码错误（若密码无误，请确认服务器 sshd 已开启 PasswordAuthentication yes）';
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(s)) return '主机名无法解析，请检查服务器 IP 是否正确';
  if (/ETIMEDOUT|timed out|Timed out/i.test(s)) return '连接超时：检查 IP、端口、网络与防火墙';
  if (/ECONNREFUSED/i.test(s)) return '连接被拒绝：检查 SSH 服务是否启动、端口是否正确';
  if (/EHOSTUNREACH|ENETUNREACH/i.test(s)) return '主机不可达：检查网络路由';
  return '连接失败：' + s;
}

/** 确保会话的 SSH 连接可用（断线后用保存的密码自动重连） */
async function ensureConn(sess) {
  if (sess.conn && sess.connAlive) return sess.conn;
  const conn = await sshConnect({ host: sess.realHost || sess.host, port: sess.port, user: sess.user, password: sess.password });
  sess.conn = conn;
  sess.connAlive = true;
  conn.on('error', () => {});
  conn.on('close', () => { if (sess.conn === conn) { sess.conn = null; sess.connAlive = false; } });
  return conn;
}

/** 在会话连接上执行脚本并收集输出（探测 / 列目录等一次性命令） */
function sshExec(sess, script, timeoutMs = 30000) {
  return new Promise(async (resolve) => {
    let settled = false;
    const fin = (r) => { if (!settled) { settled = true; resolve(r); } };
    let conn;
    try { conn = await ensureConn(sess); }
    catch (e) { return fin({ code: -1, out: '', err: String((e && e.message) || e) }); }
    conn.exec(wrapScript(script), (err, stream) => {
      if (err) return fin({ code: -1, out: '', err: String(err.message || err) });
      let out = '', serr = '';
      const timer = setTimeout(() => { try { stream.close(); } catch {} fin({ code: -1, out, err: serr + '\n执行超时' }); }, timeoutMs);
      stream.on('data', (d) => { out += d.toString('utf8'); });
      stream.stderr.on('data', (d) => { serr += d.toString('utf8'); });
      stream.on('close', (code) => { clearTimeout(timer); fin({ code: typeof code === 'number' ? code : 0, out, err: serr }); });
      stream.on('error', (e) => { clearTimeout(timer); fin({ code: -1, out, err: serr + String(e.message || e) }); });
    });
  });
}

/** 把脚本编码后交给远端 bash 执行，规避多层引号问题 */
function wrapScript(script) {
  return `echo ${b64(script)} | base64 -d | bash -s`;
}

/* ------------------------------ 静态资源 ------------------------------ */

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname.replace(/^\/+/, ''));
  if (!rel) rel = 'index.html';
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(path.resolve(PUBLIC_DIR))) return json(res, 403, { error: 'forbidden' });
  fs.stat(file, (e, st) => {
    if (e || !st.isFile()) {
      // SPA 回退
      const idx = path.join(PUBLIC_DIR, 'index.html');
      return fs.readFile(idx, (e2, buf) => {
        if (e2) return json(res, 404, { error: 'not found' });
        res.writeHead(200, { 'Content-Type': MIME['.html'] });
        res.end(buf);
      });
    }
    fs.readFile(file, (e2, buf) => {
      if (e2) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  });
}

/* ------------------------------ 业务接口 ------------------------------ */

async function handleConnect(req, res) {
  const body = await readJson(req);
  const mode = body.mode === 'demo' ? 'demo' : 'ssh';
  const host = String(body.host || '').trim();
  const user = String(body.user || '').trim();
  const port = Number(body.port || 22);
  const password = String(body.password || '');

  if (mode === 'demo') {
    storeSession({
      id: crypto.randomUUID(), mode: 'demo', host: 'atlas-800i-a3-demo',
      user: 'fae', port: 22, connectedAt: Date.now(),
      banner: '演示模式：所有命令返回内置样例输出，不会真正连服务器'
    });
    return json(res, 200, { ok: true, session: publicSession() });
  }

  if (!host) return json(res, 400, { ok: false, error: '请填写服务器 IP / 主机名' });
  if (!/^[\w.\-:@\[\]]+$/.test(host)) return json(res, 400, { ok: false, error: '主机名格式不合法' });
  if (!user) return json(res, 400, { ok: false, error: '请填写用户名' });
  if (!/^[\w.\-]+$/.test(user)) return json(res, 400, { ok: false, error: '用户名格式不合法' });
  if (!password) return json(res, 400, { ok: false, error: '请填写登录密码' });
  if (!Number.isInteger(port) || port < 1 || port > 65535) return json(res, 400, { ok: false, error: '端口不合法（1-65535）' });

  // 用 IP + 用户名 + 密码建立 SSH 连接（不再使用免密密钥）
  let conn;
  try {
    conn = await sshConnect({ host, port, user, password }, 20000);
  } catch (e) {
    return json(res, 502, { ok: false, error: sshHint(e && e.message), raw: String((e && e.message) || e).slice(-1200) });
  }

  const sess = {
    id: crypto.randomUUID(), mode: 'ssh', host, realHost: host, user, port, password,
    conn, connAlive: true, connectedAt: Date.now(), banner: ''
  };
  const probe = 'echo __FAE_OK__; hostname; whoami; uname -m; npu-smi info -l 2>/dev/null | sed -n "1,6p"';
  const r = await sshExec(sess, probe, 15000);
  if (r.code !== 0 || !r.out.includes('__FAE_OK__')) {
    try { conn.end(); } catch {}
    return json(res, 502, { ok: false, error: sshHint(r.err || r.out), raw: (r.err || r.out).slice(-1200) });
  }
  const lines = r.out.split('\n').map((s) => s.trim()).filter(Boolean);
  sess.banner = lines.filter((l) => l !== '__FAE_OK__').join(' · ');
  conn.on('error', () => {});
  conn.on('close', () => { if (sess.conn === conn) { sess.conn = null; sess.connAlive = false; } });
  storeSession(sess);
  return json(res, 200, { ok: true, session: publicSession() });
}

function publicSession() {
  if (!session) return null;
  return {
    id: session.id, mode: session.mode, host: session.host, realHost: session.realHost || '', user: session.user,
    port: session.port, since: session.connectedAt, banner: session.banner
  };
}

/* ------------------------------ 多机管理 ------------------------------ */
async function handleHosts(req, res, action) {
  if (req.method === 'GET') {
    return json(res, 200, {
      ok: true,
      hosts: [...sessions.values()].map((s) => ({
        id: s.id, mode: s.mode, host: s.host, realHost: s.realHost || '', user: s.user, port: s.port,
        since: s.connectedAt, banner: s.banner, primary: session && s.id === session.id
      })),
      primary: session ? session.id : null
    });
  }
  const body = await readJson(req);
  if (action === 'primary') {
    const s = sessions.get(body.id);
    if (!s) return json(res, 404, { ok: false, error: '会话不存在' });
    session = s;
    return json(res, 200, { ok: true, primary: s.id });
  }
  if (action === 'disconnect') {
    const s = sessions.get(body.id);
    if (!s) return json(res, 404, { ok: false, error: '会话不存在' });
    try { s.conn && s.conn.end(); } catch {}
    sessions.delete(body.id);
    if (session && session.id === body.id) {
      session = sessions.values().next().value || null;
    }
    return json(res, 200, { ok: true, primary: session ? session.id : null });
  }
  return json(res, 404, { ok: false, error: 'unknown hosts action' });
}

/** 流式执行：NDJSON（application/x-ndjson） */
async function handleExec(req, res) {
  const body = await readJson(req);
  const sess = getSession(req);
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  const send = (o) => { try { res.write(JSON.stringify(o) + '\n'); } catch {} };
  const t0 = Date.now();

  if (!sess) { send({ type: 'error', text: '未连接服务器\n' }); send({ type: 'exit', code: 401, duration: 0 }); return res.end(); }

  const script = String(body.script || '').trim();
  if (!script) { send({ type: 'error', text: '脚本为空\n' }); send({ type: 'exit', code: 400, duration: 0 }); return res.end(); }
  if (!body.confirm) {
    const hit = dangerHit(script);
    if (hit) {
      send({ type: 'error', text: `⛔ 检测到高危操作（${hit}），已阻断。确需执行请勾选二次确认。\n` });
      send({ type: 'exit', code: 451, duration: 0 });
      return res.end();
    }
  }
  if (body.command) send({ type: 'cmd', text: script });

  if (sess.mode === 'demo') {
    const text = demoOutput(script);
    for (const chunk of text.match(/[\s\S]{1,600}/g) || []) {
      send({ type: 'log', text: chunk });
      await new Promise((r) => setTimeout(r, 60));
    }
    send({ type: 'exit', code: 0, duration: Date.now() - t0 });
    return res.end();
  }

  const timeout = Math.min(Number(body.timeout || 180000), 3600000);
  let conn;
  try { conn = await ensureConn(sess); }
  catch (e) {
    send({ type: 'error', text: 'SSH 连接失败（请重新登录）：' + String((e && e.message) || e) + '\n' });
    send({ type: 'exit', code: 255, duration: Date.now() - t0 });
    return res.end();
  }
  conn.exec(wrapScript(script), (err, stream) => {
    if (err) {
      send({ type: 'error', text: 'ssh 执行失败：' + (err.message || err) + '\n' });
      send({ type: 'exit', code: -1, duration: Date.now() - t0 });
      return res.end();
    }
    let killed = false, ended = false;
    const timer = setTimeout(() => { killed = true; try { stream.close(); } catch {} }, timeout);
    const finish = (code) => {
      if (ended) return; ended = true;
      clearTimeout(timer);
      if (killed) send({ type: 'error', text: `⏱ 执行超时（${Math.round(timeout / 1000)}s）已终止\n` });
      send({ type: 'exit', code, duration: Date.now() - t0 });
      res.end();
    };
    stream.on('data', (b) => send({ type: 'log', text: b.toString('utf8') }));
    stream.stderr.on('data', (b) => send({ type: 'error', text: b.toString('utf8') }));
    stream.on('close', (code) => finish(typeof code === 'number' ? code : 0));
    stream.on('error', (e) => { send({ type: 'error', text: 'ssh 流错误：' + (e.message || e) + '\n' }); finish(-1); });
    req.on('close', () => { try { stream.close(); } catch {} });
  });
}

/** 远程目录列表（权重选择器） */
async function handleLs(req, res) {
  const body = await readJson(req);
  const sess = getSession(req);
  if (!sess) return json(res, 401, { error: '未连接服务器' });
  const p = String(body.path || '/').replace(/"/g, '');
  const script = `
P=${JSON.stringify(p)}
[ -d "$P" ] || { echo "__ERR__ not a directory"; exit 3; }
echo "__PATH__$P"
find "$P" -maxdepth 1 -mindepth 1 -printf '%y\\t%s\\t%f\\n' 2>/dev/null | sort -t$'\\t' -k3 || ls -la "$P"
`;
  if (sess.mode === 'demo') {
    const out = demoOutput('ls:' + p);
    return json(res, 200, { ok: true, path: p, entries: parseLs(out), raw: out });
  }
  const r = await sshExec(sess, script, 25000);
  if (r.code !== 0) return json(res, 200, { ok: false, error: (r.err || r.out).slice(-400), raw: r.out });
  const pathLine = (r.out.match(/__PATH__(.*)/) || [])[1] || p;
  return json(res, 200, { ok: true, path: pathLine.trim(), entries: parseLs(r.out), raw: r.out.slice(0, 4000) });
}

function parseLs(out) {
  const entries = [];
  for (const line of out.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('__')) continue;
    const parts = t.split('\t');
    if (parts.length >= 3) {
      const [kind, size, name] = parts;
      if (name === '.' || name === '..') continue;
      entries.push({ name, dir: kind === 'd', size: Number(size) || 0 });
    }
  }
  return entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
}

async function handleDiagnose(req, res) {
  const body = await readJson(req);
  const text = String(body.text || '');
  if (!text.trim()) return json(res, 400, { error: '请粘贴报错内容' });
  return json(res, 200, { ok: true, matches: diagnose(text) });
}

async function handleTune(req, res) {
  const body = await readJson(req);
  return json(res, 200, { ok: true, advice: tuneAdvice(body.metrics || {}) });
}

async function handleReport(req, res) {
  const body = await readJson(req);
  const name = String(body.name || 'report').replace(/[^\w\u4e00-\u9fa5\-.]/g, '_');
  const content = String(body.content || '');
  if (!content) return json(res, 400, { error: '内容为空' });
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(REPORT_DIR, `${name}_${stamp}.md`);
  fs.writeFileSync(file, content, 'utf8');
  return json(res, 200, { ok: true, file });
}

function handleDownload(req, res, url) {
  const f = url.searchParams.get('file') || '';
  const file = path.resolve(REPORT_DIR, path.basename(f));
  if (!file.startsWith(path.resolve(REPORT_DIR)) || !fs.existsSync(file)) return json(res, 404, { error: '文件不存在' });
  res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
  fs.createReadStream(file).pipe(res);
}

/* ------------------------------ 知识库（FAQ） ------------------------------ */
const DATA_DIR = path.join(__dirname, 'data');
const KB_FILE = path.join(DATA_DIR, 'kb.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

function kbLoad() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(KB_FILE)) {
      const seed = [
        {
          title: 'HCCL 集合通信超时（ret code 4 / wait timeout）',
          question: 'HCCL execute failed, ret code is 4, wait timeout 1800s',
          keywords: ['HCCL', '超时', 'timeout', 'ret code 4', '集合通信'],
          solution: '多为卡间互联/网络不通或进程未全部拉起导致。核查：1) 各卡进程是否全部启动（ps -ef | grep 训练/推理进程）；2) 卡间 HCCL 连通性（hccl_test 环回测试）；3) 防火墙与网卡（ifconfig 确认 device 网卡 UP）；4) 环境变量 HCCL_WHITELIST / HCCL_IF_IP 配置是否正确。',
          commands: ['ps -ef | grep -E "torchrun|mindie|vllm" | grep -v grep', 'npu-smi info | head -30'],
          source: '内置示例', createdAt: new Date().toISOString()
        },
        {
          title: 'NPU 显存耗尽（HBM OOM）',
          question: 'RuntimeError: NPU out of memory. Tried to allocate ... GiB',
          keywords: ['OOM', 'out of memory', '显存', 'HBM', '分配失败'],
          solution: '1) 降低 batch size / max_batch_size 或 max_seq_len；2) 检查是否有残留进程占用显存（npu-smi info -t proc）；3) 开启显存优化（如 vLLM 的 gpu-memory-utilization 调低、MindIE 的 maxBatchSize 调小）；4) 必要时 W8A8/W4A16 量化降低显存占用。',
          commands: ['npu-smi info -t proc -i 0 2>/dev/null || npu-smi info'],
          source: '内置示例', createdAt: new Date().toISOString()
        },
        {
          title: '容器内看不到 NPU 设备',
          question: 'docker 容器内 npu-smi 无输出 / No devices / /dev/davinci 不存在',
          keywords: ['docker', '设备', 'davinci', 'npu-smi', '挂载'],
          solution: '容器启动时未挂载 NPU 设备。需以特权模式并挂载设备与驱动：--device /dev/davinci0..7、/dev/davinci_manager、/dev/devmm_svm、/dev/hisi_hdc，并 -v /usr/local/Ascend/driver:/usr/local/Ascend/driver、-v /usr/local/dcmi:/usr/local/dcmi。重建容器即可。',
          commands: ['ls /dev/davinci* 2>/dev/null | head -8', 'docker inspect fae-infer --format "{{json .HostConfig.Devices}}" 2>/dev/null'],
          source: '内置示例', createdAt: new Date().toISOString()
        }
      ];
      fs.writeFileSync(KB_FILE, JSON.stringify(seed, null, 2), 'utf8');
      return seed;
    }
    return JSON.parse(fs.readFileSync(KB_FILE, 'utf8'));
  } catch { return []; }
}
function kbSave(entries) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(KB_FILE, JSON.stringify(entries, null, 2), 'utf8'); }
function kbSettingsLoad() { try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { return { llm: { baseUrl: '', apiKey: '', model: '' } }; } }
function kbSettingsSave(s) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2), 'utf8'); }

function normFaq(e, source) {
  if (!e || typeof e !== 'object') return null;
  const title = String(e.title || e['标题'] || '').trim();
  const question = String(e.question || e['问题'] || e.symptom || e['症状'] || e['现象'] || '').trim();
  if (!title && !question) return null;
  let keywords = e.keywords || e['关键词'] || [];
  if (typeof keywords === 'string') keywords = keywords.split(/[,，;；\s]+/);
  let commands = e.commands || e['命令'] || e['修复命令'] || e.fix || [];
  if (typeof commands === 'string') commands = commands.split(/\r?\n/);
  commands = (Array.isArray(commands) ? commands : []).map((c) => String(c).trim().replace(/^\$\s*/, '')).filter(Boolean);
  const solution = String(e.solution || e['方案'] || e['解决方案'] || e['解决步骤'] || e.answer || '').trim();
  return {
    id: crypto.randomUUID(),
    title: title || question.slice(0, 40),
    question,
    keywords: (Array.isArray(keywords) ? keywords : []).map((k) => String(k).trim()).filter(Boolean),
    solution, commands,
    source: source || String(e.source || e['来源'] || 'manual'),
    createdAt: new Date().toISOString()
  };
}

/** docx → 文本（零依赖）：解压 word/document.xml，标题段落输出为 ###### 前缀，代码块段落缩进 4 空格 */
function extractDocxText(buf) {
  const zlib = require('zlib');
  // 1) 定位 End Of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 docx（zip）文件');
  const count = buf.readUInt16LE(eocd + 10);
  const inflateEntry = (want) => {
    let ptr = buf.readUInt32LE(eocd + 16);
    for (let i = 0; i < count; i++) {
      if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) break;
      const compSize = buf.readUInt32LE(ptr + 20);
      const nameLen = buf.readUInt16LE(ptr + 28);
      const extraLen = buf.readUInt16LE(ptr + 30);
      const cmtLen = buf.readUInt16LE(ptr + 32);
      const localOff = buf.readUInt32LE(ptr + 42);
      const name = buf.slice(ptr + 46, ptr + 46 + nameLen).toString('utf8');
      if (name === want) {
        const lo = localOff;
        if (buf.readUInt32LE(lo) !== 0x04034b50) throw new Error('docx 结构异常');
        const ds = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
        return zlib.inflateRawSync(buf.slice(ds, ds + compSize)).toString('utf8');
      }
      ptr += 46 + nameLen + extraLen + cmtLen;
    }
    return null;
  };
  const xml = inflateEntry('word/document.xml');
  if (xml === null) throw new Error('docx 中未找到 word/document.xml');
  // 2) styles.xml → 样式分类（WPS 导出的样式 ID 常是随机串，需按 name/outlineLvl 判定）
  const styleMap = {};
  const stylesXml = inflateEntry('word/styles.xml');
  if (stylesXml) {
    for (const m of stylesXml.matchAll(/<w:style [^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g)) {
      const name = (m[2].match(/<w:name w:val="([^"]+)"/) || [])[1] || '';
      const outline = (m[2].match(/<w:outlineLvl w:val="\s*(\d+)\s*"/) || [])[1];
      styleMap[m[1]] = {
        heading: /heading|标题/i.test(name) || outline !== undefined,
        code: /codeblock|代码/i.test(name)
      };
    }
  }
  // 3) 段落 → 行：标题样式 ######，代码块样式缩进 4 空格
  const dec = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  const lines = [];
  for (const p of xml.split('</w:p>')) {
    const styleId = (p.match(/<w:pStyle[^>]*w:val="([^"]+)"/) || [])[1] || '';
    const st = styleMap[styleId] || {};
    const isHeading = st.heading || /<w:outlineLvl[^>]*w:val="\s*[0-8]\s*"/.test(p);
    const isCode = st.code;
    let text = '';
    const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:br\s*\/?>/g;
    let m;
    while ((m = re.exec(p))) text += m[0].startsWith('<w:br') ? '\n' : dec(m[1] || '');
    text = text.replace(/[\u00a0\u200b]/g, ' ');
    if (!text.trim()) continue;
    for (const seg of text.split('\n')) {
      const s = seg.trim();
      if (!s) continue;
      lines.push(isHeading ? '###### ' + s : isCode ? '    ' + s : s);
    }
  }
  return lines.join('\n');
}

/** FAQ 文本解析：JSON / JSONL / CSV / 编号分块（1. 标题 + 参考链接/命令块）/ Markdown|TXT 分块（问题：xxx 方案：xxx 命令：```代码块```） */
function parseFaq(text, filename) {
  const out = [];
  const t = String(text || '').trim();
  if (!t) return out;
  // 1) JSON / JSONL
  try {
    const j = JSON.parse(t);
    const arr = Array.isArray(j) ? j : (Array.isArray(j.faqs) ? j.faqs : null);
    if (arr) { arr.forEach((e) => { const n = normFaq(e, 'import'); if (n) out.push(n); }); return out; }
  } catch {}
  if (!t.includes('\n')) return out;
  // 2) CSV
  const first = t.split(/\r?\n/)[0] || '';
  if (/\.csv$/i.test(String(filename || '')) || /^title|标题|问题|question/i.test(first.replace(/^[^,]+[,，]/, '')) && first.includes(',')) {
    const lines = t.split(/\r?\n/).filter((l) => l.trim());
    const head = lines[0].split(/[,，]/).map((h) => h.trim().toLowerCase().replace(/^"|"$/g, ''));
    if (head.length >= 2 && lines.length > 1) {
      for (const line of lines.slice(1)) {
        const cells = line.split(/[,，]/).map((c) => c.trim().replace(/^"|"$/g, ''));
        const e = {};
        head.forEach((h, i) => { e[h] = cells[i]; });
        const n = normFaq(e, 'import');
        if (n) out.push(n);
      }
      if (out.length) return out;
    }
  }
  // 3) 编号分块：支持嵌套编号（如 12. 大标题 下含 1.~5. 子步骤与命令块）
  //    大标题识别：a) 加粗行 **12. 标题**  b) 标题行 # 12. 标题  c) 纯文本时按顶层顺序编号（1,2,3…递增）切分，编号回退/缩进视为子步骤
  {
    const lines = t.split(/\r?\n/);
    // 强标题：###### 任意标题 / **12. 标题** / # 12. 标题；命令样短标题（纯 ASCII 命令开头）视为正文并入上一条
    const isStrong = (line) => /^\s*\*\*\s*\d{1,3}\s*[.、．)）].*\*\*\s*$/.test(line) || /^\s*#{1,6}\s*\S/.test(line);
    const titleRaw = (line) => line.replace(/^[\s#*]+/, '').replace(/^\d{1,3}\s*[.、．)）]\s*/, '').replace(/\s*\*\*\s*$/, '').trim();
    const cmdLike = (s) => /^[\x20-\x7e]{2,80}$/.test(s) && /^(systemctl|sudo|yum|apt-get|apt|pip3|pip|git|docker|vi|vim|nano|cat|echo|ln|cp|rm|mv|chmod|chown|tar|wget|curl|kill|pkill|ps|source|export|whereis|find|grep|uname|awk|grub2|sed|make|ldconfig|insmod|modprobe|opengauss)\b/.test(s);
    const numRe = /^\s{0,1}(\d{1,3})\s*[.、．)）]\s*(\S.*)$/;

    const strongIdx = [];
    lines.forEach((line, i) => {
      if (/^\s*```/.test(line) || !isStrong(line)) return;
      if (cmdLike(titleRaw(line))) return; // 命令样标题并入上一条正文
      strongIdx.push(i);
    });

    let chunks = [];
    if (strongIdx.length >= 1) {
      let last = -1;
      for (const i of [...strongIdx, lines.length]) {
        if (last >= 0) {
          const raw = titleRaw(lines[last]);
          chunks.push({ title: raw.replace(/^\s*问题\s*[:：]\s*/i, '').trim(), q: raw, body: lines.slice(last + 1, i) });
        }
        last = i;
      }
    } else {
      let cur = null, inFence = false, lastTop = 0;
      for (const line of lines) {
        if (/^\s*```/.test(line.trim())) { inFence = !inFence; if (cur) cur.body.push(line); continue; }
        const m = inFence ? null : line.match(numRe);
        if (m) {
          const num = parseInt(m[1], 10);
          if (!cur) { cur = { title: m[2].trim(), q: m[2].trim(), body: [] }; lastTop = num; continue; }
          if (num === lastTop + 1) { chunks.push(cur); cur = { title: m[2].trim(), q: m[2].trim(), body: [] }; lastTop = num; continue; }
        }
        if (cur) cur.body.push(line);
      }
      if (cur) chunks.push(cur);
    }

    if ((strongIdx.length >= 1 && chunks.length >= 1) || chunks.length >= 2) {
      const processBody = (body) => {
        const sol = [], cmds = [];
        let pendingRef = false, inFence = false;
        for (const line of body) {
          const l = line.trim();
          if (/^```/.test(l)) { inFence = !inFence; continue; }
          if (!l) continue;
          if (/^[aq][:：]\s*$/i.test(l)) continue; // A：/Q： 占位行
          const aM = l.match(/^[aq][:：]\s*(.+)$/i);
          if (aM && !inFence) { sol.push(aM[1].trim()); continue; } // A：xxx → 直接取内容
          if (inFence) { cmds.push(l.replace(/^\$\s*/, '')); continue; }
          const refM = line.match(/^\s*(参考链接|参考|链接|文档链接|Reference|URL)\s*[:：]?\s*(.*)$/i);
          if (refM) {
            const rest = refM[2] || '';
            const urlM = rest.match(/https?:\/\/\S+/);
            if (urlM) {
              const tail = rest.replace(urlM[0], '').trim();
              sol.push('参考: ' + urlM[0].replace(/[)，。；]$/, '') + (tail ? '  ' + tail : ''));
              pendingRef = false;
            } else if (rest.trim()) {
              sol.push('参考: ' + rest.trim());
              pendingRef = false;
            } else {
              pendingRef = true; // 链接在下一行（可隔空行）
            }
            continue;
          }
          if (pendingRef && /^https?:\/\/\S+/.test(l)) {
            sol.push('参考: ' + l.replace(/[)，。；]+$/, ''));
            pendingRef = false;
            continue;
          }
          pendingRef = false;
          if (/^\s{4,}\S|\t\S/.test(line)) { cmds.push(l.replace(/^\$\s*/, '')); continue; }
          sol.push(l.replace(/^#{1,6}\s*/, ''));
        }
        return { sol, cmds };
      };
      // 归并：无内容的子步骤小标题并入上一条，避免碎片条目
      const merged = [];
      for (const ch of chunks) {
        const { sol, cmds } = processBody(ch.body);
        if (!sol.length && !cmds.length) {
          if (merged.length) merged[merged.length - 1].sol.push(ch.title);
          continue;
        }
        merged.push({ title: ch.title, q: ch.q || ch.title, sol, cmds });
      }
      for (const ch of merged) {
        const n = normFaq({
          title: ch.title, question: ch.q,
          solution: ch.sol.join('\n'),
          commands: ch.cmds,
          keywords: []
        }, 'import');
        if (n) out.push(n);
      }
      if (out.length) return out;
    }
  }
  // 4) Markdown / TXT 分块
  let blocks = t.split(/\n\s*-{3,}\s*\n/);
  if (blocks.length <= 1) blocks = t.split(/\n(?=#{1,4}\s+)/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    const entry = {};
    let curKey = null, buf = [], autoTitle = '';
    const flush = () => { if (curKey && buf.length) entry[curKey] = buf.join('\n').trim(); buf = []; };
    for (const line of block.split('\n')) {
      const m = line.match(/^\s*(标题|问题|症状|现象|关键词|方案|解决方案|解决步骤|命令|修复命令|Title|Question|Symptom|Keywords|Solution|Command)\s*[:：]\s*(.*)$/i);
      if (m) {
        flush();
        curKey = m[1].toLowerCase() === 'title' ? '标题' : m[1];
        if (m[2].trim()) buf.push(m[2].trim());
      } else if (/^\s*```/.test(line.trim())) {
        if (curKey !== '命令' && curKey !== '修复命令') { flush(); curKey = '命令'; }
      } else if (curKey) {
        buf.push(line.replace(/^\$\s*/, ''));
      } else if (!autoTitle && line.trim() && !/^\s*#*\s*$/.test(line)) {
        autoTitle = line.replace(/^#{1,4}\s*/, '').trim();
      }
    }
    flush();
    if (autoTitle && !entry['标题']) entry['标题'] = autoTitle;
    const n = normFaq(entry, 'import');
    if (n && (n.question || n.solution)) out.push(n);
  }
  return out;
}

function kbScore(query, entry) {
  const hay = [entry.title, entry.question, (entry.keywords || []).join(' '), entry.solution].join('\n').toLowerCase();
  const words = String(query).toLowerCase().split(/[^\w\u4e00-\u9fa5]+/).filter((w) => w.length >= 2);
  const grams = [];
  for (const w of words) {
    if (/^[\u4e00-\u9fa5]+$/.test(w) && w.length > 2) {
      for (let i = 0; i < w.length - 1; i++) grams.push(w.slice(i, i + 2));
    } else {
      // 中英混排词（如 系统安装高版本docker）：抽取中文段做 2-gram
      const runs = w.match(/[\u4e00-\u9fa5]{2,}/g) || [];
      for (const run of runs) if (run.length > 2) for (let i = 0; i < run.length - 1; i++) grams.push(run.slice(i, i + 2));
    }
  }
  let score = 0;
  for (const tk of new Set([...words, ...grams])) if (hay.includes(tk)) score += /[\u4e00-\u9fa5]/.test(tk) ? 1 : 2;
  return score;
}

function stripTags(s) {
  return String(s).replace(/<[^>]*>/g, '').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
}

async function kbWebSearch(query) {
  const results = [];
  // DuckDuckGo 优先
  try {
    const r = await fetch('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query), { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36' }, signal: AbortSignal.timeout(15000) });
    const html = await r.text();
    const re = /<a[^>]*class="[^"]*result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
    const reSn = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
    const snips = [];
    let sm;
    while ((sm = reSn.exec(html)) && snips.length < 10) snips.push(stripTags(sm[1]));
    let mm, i = 0;
    while ((mm = re.exec(html)) && results.length < 8) {
      let href = mm[1];
      const u = href.match(/[?&]uddg=([^&]+)/);
      if (u) { try { href = decodeURIComponent(u[1]); } catch {} }
      results.push({ title: stripTags(mm[2]), url: href, snippet: snips[i++] || '' });
    }
  } catch {}
  // Bing 兜底
  if (!results.length) {
    try {
      const r = await fetch('https://www.bing.com/search?q=' + encodeURIComponent(query) + '&setlang=zh-CN', { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36' }, signal: AbortSignal.timeout(15000) });
      const html = await r.text();
      const re = /<h2><a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>([\s\S]{0,600}?)<\/div>/g;
      let mm;
      while ((mm = re.exec(html)) && results.length < 8) {
        results.push({ title: stripTags(mm[2]), url: mm[1], snippet: stripTags(mm[3]).slice(0, 200) });
      }
    } catch {}
  }
  return results;
}

async function kbLlmAsk(query, settings) {
  const { baseUrl, apiKey, model } = (settings && settings.llm) || {};
  if (!baseUrl || !apiKey || !model) return null;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 60000);
  try {
    const r = await fetch(baseUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: '你是昇腾 Atlas 800I A3 / 910C 推理与训练运维专家。用户会给出报错日志或问题描述，请用中文输出：1) 问题定位；2) 可能原因（列点）；3) 修复步骤（含可执行命令）。简洁、可执行、不要客套。' },
          { role: 'user', content: String(query).slice(0, 6000) }
        ]
      }),
      signal: ac.signal
    });
    const j = await r.json();
    return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || null;
  } catch { return null; } finally { clearTimeout(timer); }
}

async function handleKb(req, res, action) {
  const body = req.method === 'POST' ? await readJson(req, 30 * 1024 * 1024) : {};
  if (action === 'list') return json(res, 200, { ok: true, entries: kbLoad() });
  if (action === 'add') {
    const n = normFaq(body, body.source || 'manual');
    if (!n) return json(res, 400, { error: '至少需要 标题 或 问题 字段' });
    const entries = kbLoad();
    entries.unshift(n);
    kbSave(entries);
    return json(res, 200, { ok: true, entry: n, total: entries.length });
  }
  if (action === 'delete') {
    const entries = kbLoad().filter((e) => e.id !== body.id);
    kbSave(entries);
    return json(res, 200, { ok: true, total: entries.length });
  }
  if (action === 'import') {
    let content = body.content;
    const filename = String(body.filename || '');
    if (body.encoding === 'base64' || /\.docx$/i.test(filename)) {
      try {
        const b64 = String(content).replace(/^data:[^,]*,/, '');
        content = extractDocxText(Buffer.from(b64, 'base64'));
      } catch (e) {
        return json(res, 400, { error: 'docx 解析失败：' + e.message });
      }
    }
    const parsed = parseFaq(content, filename);
    if (!parsed.length) return json(res, 400, { error: '未解析出有效 FAQ 条目（支持 Word(.docx) 标题分块 / JSON 数组 / CSV / 编号分块：1. 标题+参考链接+命令 / Markdown|TXT 的 问题：/方案：/命令： 分块格式）' });
    const entries = kbLoad();
    const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
    const existing = new Set(entries.map((e) => norm(e.title) + '|' + norm(e.question)));
    let added = 0;
    for (const n of parsed) {
      const key = norm(n.title) + '|' + norm(n.question);
      if (existing.has(key)) continue;
      existing.add(key);
      entries.unshift(n);
      added++;
    }
    kbSave(entries);
    return json(res, 200, { ok: true, added, parsed: parsed.length, total: entries.length });
  }
  if (action === 'search') {
    const q = String(body.query || '').trim();
    if (!q) return json(res, 200, { ok: true, entries: [] });
    const entries = kbLoad().map((e) => ({ ...e, score: kbScore(q, e) })).filter((e) => e.score >= 2).sort((a, b) => b.score - a.score).slice(0, 5);
    return json(res, 200, { ok: true, entries });
  }
  if (action === 'web') {
    const q = String(body.query || '').trim();
    if (!q) return json(res, 400, { error: 'query 为空' });
    const settings = kbSettingsLoad();
    const [answer, results] = await Promise.all([kbLlmAsk(q, settings), kbWebSearch(q)]);
    return json(res, 200, { ok: true, answer, results, llmConfigured: !!(settings.llm && settings.llm.baseUrl && settings.llm.apiKey) });
  }
  if (action === 'settings') {
    if (req.method === 'POST') {
      const cur = kbSettingsLoad();
      cur.llm = { ...(cur.llm || {}), ...(body.llm || {}) };
      kbSettingsSave(cur);
      return json(res, 200, { ok: true, settings: { llm: { ...cur.llm, apiKey: cur.llm.apiKey ? '已配置（隐藏）' : '' } } });
    }
    return json(res, 200, { ok: true, settings: { llm: { ...kbSettingsLoad().llm, apiKey: '' } } });
  }
  return json(res, 404, { error: 'unknown kb action' });
}

/* ------------------------------ 路由 ------------------------------ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    if (p === '/api/health') return json(res, 200, { ok: true, name: 'ascend-fae-ops', version: '1.0.0', hasSession: !!session });
    // 登录入口（唯一无需鉴权的业务接口）
    if (p === '/api/auth/login' && req.method === 'POST') {
      const body = await readJson(req);
      if (!verifyLogin(body.user, body.password)) return json(res, 401, { ok: false, error: '用户名或密码错误' });
      return json(res, 200, { ok: true, token: issueToken(), user: AUTH.user });
    }
    if (p === '/api/auth/check') return json(res, 200, { ok: authOk(req), user: authOk(req) ? AUTH.user : '' });
    if (p === '/api/auth/logout' && req.method === 'POST') {
      authTokens.delete(bearer(req));
      return json(res, 200, { ok: true });
    }
    // 除 health / auth 外，所有接口必须登录后才能访问
    if (p.startsWith('/api/') && !authOk(req)) {
      return json(res, 401, { ok: false, authRequired: true, error: '未登录或登录已过期，请重新登录' });
    }
    if (p === '/api/connect' && req.method === 'POST') return handleConnect(req, res);
    if (p === '/api/disconnect' && req.method === 'POST') {
      for (const s of sessions.values()) { try { s.conn && s.conn.end(); } catch {} }
      sessions.clear(); session = null;
      return json(res, 200, { ok: true });
    }
    if (p === '/api/hosts' && req.method === 'GET') return handleHosts(req, res);
    if (p === '/api/hosts/primary' && req.method === 'POST') return handleHosts(req, res, 'primary');
    if (p === '/api/hosts/disconnect' && req.method === 'POST') return handleHosts(req, res, 'disconnect');
    if (p === '/api/session') return json(res, 200, { ok: true, session: publicSession() });
    if (p === '/api/exec' && req.method === 'POST') return handleExec(req, res);
    if (p === '/api/ls' && req.method === 'POST') return handleLs(req, res);
    if (p === '/api/diagnose' && req.method === 'POST') return handleDiagnose(req, res);
    if (p === '/api/tune' && req.method === 'POST') return handleTune(req, res);
    if (p === '/api/report' && req.method === 'POST') return handleReport(req, res);
    if (p === '/api/report/download') return handleDownload(req, res, url);
    if (p.startsWith('/api/kb/')) {
      const action = p.slice('/api/kb/'.length);
      if (action === 'export') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="faq-kb.json"' });
        return res.end(JSON.stringify(kbLoad(), null, 2));
      }
      return handleKb(req, res, action);
    }
    if (p.startsWith('/api/')) return json(res, 404, { error: 'unknown api' });
    return serveStatic(req, res, p);
  } catch (e) {
    return json(res, 500, { error: String(e && e.message || e) });
  }
});

server.listen(PORT, BIND, () => {
  console.log(`\n  昇腾 FAE 算力运维平台已启动`);
  console.log(`  → 本机：http://127.0.0.1:${PORT}`);
  console.log(`  → 外部：http://<本机IP>:${PORT}（监听 ${BIND}）`);
  console.log(`  访问账号：${AUTH.user}（可用 FAE_USER / FAE_PASS 修改）\n`);
  console.log(`  提示：演示模式可在连接弹窗中选择，无需真实服务器。\n`);
});
