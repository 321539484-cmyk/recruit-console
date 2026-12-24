/**
 * recruit-console —— 宿主半（node plane）。
 *
 * 只做一件事：把「招聘自动化的开关」与「岗位库的机器可执行规则」变成
 * 浏览器里可读可写的事实。它不点打招呼、不开浏览器、不跑筛选——那些由
 * 工作区里的引擎脚本在收到指令时执行；这里只保证**执行前能读到同一条真值**。
 *
 * 路由（全部仅回环）：
 *   GET  /plugins/recruit-console/api/state          开关 + 岗位库 + 今日战况
 *   POST /plugins/recruit-console/api/switch         { greetEnabled?, dailyCap? }
 *   POST /plugins/recruit-console/api/profile        { id, patch }
 *   POST /plugins/recruit-console/api/profile-create { seed?, patch? }
 *   POST /plugins/recruit-console/api/profile-delete { id }
 *   POST /plugins/recruit-console/api/judge          { profileId, resumeText }
 *
 * 工作区根目录的解析顺序（先命中先用）：
 *   1. 插件配置 config.root
 *   2. 环境变量 RECRUIT_CONSOLE_ROOT
 *   3. ~/.recruit-console.json → { "root": "..." }
 *   4. ~/recruit-console（首次启动自动创建工作区和示例岗位）
 *
 * 兼容两种目录布局：
 *   <root>/agint/   —— 早期工作区（state.json / profiles.json）
 *   <root>/engine/  —— kit 工作区（state.json / profiles.json）
 * 已有哪个有文件就用哪个；都没有时新建 engine/。
 *
 * 落盘位置（与工作区引擎同源，不另起一份账本）：
 *   <root>/<agint|engine>/state.json      { greetEnabled, dailyCap, updatedAt }
 *   <root>/<agint|engine>/profiles.json   { profiles: [...] }
 *   <root>/runtime/greet-log.jsonl
 *
 * 写失败时的语义：返回 { ok:false, error }，绝不在内存里假装成功——
 *    面板上的开关与真正执行时读到的 state.json 必须是同一份。
 */

import { readFileSync, readdirSync, writeFileSync, renameSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { initMetering, recordModelCall, summarizeTodayCost } from './cost.mjs';

const name = 'recruit-console';
const inject = ['webServer', 'llm', 'agentDefaultModel'];

const API = '/plugins/recruit-console/api';
const STATE_PATH = `${API}/state`;
const SWITCH_PATH = `${API}/switch`;
const PROFILE_PATH = `${API}/profile`;
const PROFILE_CREATE_PATH = `${API}/profile-create`;
const PROFILE_DELETE_PATH = `${API}/profile-delete`;
const JUDGE_PATH = `${API}/judge`;

const DEFAULT_ROOT_DIR = 'recruit-console';
const ROOT_POINTER_FILE = '.recruit-console.json';
const STATE_LIMIT = 64 * 1024;
const BODY_LIMIT = 64 * 1024;
/** 岗位标准六项：前三个是「招什么人」，后三个是 CHECK1~3 的判定标准。 */
const STANDARD_FIELDS = ['jobName', 'duties', 'competencies', 'check1', 'check2', 'check3'];

/** 面板可写的职位字段白名单（id / jobKeyword 也允许改：线上职位名会变）。 */
const PROFILE_FIELDS = [
  'id', 'jobKeyword', 'title', 'city', 'degreeMin', 'minYears', 'yearsGrace',
  'salaryMaxK', 'ageMax', 'ageMaxInclusive',
  'required', 'categoryWords', 'categoryLabel', 'categoryRequired',
  'gmvMinWan', 'teamMin', 'tenureExceptions', 'dailyCap', 'enabled', 'note',
  'standard',
];
const NUMBER_FIELDS = new Set(['minYears', 'yearsGrace', 'salaryMaxK', 'gmvMinWan', 'teamMin', 'dailyCap', 'ageMax']);

function defaultRoot() {
  return join(homedir(), DEFAULT_ROOT_DIR);
}

function expandHome(value) {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2));
  return value;
}

