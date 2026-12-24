/**
 * recruit-console 成本账本：把每次筛选判定真实消耗的 token 记成可核对的本地账。
 *
 * 为什么插件自己记：判定走 ctx.llm.prepareCall 直连模型路由，不产生 DSH 会话事件，
 * 所以 @deepseek-ai/dsh-usage 的全站台账看不到这些调用。用量来自模型流末尾的
 * { type: 'usage', usage } 分片；金额按 DeepSeek 官方公布的峰谷价目表（CNY / 百万 tokens）估算。
 *
 * 落盘：runtime/cost-ledger/<本机日期>.jsonl（一次模型调用一行，append-only）
 *       runtime/cost-ledger/meta.json（计量启用时刻，用来如实标出启用前未计量的判定）
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const LEDGER_DIR = ['runtime', 'cost-ledger'];
const BEIJING_OFFSET_MS = 8 * 3_600_000;
// 北京时间工作日的高峰时段（分钟，左闭右开）；其余为空闲。
const PEAK_WINDOWS = [[9 * 60, 12 * 60], [14 * 60, 18 * 60]];

// 与公开的 dsh-usage 价目表同口径（2026-12 官方价目，CNY / 百万 tokens）。
const FLASH_PRICE = {
  cacheHit: { offPeak: 0.02, peak: 0.04 },
  inputMiss: { offPeak: 1.0, peak: 2.0 },
  output: { offPeak: 4.0, peak: 8.0 },
};
const PRO_PRICE = {
  cacheHit: { offPeak: 0.15, peak: 0.30 },
  inputMiss: { offPeak: 4.5, peak: 9.0 },
  output: { offPeak: 13.5, peak: 27.0 },
};
const V4_PRO_FOLDED_INTO_FLASH_AT_MS = Date.UTC(2026, 8, 14, 4, 0);
const OFFICIAL_PROVIDERS = new Set(['deepseek', 'deepseek-official', 'deepseek-account']);
// 国务院公布的 2026 年法定节假日（调休上班日仍按工作日计价）。表外年份与 dsh-usage 一样不猜。
const HOLIDAYS_2026 = new Set([
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07',
]);

function ledgerDir(root) {
  return join(root, ...LEDGER_DIR);
}

function pad(n) {
  return String(n).padStart(2, '0');
}

/** 本机日期 YYYY-MM-DD：面板的「今日」与账本分日都用它。 */
export function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function beijingDate(ms) {
  const d = new Date(ms + BEIJING_OFFSET_MS);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** 某一时刻属于高峰还是空闲（北京时间 fixed UTC+8）。 */
export function deepseekPeriodAt(ms) {
  const shifted = new Date(ms + BEIJING_OFFSET_MS);
  const weekday = shifted.getUTCDay();
  const date = beijingDate(ms);
  const isWorkday = weekday >= 1 && weekday <= 5 && !(date.startsWith('2026-') && HOLIDAYS_2026.has(date));
  const minute = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  const peak = isWorkday && PEAK_WINDOWS.some(([from, to]) => minute >= from && minute < to);
  return peak ? 'peak' : 'offPeak';
}

/** 返回 { price, period }；非官方路由或未知模型返回 null（金额记为未知，不按 0 或 flash 乱套）。 */
export function priceAt(provider, model, atMs) {
  if (!OFFICIAL_PROVIDERS.has(String(provider ?? ''))) return null;
  const id = String(model ?? '').toLowerCase();
  let price = null;
  if (id.includes('v4-pro')) {
    price = atMs < V4_PRO_FOLDED_INTO_FLASH_AT_MS ? PRO_PRICE : FLASH_PRICE;
  } else if (id.includes('flash')) {
    price = FLASH_PRICE;
  }
  if (!price) return null;
  return { price, period: deepseekPeriodAt(atMs) };
}

/** 只保留模型自报的用量字段；缺失/非法一律 0，不推算。 */
export function normalizeUsage(raw) {
  const n = (v) => (Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0);
  return {
    inputTokens: n(raw?.inputTokens),
    cacheReadTokens: n(raw?.cacheReadTokens),
    cacheWriteTokens: n(raw?.cacheWriteTokens),
    outputTokens: n(raw?.outputTokens),
  };
}

/**
 * 官方口径：inputTokens 是非缓存输入，cacheRead/cacheWrite 是另外两桶，三桶互斥；
 * 非缓存输入 + 缓存写入按 inputMiss 计价，缓存读取按 cacheHit，输出按 output。
 */
export function estimateCostCny(provider, model, usage, atMs) {
  const priced = priceAt(provider, model, atMs);
  if (!priced) return null;
  const { price, period } = priced;
  const spend = (
    usage.cacheReadTokens * price.cacheHit[period]
    + (usage.inputTokens + usage.cacheWriteTokens) * price.inputMiss[period]
    + usage.outputTokens * price.output[period]
  ) / 1_000_000;
  return { costCny: Math.round(spend * 1e6) / 1e6, period };
}

function readMeta(root) {
  try {
    const raw = JSON.parse(readFileSync(join(ledgerDir(root), 'meta.json'), 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

/** 首次启用计量时调用一次；已存在则保留最早的时刻。 */
export function initMetering(root, sinceIso = new Date().toISOString()) {
  const file = join(ledgerDir(root), 'meta.json');
  const existing = readMeta(root);
  if (existing && typeof existing.meteringSince === 'string') return existing;
  mkdirSync(dirname(file), { recursive: true });
  const meta = { meteringSince: sinceIso, priceBasis: 'DeepSeek 官方峰谷价目表估算（CNY，非账单）' };
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
  return meta;
}

/**
 * 记录一次模型调用。有 usage 即计量；没有 usage 也留一行 status=no-usage，
 * 让面板能如实说「有调用没拿到用量」，而不是把未计量混成 ¥0。
 */
export function recordModelCall(root, input = {}) {
  const atMs = Number.isFinite(input.atMs) ? input.atMs : Date.now();
  const provider = String(input.provider ?? '');
  const model = String(input.model ?? '');
  const base = {
    at: new Date(atMs).toISOString(),
    day: dayKey(atMs),
    kind: 'llm-call',
    provider,
    model,
    source: String(input.source ?? 'unknown').slice(0, 40),
    profileId: input.profileId === undefined || input.profileId === null ? null : String(input.profileId).slice(0, 80),
    attempt: Number.isFinite(input.attempt) ? Math.trunc(input.attempt) : 1,
  };
  let row;
  if (!input.usage) {
    row = { ...base, status: 'no-usage' };
    if (input.error) row.error = String(input.error).slice(0, 240);
  } else {
    const usage = normalizeUsage(input.usage);
    const estimate = estimateCostCny(provider, model, usage, atMs);
    row = {
      ...base,
      status: 'metered',
      usage,
      costCny: estimate ? estimate.costCny : null,
      period: estimate ? estimate.period : null,
    };
  }
  const dir = ledgerDir(root);
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, `${base.day}.jsonl`), `${JSON.stringify(row)}\n`, 'utf8');
  return row;
}

/** 启用计量之前（今天）已经写进判定缓存的成功判定条数：这些调用无 token 记录，只能明示未计入。 */
function preMeteringJudgments(root, nowMs, sinceMs) {
  const startOfDay = new Date(nowMs);
  startOfDay.setHours(0, 0, 0, 0);
  const fromMs = startOfDay.getTime();
  let cache;
  try {
    cache = JSON.parse(readFileSync(join(root, 'runtime', 'screen', 'judge-cache.json'), 'utf8'));
  } catch {
    return 0;
  }
  let count = 0;
  for (const bucket of Object.values(cache ?? {})) {
    if (!bucket || typeof bucket !== 'object') continue;
    for (const entry of Object.values(bucket)) {
      const at = Date.parse(entry?.at ?? '');
      if (Number.isFinite(at) && at >= fromMs && at < sinceMs) count += 1;
    }
  }
  return count;
}

function readTodayRows(root, day) {
  const file = join(ledgerDir(root), `${day}.jsonl`);
  if (!existsSync(file)) return [];
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const row = JSON.parse(line);
      if (row && row.kind === 'llm-call' && row.day === day) rows.push(row);
    } catch { /* 半行/坏行不计入，不猜金额 */ }
  }
  return rows;
}

/** 面板用：今日（本机时区）的真实已计量花费汇总。 */
export function summarizeTodayCost(root, { nowMs = Date.now() } = {}) {
  const day = dayKey(nowMs);
  const rows = readTodayRows(root, day);
  const meta = readMeta(root);
  const sinceMs = meta && typeof meta.meteringSince === 'string' ? Date.parse(meta.meteringSince) : NaN;
  const summary = {
    day,
    currency: 'CNY',
    estimated: true,
    totalCny: 0,
    modelCalls: 0,
    meteredCalls: 0,
    pricedCalls: 0,
    unpricedCalls: 0,
    noUsageCalls: 0,
    peakCalls: 0,
    offPeakCalls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    meteringSince: Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : null,
    earlierUnmetered: 0,
  };
  let total = 0;
  for (const row of rows) {
    summary.modelCalls += 1;
    if (row.status === 'no-usage') {
      summary.noUsageCalls += 1;
      continue;
    }
    if (row.status !== 'metered') continue;
    summary.meteredCalls += 1;
    const u = row.usage ?? {};
    for (const key of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens']) {
      const value = u[key];
      if (Number.isFinite(value) && value > 0) summary[key] += value;
    }
    if (row.period === 'peak') summary.peakCalls += 1;
    else if (row.period === 'offPeak') summary.offPeakCalls += 1;
    if (Number.isFinite(row.costCny) && row.costCny >= 0) {
      summary.pricedCalls += 1;
      total += row.costCny;
    } else {
      summary.unpricedCalls += 1;
    }
  }
  summary.totalCny = Math.round(total * 1e6) / 1e6;
  if (Number.isFinite(sinceMs)) summary.earlierUnmetered = preMeteringJudgments(root, nowMs, sinceMs);
  return summary;
}