/** config.root > RECRUIT_CONSOLE_ROOT > ~/.recruit-console.json > ~/recruit-console */
function resolveRoot(config = {}) {
  const pick = (value) => (typeof value === 'string' ? value.trim() : '');
  const fromConfig = pick(config && config.root);
  const fromEnv = pick(process.env.RECRUIT_CONSOLE_ROOT);
  const pointer = readJson(join(homedir(), ROOT_POINTER_FILE), null);
  const fromPointer = pointer && typeof pointer.root === 'string' ? pointer.root.trim() : '';
  const chosen = fromConfig || fromEnv || fromPointer || join(homedir(), DEFAULT_ROOT_DIR);
  return resolve(expandHome(chosen));
}

/** 老工作区叫 agint/，kit 工作区叫 engine/；按存在的文件判断，新建用 engine/。 */
function workspaceLayout(root) {
  for (const dir of ['agint', 'engine']) {
    if (existsSync(join(root, dir, 'profiles.json')) || existsSync(join(root, dir, 'state.json'))) return dir;
  }
  if (existsSync(join(root, 'engine'))) return 'engine';
  if (existsSync(join(root, 'agint'))) return 'agint';
  return 'engine';
}

function seedProfiles() {
  try {
    const seed = JSON.parse(readFileSync(new URL('../seed/profiles.json', import.meta.url), 'utf8'));
    if (seed && Array.isArray(seed.profiles)) return seed;
  } catch { /* 种子缺失时退回空岗位库，不至于让插件起不来 */ }
  return { note: '岗位库为空。点「+ 新增岗位」添加岗位。', profiles: [], updatedAt: new Date().toISOString() };
}

/**
 * 首次运行：建目录、写示例岗位（全部 enabled:false）与默认闸门（greetEnabled:false）。
 * 已有文件一律不覆盖。返回实际使用的布局目录名。
 */
function ensureWorkspace(root) {
  const layout = workspaceLayout(root);
  const dir = join(root, layout);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, 'runtime'), { recursive: true });
  const profilesFile = join(dir, 'profiles.json');
  const stateFile = join(dir, 'state.json');
  if (!existsSync(profilesFile)) {
    const seed = seedProfiles();
    for (const row of seed.profiles) {
      if (row && typeof row === 'object') row.enabled = false;
    }
    writeFileSync(profilesFile, `${JSON.stringify(seed, null, 2)}\n`, 'utf8');
  }
  if (!existsSync(stateFile)) writeJson(stateFile, { greetEnabled: false, dailyCap: 30, updatedAt: null });
  return layout;
}

function paths(root) {
  const dir = join(root, workspaceLayout(root));
  return {
    root,
    engineDir: dir,
    state: join(dir, 'state.json'),
    profiles: join(dir, 'profiles.json'),
    greetLog: join(root, 'runtime', 'greet-log.jsonl'),
    screenDir: join(root, 'runtime', 'screen'),
    autoRunOut: join(root, 'runtime', 'auto-run.out.log'),
    autoRunLast: join(root, 'runtime', 'auto-run.last.json'),
  };
}

// 开关打开时立刻踢一轮独立跑批（与 DSH 页面、会话无关）。
// 节奏由 Windows 任务计划 RecruitAutoGreet 负责，这里只做「打卡即跑」。
function kickAutoRun(root) {
  try {
    const script = join(paths(root).engineDir, 'auto-run.mjs');
    if (!existsSync(script)) return;
    const child = spawn(process.execPath, [script, '--anytime'], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, USERPROFILE: join(root, 'runtime', 'bosshome') },
    });
    child.unref();
  } catch {
    /* 踢不动就算了，任务计划那一轮还在 */
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** 原子写：同目录 tmp + rename，避免面板读到半个 JSON。 */
function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

function normalizeState(raw) {
  const enabled = raw && typeof raw.greetEnabled === 'boolean' ? raw.greetEnabled : false;
  const cap = raw && Number.isFinite(raw.dailyCap) ? Math.max(0, Math.min(200, Math.trunc(raw.dailyCap))) : 30;
  return {
    greetEnabled: enabled,
    dailyCap: cap,
    updatedAt: raw && typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

/** 今天（本机时区）的打招呼战况：只认 sent / unverified 为「已占用额度」。 */
function todayLog(logFile) {
  const today = new Date();
  const key = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const rows = [];
  let text = '';
  try {
    text = readFileSync(logFile, 'utf8');
  } catch {
    return { sent: 0, byJob: {}, recent: [] };
  }
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const day = typeof row.date === 'string' && row.date !== ''
      ? row.date
      : (typeof row.ts === 'string' ? row.ts.slice(0, 10) : '');
    if (day !== key) continue;
    rows.push(row);
  }
  const counted = rows.filter((r) => r.result === 'sent' || r.result === 'unverified');
  const byJob = {};
  for (const row of counted) {
    const job = row.job ?? '（未知岗位）';
    byJob[job] = (byJob[job] ?? 0) + 1;
  }
  const recent = rows.slice(-8).reverse().map((r) => ({
    name: r.name ?? '?',
    job: r.job ?? '?',
    at: r.ts ?? r.at ?? '',
    result: r.result ?? '?',
    verify: r.verify ?? '',
  }));
  return { sent: counted.length, byJob, recent };
}

/** 最近一次筛选快照的概要（只读，缺失就是缺失，不补 0）。 */
function latestScreen(screenDir, liveIds = null) {
  let files = [];
  try {
    files = readdirSync(screenDir).filter((f) => f.endsWith('.json'));
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  files.sort();
  // 一次筛选只覆盖一个岗位，所以「最近一次筛选」要把所有快照按岗位合并，
  // 每个岗位取最新的那一份；只读最后一份文件会让其它岗位凭空消失。
  const byProfile = new Map();
  let at = null;
  for (const file of files) {
    const data = readJson(join(screenDir, file), null);
    if (data === null || !Array.isArray(data.jobs)) continue;
    const stamp = data.at ?? null;
    if (stamp && (at === null || stamp > at)) at = stamp;
    for (const j of data.jobs) {
      if (!j || j.error) continue;
      // 职位库里已经删掉的岗位不该继续出现在「最近一次筛选」里。
      if (liveIds && j.profileId && !liveIds.has(j.profileId)) continue;
      const rows = Array.isArray(j.rows) ? j.rows : [];
      byProfile.set(j.profileId ?? j.job, {
        profileId: j.profileId ?? null,
        job: j.job ?? null,
        total: rows.length,
        greetable: rows.filter((r) => r.verdict === 'greet').length,
      });
    }
  }
  return { file: `${files.length} 份快照`, at, jobs: [...byProfile.values()] };
}

function buildState(root) {
  try {
    ensureWorkspace(root);
  } catch (err) {
    console.warn('[recruit-console] 工作区初始化失败：', String((err && err.message) ?? err));
  }
  const p = paths(root);
  const state = normalizeState(readJson(p.state, null));
  const profiles = readJson(p.profiles, { profiles: [] });
  const log = todayLog(p.greetLog);
  return {
    ok: true,
    root,
    state,
    profiles: Array.isArray(profiles.profiles) ? profiles.profiles : [],
    today: {
      sent: log.sent, byJob: log.byJob, cap: state.dailyCap, remaining: Math.max(0, state.dailyCap - log.sent),
      cost: summarizeTodayCost(root),
    },
    recent: log.recent,
    lastScreen: latestScreen(p.screenDir, new Set((Array.isArray(profiles.profiles) ? profiles.profiles : []).map((x) => x.id))),
    autoRun: readJson(p.autoRunLast, null),
    paths: { state: p.state, profiles: p.profiles, log: p.greetLog },
  };
}

/** 岗位标准：六项都要有人填，缺一项就拒绝保存——空标准等于没有标准。 */
function normalizeStandard(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('standard 需要对象');
  const out = {};
  const missing = [];
  for (const field of STANDARD_FIELDS) {
    out[field] = String(value[field] ?? '').trim().slice(0, 4000);
    if (out[field] === '') missing.push(field);
  }
  if (missing.length > 0) throw new Error(`岗位标准六项都必须填写，缺：${missing.join(' / ')}`);
  return out;
}

/** 只覆盖白名单字段；数字字段做范围收敛，数组字段去空。 */
function applyPatch(profile, patch) {
  const next = { ...profile };
  for (const field of PROFILE_FIELDS) {
    if (!(field in patch)) continue;
    const value = patch[field];
    if (NUMBER_FIELDS.has(field)) {
      if (value === null) { delete next[field]; continue; }
      const n = Number(value);
      if (!Number.isFinite(n)) throw new Error(`字段 ${field} 需要数字`);
      next[field] = Math.max(0, Math.trunc(n));
      continue;
    }
    if (field === 'enabled' || field === 'categoryRequired' || field === 'ageMaxInclusive') {
      next[field] = value === true;
      continue;
    }
    if (field === 'required') {
      if (!Array.isArray(value)) throw new Error('required 需要数组');
      next.required = value
        .map((group) => ({
          name: String((group && group.name) ?? '').slice(0, 20),
          words: Array.isArray(group && group.words)
            ? group.words.map((w) => String(w).trim()).filter((w) => w !== '').slice(0, 40)
            : [],
        }))
        .filter((group) => group.name !== '' && group.words.length > 0);
      continue;
    }
    if (field === 'standard') {
      next.standard = normalizeStandard(value);
      continue;
    }
    if (field === 'categoryWords' || field === 'tenureExceptions') {
      if (!Array.isArray(value)) throw new Error(`${field} 需要数组`);
      next[field] = value.map((w) => String(w).trim()).filter((w) => w !== '');
      continue;
    }
    next[field] = String(value ?? '').slice(0, 200);
  }
  return next;
}

/** 新岗位的默认骨架：先禁用，等用户把「线上岗位名」填准再打开，避免空规则误伤。 */
function blankProfile(id) {
  return {
    id,
    jobKeyword: '',
    title: '新岗位',
    city: '',
    degreeMin: '大专',
    minYears: 3,
    yearsGrace: 1,
    salaryMaxK: 25,
    required: [],
    standard: { jobName: '', duties: '', competencies: '', check1: '', check2: '', check3: '' },
    categoryWords: [],
    categoryLabel: '',
    categoryRequired: false,
    gmvMinWan: 0,
    teamMin: 0,
    tenureExceptions: [],
    dailyCap: 30,
    enabled: false,
    note: '',
  };
}

/** 从中文/英文标题里凑一个稳定的 slug；凑不出来就用 job-<时间戳>。 */
function makeId(seed, taken) {
  const ascii = String(seed ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  let base = ascii !== '' ? ascii.slice(0, 32) : `job-${Date.now().toString(36)}`;
  if (taken.has(base)) {
    let n = 2;
    while (taken.has(`${base}-${n}`)) n += 1;
    base = `${base}-${n}`;
  }
  return base;
}

function isLoopback(req) {  const address = (req && req.socket && req.socket.remoteAddress) || '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address === '';
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolvePromise) => {
    let size = 0;
    const chunks = [];
    let done = false;
    const finish = (value) => { if (!done) { done = true; resolvePromise(value); } };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) { req.destroy(); finish(null); return; }
      chunks.push(chunk);
    });
    req.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => finish(null));
  });
}

/** 把 web 端口写给脚本侧（DSH web 端口是随机的，脚本无法从配置里猜到）。 */
function writePortFile(root, port) {
  try {
    if (!port) return;
    const file = join(root, 'runtime', 'recruit-console.port');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, String(port), 'utf8');
  } catch { /* 端口文件只是加速发现，写不了不影响面板 */ }
}

const JUDGE_SYSTEM = [
  '你是 BOSS 直聘简历筛选器。只依据简历原文判定，不脑补、不讨好。',
  '严格按 CHECK 1 → CHECK 2 → CHECK 3 的顺序执行，序贯一票否决：前一关不通过，后面的关卡不再给通过结论。',
  '每个通过的关卡必须给出简历原文中的证据（照抄一小段，不得改写）；简历里找不到证据就判不通过。',
  '只输出一个 JSON 对象，不要 markdown 代码块，不要解释文字。',
].join('\n');

function judgePrompt(standard, resumeText) {
  return [
    '【岗位名称】', standard.jobName,
    '【核心岗位职责】', standard.duties,
    '【核心能力】', standard.competencies,
    '',
    '【CHECK 1：核心硬性资格（一票否决项）】', standard.check1,
    '【CHECK 2：核心行业与职能验证（关键否决项）】', standard.check2,
    '【CHECK 3：核心业务能力验证（关键否决项）】', standard.check3,
    '',
    '【判定逻辑】按 CHECK 1 → CHECK 2 → CHECK 3 顺序逐关判定；任何一关不满足即整体不达标，未通过项记为该关编号。',
    '',
    '【候选人简历全文（OCR，可能有个别错字）】',
    resumeText,
    '',
    '【输出格式】',
    '{"checks":[{"index":1,"pass":true,"evidence":"简历原文引用","reason":"简短说明"},{"index":2,"pass":true,"evidence":"...","reason":"..."},{"index":3,"pass":true,"evidence":"...","reason":"..."}],"summary":"一句话结论"}',
    'pass 只能是 true 或 false；不通过的关卡 evidence 写“简历未体现”并说明缺什么。',
  ].join('\n');
}

function extractJson(text) {
  const raw = String(text ?? '').replace(/```(?:json)?/gi, '').trim();
  const start = raw.indexOf('{');
  if (start < 0) throw new Error('模型输出里没有 JSON');
  // 按括号配对截第一个完整对象：模型常在 JSON 后面补解释，里面还带 }。
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return JSON.parse(raw.slice(start, i + 1));
    }
  }
  throw new Error('模型输出的 JSON 不完整');
}

function normalizeVerdict(parsed) {
  const list = Array.isArray(parsed && parsed.checks) ? parsed.checks : [];
  const checks = [1, 2, 3].map((index) => {
    const hit = list.find((c) => Number(c && c.index) === index) || {};
    return {
      index,
      pass: hit.pass === true,
      evidence: String(hit.evidence ?? '').slice(0, 400),
      reason: String(hit.reason ?? '').slice(0, 400),
    };
  });
  const firstFail = checks.find((c) => !c.pass);
  return {
    pass: !firstFail,
    failedCheck: firstFail ? firstFail.index : null,
    checks,
    summary: String((parsed && parsed.summary) ?? '').slice(0, 500),
  };
}

async function callModel(ctx, prompt, signal, meta = {}) {
  const selection = ctx.agentDefaultModel?.currentSelection?.() ?? {};
  const override = (process.env.RECRUIT_JUDGE_MODEL || '').trim();
  const route = { provider: selection.provider, model: selection.model };
  if (override !== '') {
    const [provider, ...rest] = override.split('/');
    route.provider = provider;
    route.model = rest.join('/') || selection.model;
  }
  if (!route.provider || !route.model) throw new Error('拿不到可用模型：agentDefaultModel 没有选择');
  const prepared = await ctx.llm.prepareCall(route, signal);
  let text = '';
  const ledgerRoot = typeof meta.root === 'string' && meta.root !== '' ? meta.root : defaultRoot();
  let recorded = false;
  // 成本账是旁路：账本写失败只告警，绝不让它把已经完成的判定变成失败重试。
  const remember = (usage, error) => {
    if (recorded) return;
    recorded = true;
    try {
      recordModelCall(ledgerRoot, {
        provider: route.provider,
        model: route.model,
        usage,
        error,
        source: meta.source ?? 'unknown',
        profileId: meta.profileId ?? null,
        attempt: meta.attempt ?? 1,
      });
    } catch (err) {
      console.warn('[recruit-console] 成本账本写入失败：', String((err && err.message) ?? err));
    }
  };
  let failure = null;
  try {
    const stream = prepared.stream({
      ...prepared.config,
      system: JUDGE_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal,
    });
    for await (const chunk of stream) {
      if (chunk && chunk.type === 'text-delta') text += chunk.text ?? '';
      else if (chunk && chunk.type === 'block-end' && chunk.block?.type === 'text') text += chunk.block.text ?? '';
      // 适配器在流末尾报一次 usage（四桶 token 均为真实值）；拿到即落账，后面即使抛错也不丢。
      else if (chunk && chunk.type === 'usage' && chunk.usage) remember(chunk.usage);
    }
  } catch (err) {
    failure = err;
    throw err;
  } finally {
    if (!recorded) remember(null, failure ? String((failure && failure.message) ?? failure) : '模型流没有回报 usage');
  }
  return { text, model: `${route.provider}/${route.model}` };
}

function apply(ctx, config = {}) {
  const root = resolveRoot(config);
  try {
    ensureWorkspace(root);
  } catch (err) {
    console.warn(`[recruit-console] 工作区初始化失败（${root}）：${String((err && err.message) ?? err)}`);
  }
  // 成本计量启用时刻只记一次：用来在面板上如实标出「启用之前」的判定没有用量、未计入金额。
  try {
    initMetering(root);
  } catch (err) {
    console.warn('[recruit-console] 成本账本初始化失败：', String((err && err.message) ?? err));
  }

  // 端口要反复写：插件先挂载、web 后 listen，早期一次调用拿到的是 undefined。
  ctx.effect(() => {
    const tick = () => writePortFile(root, ctx.webServer.port);
    tick();
    const timer = setInterval(tick, 5000);
    return () => clearInterval(timer);
  }, 'recruit-console: port file');

  const guard = (handler) => async (req, res) => {
    try {
      if (!isLoopback(req)) { sendJson(res, 403, { ok: false, error: 'loopback-only' }); return; }
      await handler(req, res);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String((err && err.message) ?? err).slice(0, 300) });
    }
  };

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: STATE_PATH,
    handler: guard(async (req, res) => {
      if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
      sendJson(res, 200, buildState(root));
    }),
  }), 'recruit-console: state route');

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SWITCH_PATH,
    handler: guard(async (req, res) => {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
      const body = await readBody(req);
      if (body === null) { sendJson(res, 413, { ok: false, error: 'body-too-large' }); return; }
      let patch;
      try {
        patch = JSON.parse(body || '{}');
      } catch {
        throw new Error('请求体不是 JSON');
      }
      const p = paths(root);
      const current = normalizeState(readJson(p.state, null));
      const next = { ...current };
      if (typeof patch.greetEnabled === 'boolean') next.greetEnabled = patch.greetEnabled;
      if (patch.dailyCap !== undefined) {
        const cap = Number(patch.dailyCap);
        if (!Number.isFinite(cap) || cap < 0 || cap > 200) throw new Error('dailyCap 需要在 0–200 之间');
        next.dailyCap = Math.trunc(cap);
      }
      next.updatedAt = new Date().toISOString();
      writeJson(p.state, next);
      // 打开开关就立刻跑一轮：这是「按钮打卡就自动跑」的即时部分，
      // 后续节奏由 Windows 任务计划 RecruitAutoGreet 每 30 分钟补。
      if (next.greetEnabled && patch.greetEnabled === true) kickAutoRun(root);
      sendJson(res, 200, { ok: true, state: next });
    }),
  }), 'recruit-console: switch route');

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PROFILE_PATH,
    handler: guard(async (req, res) => {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
      const body = await readBody(req);
      if (body === null) { sendJson(res, 413, { ok: false, error: 'body-too-large' }); return; }
      let payload;
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        throw new Error('请求体不是 JSON');
      }
      const p = paths(root);
      const doc = readJson(p.profiles, { profiles: [] });
      const list = Array.isArray(doc.profiles) ? doc.profiles : [];
      const id = String(payload.id ?? '');
      const index = list.findIndex((row) => row && row.id === id);
      if (index < 0) throw new Error(`职位库没有 id=${id}`);
      const next = applyPatch(list[index], payload.patch ?? {});
      if (next.id !== id) throw new Error('id 不允许修改');
      // 兜底：无论本次改的是哪个字段，最终落盘的岗位必须六项标准齐全，否则一律拒绝保存。
      const miss = STANDARD_FIELDS.filter((f) => String(next.standard?.[f] ?? '').trim() === '');
      if (miss.length > 0) throw new Error(`岗位标准六项都必须人工填写，缺：${miss.join(' / ')}；没填全不能保存`);
      list[index] = next;
      writeJson(p.profiles, { ...doc, profiles: list, updatedAt: new Date().toISOString() });
      sendJson(res, 200, { ok: true, profile: next });
    }),
  }), 'recruit-console: profile route');

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PROFILE_CREATE_PATH,
    handler: guard(async (req, res) => {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
      const body = await readBody(req);
      if (body === null) { sendJson(res, 413, { ok: false, error: 'body-too-large' }); return; }
      let payload;
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        throw new Error('请求体不是 JSON');
      }
      const p = paths(root);
      const doc = readJson(p.profiles, { profiles: [] });
      const list = Array.isArray(doc.profiles) ? doc.profiles : [];
      const taken = new Set(list.map((row) => row && row.id).filter(Boolean));
      const hint = payload && typeof payload.seed === 'string' ? payload.seed : '';
      const id = makeId(hint, taken);
      const draft = blankProfile(id);
      const next = payload && payload.patch ? applyPatch(draft, payload.patch) : draft;
      next.id = id;
      if (next.enabled === true) {
        const miss = STANDARD_FIELDS.filter((f) => String(next.standard?.[f] ?? '').trim() === '');
        if (miss.length > 0) throw new Error(`六项标准没填全不能开启「参与筛选」，缺：${miss.join(' / ')}`);
      }
      list.push(next);
      writeJson(p.profiles, { ...doc, profiles: list, updatedAt: new Date().toISOString() });
      sendJson(res, 200, { ok: true, profile: next, profiles: list });
    }),
  }), 'recruit-console: profile-create route');

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PROFILE_DELETE_PATH,
    handler: guard(async (req, res) => {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
      const body = await readBody(req);
      if (body === null) { sendJson(res, 413, { ok: false, error: 'body-too-large' }); return; }
      let payload;
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        throw new Error('请求体不是 JSON');
      }
      const id = String(payload.id ?? '');
      if (id === '') throw new Error('缺少 id');
      const p = paths(root);
      const doc = readJson(p.profiles, { profiles: [] });
      const list = Array.isArray(doc.profiles) ? doc.profiles : [];
      const next = list.filter((row) => row && row.id !== id);
      if (next.length === list.length) throw new Error(`职位库没有 id=${id}`);
      writeJson(p.profiles, { ...doc, profiles: next, updatedAt: new Date().toISOString() });
      sendJson(res, 200, { ok: true, profiles: next });
    }),
  }), 'recruit-console: profile-delete route');

  /** 判定入口：宿主半独占模型路由（deepseek-account），脚本侧不碰凭证。 */
  async function judgeOnce(ctx, profileId, resumeText, meta = {}) {
    const p = paths(root);
    const doc = readJson(p.profiles, { profiles: [] });
    const profile = (Array.isArray(doc.profiles) ? doc.profiles : []).find((row) => row && row.id === profileId);
    if (!profile) throw new Error(`职位库没有 id=${profileId}`);
    const standard = normalizeStandard(profile.standard);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('模型判定超时（180s）')), 180000);
    try {
      const prompt = judgePrompt(standard, resumeText);
      let result;
      try {
        const first = await callModel(ctx, prompt, controller.signal, { root, source: meta.source, profileId, attempt: 1 });
        result = normalizeVerdict(extractJson(first.text));
        result.model = first.model;
      } catch (err) {
        if (controller.signal.aborted) throw err;
        const retry = await callModel(ctx, `${prompt}\n\n重要：上一次输出不是合法 JSON。这次只输出 JSON 对象。`, controller.signal, { root, source: meta.source, profileId, attempt: 2 });
        result = normalizeVerdict(extractJson(retry.text));
        result.model = retry.model;
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  // HTTP 路由：面板同源调用方便；外部脚本走 http 时也兼容。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: JUDGE_PATH,
    handler: guard(async (req, res) => {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
      const body = await readBody(req);
      if (body === null) { sendJson(res, 413, { ok: false, error: 'body-too-large' }); return; }
      let payload;
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        throw new Error('请求体不是 JSON');
      }
      const profileId = String(payload.profileId ?? '');
      const resumeText = String(payload.resumeText ?? '').trim();
      if (resumeText.length < 30) throw new Error('简历文字太短，先确认截图/OCR 成功');
      const result = await judgeOnce(ctx, profileId, resumeText, { source: 'http' });
      sendJson(res, 200, { ok: true, ...result });
    }),
  }), 'recruit-console: judge route');

  // 文件队列：外部脚本与宿主半不同进程，HTTP 对外不一定可达，用目录当邮箱。
  ctx.effect(() => {
    const dir = join(root, 'runtime', 'judge-queue');
    const outDir = join(dir, 'out');
    mkdirSync(outDir, { recursive: true });
    const busy = new Set();
    const tick = async () => {
      let names = [];
      try { names = readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return; }
      for (const name of names) {
        if (busy.has(name)) continue;
        busy.add(name);
        const id = name.slice(0, -5);
        const outPath = join(outDir, `${id}.json`);
        try {
          const job = JSON.parse(readFileSync(join(dir, name), 'utf8'));
          const result = await judgeOnce(ctx, String(job.profileId ?? ''), String(job.resumeText ?? '').trim(), { source: 'queue' });
          writeFileSync(outPath, JSON.stringify({ ok: true, id, ...result }, null, 2), 'utf8');
        } catch (err) {
          try { writeFileSync(outPath, JSON.stringify({ ok: false, id, error: String(err?.message ?? err) }, null, 2), 'utf8'); } catch { /* 结果盘写不了就没有别的通道 */ }
        } finally {
          try { unlinkSync(join(dir, name)); } catch { /* 已被清掉 */ }
          busy.delete(name);
        }
      }
    };
    const timer = setInterval(tick, 2000);
    tick();
    return () => clearInterval(timer);
  }, 'recruit-console: judge queue');
}

export { apply, name, inject };
