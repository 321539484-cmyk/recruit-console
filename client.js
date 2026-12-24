;(() => {
/**
 * recruit-console —— 浏览器半（web shell）。
 *
 * 一个页面，两个事实源：
 *   1. 闸门（greetEnabled / dailyCap）→ <root>/<agint|engine>/state.json
 *   2. 岗位库规则（profiles）        → <root>/<agint|engine>/profiles.json
 *
 * 页面本身不执行任何招聘动作：它只把「机器执行时会读到的真值」画出来、
 * 改掉、写回去。引擎脚本（screen.mjs、greet.mjs）在动手前读同一份文件。
 *
 * 约定（ui-plugin.md）：
 *   - 不 import Harness 的 client 包，控件自己写；
 *   - 样式只用 --dsw-* token，全部带 fallback，暗色主题跟随宿主；
 *   - 路由用相对路径（外壳是 <base href="./">，绝对路径会逃出子路径部署）。
 */

const PANEL_ID = 'recruit-console';
const PANEL_ORDER = 45;
// 构建标记：改动客户端后只看右上角这串，就能判断当前页面跑的是不是最新代码。
const BUILD = 'v7';
const API_BASE = 'plugins/recruit-console/api';

const CSS = `
.rc-root { box-sizing: border-box; height: 100%; overflow-y: auto; overscroll-behavior: contain; padding: 20px 24px 48px; max-width: 1180px; color: var(--dsw-text, #1f2329); font: 13px/1.55 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }
.rc-head { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; margin-bottom: 4px; }
.rc-title { font-size: 20px; font-weight: 650; letter-spacing: .2px; }
.rc-sub { color: var(--dsw-text-secondary, #6b7280); font-size: 12px; }
.rc-banner { margin: 14px 0; padding: 10px 12px; border-radius: 8px; background: var(--dsw-danger-bg, #fdecec); color: var(--dsw-danger, #b42318); font-size: 12px; }
.rc-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin: 16px 0 8px; }
.rc-card { border: 1px solid var(--dsw-border, #e5e7eb); border-radius: 10px; background: var(--dsw-surface, #fff); padding: 12px 14px; }
.rc-card h3 { margin: 0 0 8px; font-size: 12px; font-weight: 600; color: var(--dsw-text-secondary, #6b7280); letter-spacing: .4px; text-transform: uppercase; }
.rc-big { font-size: 22px; font-weight: 650; font-variant-numeric: tabular-nums; }
.rc-muted { color: var(--dsw-text-secondary, #6b7280); font-size: 12px; }
.rc-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--dsw-border-subtle, #f0f1f3); }
.rc-row:last-child { border-bottom: 0; }
.rc-switch { position: relative; width: 46px; height: 26px; border-radius: 999px; border: 1px solid var(--dsw-border, #d1d5db); background: var(--dsw-fill-weak, #e9ebef); cursor: pointer; transition: background .16s ease, border-color .16s ease; flex: none; }
.rc-switch:focus-visible { outline: 2px solid var(--dsw-accent, #2f6feb); outline-offset: 2px; }
.rc-switch[aria-checked="true"] { background: var(--dsw-accent, #2f6feb); border-color: var(--dsw-accent, #2f6feb); }
.rc-switch span { position: absolute; top: 2px; left: 2px; width: 20px; height: 20px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,.25); transition: transform .16s ease; }
.rc-switch[aria-checked="true"] span { transform: translateX(20px); }
.rc-section { margin-top: 26px; }
.rc-section > h2 { font-size: 14px; font-weight: 650; margin: 0 0 10px; display: flex; align-items: center; gap: 8px; }
.rc-pill { display: inline-flex; align-items: center; height: 20px; padding: 0 8px; border-radius: 999px; font-size: 11px; background: var(--dsw-fill-weak, #eef0f3); color: var(--dsw-text-secondary, #4b5563); }
.rc-pill.on { background: var(--dsw-success-bg, #e8f5ec); color: var(--dsw-success, #1a7f37); }
.rc-pill.off { background: var(--dsw-danger-bg, #fdecec); color: var(--dsw-danger, #b42318); }
.rc-profile { border: 1px solid var(--dsw-border, #e5e7eb); border-radius: 10px; background: var(--dsw-surface, #fff); margin-bottom: 12px; overflow: hidden; }
.rc-profile > header { display: flex; align-items: center; gap: 10px; padding: 10px 14px; background: var(--dsw-fill-weak, #f7f8fa); border-bottom: 1px solid var(--dsw-border, #e5e7eb); }
.rc-profile > header strong { font-size: 13px; }
.rc-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px 14px; padding: 12px 14px 4px; }
.rc-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.rc-field > label { font-size: 11px; color: var(--dsw-text-secondary, #6b7280); }
.rc-field input, .rc-field textarea { width: 100%; box-sizing: border-box; font: inherit; font-size: 12px; color: inherit; background: var(--dsw-input-bg, #fff); border: 1px solid var(--dsw-border, #d6dae0); border-radius: 6px; padding: 5px 7px; }
.rc-field textarea { min-height: 62px; resize: vertical; line-height: 1.5; font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; }
.rc-field input:focus, .rc-field textarea:focus { outline: none; border-color: var(--dsw-accent, #2f6feb); }
.rc-field.wide { grid-column: 1 / -1; }
.rc-foot { display: flex; align-items: center; justify-content: flex-end; gap: 10px; padding: 10px 14px 12px; }
.rc-btn { font: inherit; font-size: 12px; padding: 5px 12px; border-radius: 6px; border: 1px solid var(--dsw-border, #d6dae0); background: var(--dsw-surface, #fff); color: inherit; cursor: pointer; }
.rc-btn:hover { background: var(--dsw-fill-weak, #f3f4f6); }
.rc-btn.primary { background: var(--dsw-accent, #2f6feb); border-color: var(--dsw-accent, #2f6feb); color: #fff; }
.rc-btn.primary:disabled { opacity: .55; cursor: default; }
.rc-btn.danger { color: var(--dsw-danger, #b42318); border-color: var(--dsw-danger-border, #f3c7c3); }
.rc-btn.danger:hover { background: var(--dsw-danger-bg, #fdecec); }
.rc-count { font-size: 11px; color: var(--dsw-text-secondary, #6b7280); }
.rc-note { font-size: 11px; color: var(--dsw-text-secondary, #6b7280); }
.rc-warn { font-size: 11px; line-height: 1.5; color: #b45309; background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px; padding: 6px 8px; margin-top: 4px; }
.rc-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.rc-table th, .rc-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--dsw-border-subtle, #f0f1f3); white-space: nowrap; }
.rc-table th { color: var(--dsw-text-secondary, #6b7280); font-weight: 500; }
.rc-empty { padding: 14px; color: var(--dsw-text-secondary, #6b7280); font-size: 12px; }
`;

function PanelIcon({ size = 18 }) {
  const s = size;
  return window.React.createElement('svg', {
    width: s, height: s, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true, style: { display: 'block' },
  },
    window.React.createElement('path', { d: 'M2.5 3.5h11v7.2H8l-3 2.6v-2.6H2.5z' }),
    window.React.createElement('path', { d: 'M5.2 6.4h5.6M5.2 8.4h3.4' }),
  );
}

function api(path) {
  return fetch(`${API_BASE}/${path}`, { headers: { accept: 'application/json' } }).then(async (res) => {
    const body = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || !body.ok) throw new Error(body.error || `HTTP ${res.status}`);
    return body;
  });
}

function post(path, payload) {
  return fetch(`${API_BASE}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }).then(async (res) => {
    const body = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || !body.ok) throw new Error(body.error || `HTTP ${res.status}`);
    return body;
  });
}

/** 关键词组 → 可编辑文本：一行一组，`组名: 词1/词2`。 */
function groupsToText(groups) {
  if (!Array.isArray(groups)) return '';
  return groups.map((g) => `${g.name ?? ''}: ${(g.words ?? []).join('/')}`).join('\n');
}

/** 磁盘里的字段可能是数组、字符串或缺失，统一成字符串数组。 */
function asList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return String(value ?? '').split(/[\/、,，;；\s]+/).map((v) => v.trim()).filter(Boolean);
}

function textToGroups(text) {  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const raw = line.trim();
    if (raw === '') continue;
    const cut = raw.search(/[:：]/);
    const name = cut >= 0 ? raw.slice(0, cut).trim() : '关键词';
    const rest = cut >= 0 ? raw.slice(cut + 1) : raw;
    const words = rest.split(/[\/、,，;；\s]+/).map((w) => w.trim()).filter((w) => w !== '');
    if (words.length > 0) out.push({ name, words });
  }
  return out;
}

function useConsole() {
  const React = window.React;
  const [data, setData] = React.useState(null);
  const [error, setError] = React.useState('');
  const [drafts, setDrafts] = React.useState({});
  const [saving, setSaving] = React.useState('');
  const [savedAt, setSavedAt] = React.useState('');
  const [savedById, setSavedById] = React.useState({});
  const [busy, setBusy] = React.useState(false);

  const load = React.useCallback(async () => {
    try {
      const next = await api('state');
      setData(next);
      setError('');
      setDrafts((prev) => {
        const merged = {};
        for (const profile of next.profiles) {
          merged[profile.id] = prev[profile.id] ?? {
            ...profile,
            _groups: groupsToText(profile.required),
          };
        }
        return merged;
      });
    } catch (err) {
      setError(String(err.message ?? err));
    }
  }, []);

  React.useEffect(() => {
    load();
    const timer = setInterval(load, 20000);
    return () => clearInterval(timer);
  }, [load]);

  const saveSwitch = async (patch) => {
    setBusy(true);
    try {
      const res = await post('switch', patch);
      setData((prev) => (prev ? { ...prev, state: res.state, today: { ...prev.today, cap: res.state.dailyCap, remaining: Math.max(0, res.state.dailyCap - prev.today.sent) } } : prev));
      setSavedAt(new Date().toLocaleTimeString());
      setError('');
    } catch (err) {
      setError(String(err.message ?? err));
    } finally {
      setBusy(false);
    }
  };

  const saveProfile = async (id) => {
    const draft = drafts[id];
    if (!draft) return;
    setSaving(id);
    try {
      const patch = {
        jobKeyword: draft.jobKeyword, title: draft.title, city: draft.city,
        dailyCap: draft.dailyCap,
        standard: draft.standard ?? {},
        enabled: draft.enabled === true && missingStandard(draft).length === 0,
        note: draft.note ?? '',
      };
      const res = await post('profile', { id, patch });
      setDrafts((prev) => ({ ...prev, [id]: { ...prev[id], ...res.profile } }));
      const at = new Date().toLocaleTimeString();
      setSavedAt(at);
      setSavedById((prev) => ({ ...prev, [id]: at }));
      setError('');
    } catch (err) {
      setError(String(err.message ?? err));
    } finally {
      setSaving('');
    }
  };

  const createProfile = async () => {
    setBusy(true);
    try {
      const res = await post('profile-create', {});
      setData((prev) => (prev ? { ...prev, profiles: [...(prev.profiles ?? []), res.profile] } : prev));
      setDrafts((prev) => ({ ...prev, [res.profile.id]: { ...res.profile, _groups: groupsToText(res.profile.required) } }));
      setSavedAt(new Date().toLocaleTimeString());
      setError('');
      return res.profile.id;
    } catch (err) {
      setError(String(err.message ?? err));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const deleteProfile = async (id) => {
    setBusy(true);
    try {
      const res = await post('profile-delete', { id });
      setData((prev) => (prev ? { ...prev, profiles: res.profiles } : prev));
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setSavedAt(new Date().toLocaleTimeString());
      setError('');
    } catch (err) {
      setError(String(err.message ?? err));
    } finally {
      setBusy(false);
    }
  };

  return { data, error, drafts, setDrafts, saving, savedAt, savedById, busy, saveSwitch, saveProfile, createProfile, deleteProfile, reload: load };
}

function fmtClock(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return '还没跑过';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function GateCard({ console: c }) {
  const { data } = c;
  const state = data?.state;
  const auto = data?.autoRun;
  const newCount = auto ? Math.max(0, (auto.sentAfter ?? 0) - (auto.sentBefore ?? 0)) : 0;
  if (!state) return null;
  const on = state.greetEnabled === true;
  return window.React.createElement('div', { className: 'rc-card' },
    window.React.createElement('h3', null, '打招呼闸门'),
    window.React.createElement('div', { className: 'rc-row' },
      window.React.createElement('div', null,
        window.React.createElement('div', { style: { fontWeight: 600 } }, '自动打招呼'),
        window.React.createElement('div', { className: 'rc-muted' }, on ? '脚本命中规则后会真的点「打招呼」' : '脚本只筛不打，全部停在队列里'),
      ),
      window.React.createElement('button', {
        type: 'button', role: 'switch', className: 'rc-switch', 'aria-checked': on,
        'aria-label': '自动打招呼总开关', disabled: c.busy,
        onClick: () => c.saveSwitch({ greetEnabled: !on }),
      }, window.React.createElement('span')),
    ),
    window.React.createElement('div', { className: 'rc-row' },
      window.React.createElement('div', null,
        window.React.createElement('div', { style: { fontWeight: 600 } }, '每日上限'),
        window.React.createElement('div', { className: 'rc-muted' }, '今天已占用额度时不再往上打'),
      ),
      window.React.createElement('input', {
        type: 'number', min: 0, max: 200, value: state.dailyCap,
        style: { width: 74 }, 'aria-label': '每日打招呼上限',
        onChange: (e) => c.saveSwitch({ dailyCap: Number(e.target.value) }),
      }),
    ),
    window.React.createElement('div', { className: 'rc-muted', style: { marginTop: 6 } },
      auto
        ? `${auto.dryRun ? '上次试跑' : '上次自动执行'} ${fmtClock(auto.at)} · 新增 ${newCount} 人 · 今日 ${auto.sentAfter}/${auto.cap}`
        : '还没自动执行过：打开开关就会跑一轮，之后每 30 分钟一轮',
    ),
  );
}

/** 岗位名里带「 _ 城市  20-25K」后缀，卡片上只留岗位名本体。 */
function shortJob(job) {
  return String(job ?? '').split(' _ ')[0].trim();
}

function TodayCard({ console: c }) {
  const data = c.data;
  if (!data) return null;
  const jobs = Object.entries(data.today.byJob ?? {});
  return window.React.createElement('div', { className: 'rc-card' },
    window.React.createElement('h3', null, '今日战况'),
    window.React.createElement('div', { className: 'rc-big' }, `${data.today.sent} / ${data.today.cap}`),
    window.React.createElement('div', { className: 'rc-muted' }, data.today.sent >= data.today.cap ? '额度已满，脚本会停手' : `还剩 ${data.today.remaining} 个名额`),
    jobs.length === 0 ? null : window.React.createElement('div', { style: { marginTop: 8 } },
      ...jobs.map(([job, n]) =>
        window.React.createElement('div', { key: job, className: 'rc-muted' }, `${shortJob(job)} · ${n}`)),
    ),
  );
}

function fmtYuan(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  if (v !== 0 && v < 0.0001) return `¥${v.toFixed(6)}`;
  return `¥${v.toFixed(4)}`;
}

function CostCard({ console: c }) {
  const cost = c.data?.today?.cost;
  if (!cost) return null;
  const warnings = [];
  if (cost.earlierUnmetered > 0 && cost.meteringSince) {
    warnings.push(`今天 ${fmtClock(cost.meteringSince)} 启用计量前已有 ${cost.earlierUnmetered} 条判定，当时没有记录用量，未计入`);
  }
  if (cost.unpricedCalls > 0) warnings.push(`${cost.unpricedCalls} 次调用的模型不在内置价目表中，金额未计入`);
  if (cost.noUsageCalls > 0) warnings.push(`${cost.noUsageCalls} 次调用没有回报用量，未计入`);
  return window.React.createElement('div', { className: 'rc-card' },
    window.React.createElement('h3', null, '今日执行花费'),
    window.React.createElement('div', { className: 'rc-big' }, cost.pricedCalls > 0 ? fmtYuan(cost.totalCny) : '—'),
    window.React.createElement('div', { className: 'rc-muted' },
      cost.meteredCalls > 0
        ? `已计量 ${cost.meteredCalls} 次模型调用 · 按官方峰谷价目表估算，以实际账单为准`
        : '今日暂无已计量的模型调用',
    ),
    ...warnings.map((w) => window.React.createElement('div', { key: w, className: 'rc-warn' }, w)),
  );
}

function ScreenCard({ console: c }) {
  const screen = c.data?.lastScreen;
  return window.React.createElement('div', { className: 'rc-card' },
    window.React.createElement('h3', null, '最近一次筛选'),
    screen
      ? window.React.createElement('div', null,
          window.React.createElement('div', { className: 'rc-muted' }, screen.at ? new Date(screen.at).toLocaleString() : screen.file),
          ...(screen.jobs ?? []).map((j) => window.React.createElement('div', { key: j.job, style: { marginTop: 4 } },
            `${shortJob(j.job)} · 推荐 ${j.total} · 达标 ${j.greetable}`)),
        )
      : window.React.createElement('div', { className: 'rc-muted' }, '还没有筛选快照'),
  );
}

const STANDARD_FIELDS = [
  { key: 'jobName', label: '岗位名称', hint: '例：电商运营经理（只招一个人，写清职级）', rows: 2 },
  { key: 'duties', label: '核心岗位职责', hint: '例：负责店铺整体运营，对月 GMV 与毛利负责；制定备货计划与活动节奏。', rows: 3 },
  { key: 'competencies', label: '核心能力', hint: '例：平台实操、销量预测与备货、库存数据分析与管控、活动策划。', rows: 3 },
  { key: 'check1', label: 'CHECK 1 · 核心硬性资格（一票否决）', hint: '例：学历大专及以上；3 年以上电商运营经验；年龄 38 岁以下。', rows: 3 },
  { key: 'check2', label: 'CHECK 2 · 核心行业与职能验证（关键否决项）', hint: '例：必须有同类行业或平台背景；核心职能必须是目标职能（如店铺运营/类目运营）。', rows: 3 },
  { key: 'check3', label: 'CHECK 3 · 核心业务能力验证（关键否决项）', hint: '例：简历必须体现销量预测或备货计划；必须体现库存数据分析与管控。', rows: 3 },
];

function standardOf(draft) {
  const out = {};
  for (const f of STANDARD_FIELDS) out[f.key] = String(draft?.standard?.[f.key] ?? '');
  return out;
}

function missingStandard(draft) {
  const std = standardOf(draft);
  return STANDARD_FIELDS.filter((f) => std[f.key].trim() === '');
}

function ProfileEditor({ console: c, profile, collapsed, onToggle }) {
  const React = window.React;
  const draft = c.drafts[profile.id];
  const [confirming, setConfirming] = React.useState(false);
  if (!draft) return null;
  const set = (field) => (e) => {
    const value = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    c.setDrafts((prev) => ({ ...prev, [profile.id]: { ...prev[profile.id], [field]: value } }));
  };
  const setStd = (key) => (e) => {
    const value = e.target.value;
    c.setDrafts((prev) => ({
      ...prev,
      [profile.id]: { ...prev[profile.id], standard: { ...standardOf(prev[profile.id]), [key]: value } },
    }));
  };
  const missing = missingStandard(draft);
  const std = standardOf(draft);
  return React.createElement('section', { className: 'rc-profile' },
    React.createElement('header', null,
      React.createElement('strong', null, draft.title || profile.id),
      React.createElement('span', { className: 'rc-pill' }, draft.jobKeyword || '未绑定线上岗位'),
      missing.length === 0
        ? React.createElement('span', { className: 'rc-pill on' }, '标准已填全')
        : React.createElement('span', { className: 'rc-pill off' }, `缺 ${missing.length} 项标准`),
      React.createElement('button', {
        type: 'button', className: 'rc-btn rc-toggle', style: { marginLeft: 'auto' },
        title: collapsed ? '展开查看该岗位的标准详情' : '收起该岗位的标准详情',
        'aria-expanded': !collapsed,
        onClick: onToggle,
      }, collapsed ? '展开' : '收起'),
      React.createElement('label', { title: missing.length > 0 ? '六项标准填全后才能参与筛选' : '勾选后才会参与自动筛选', style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, opacity: missing.length > 0 ? 0.55 : 1 } },
        React.createElement('input', { type: 'checkbox', disabled: missing.length > 0, checked: draft.enabled === true && missing.length === 0, onChange: set('enabled') }),
        '参与筛选',
      ),
      React.createElement('button', {
        type: 'button', className: 'rc-btn primary rc-save',
        disabled: c.saving === profile.id || missing.length > 0,
        title: missing.length > 0 ? `先填全：${missing.map((f) => f.label).join('、')}` : '保存后立即生效',
        onClick: () => c.saveProfile(profile.id),
      }, c.saving === profile.id ? '保存中…' : '保存'),
      confirming
        ? React.createElement(React.Fragment, null,
            React.createElement('button', {
              type: 'button', className: 'rc-btn danger', disabled: c.busy,
              onClick: () => { setConfirming(false); c.deleteProfile(profile.id); },
            }, '确认删除'),
            React.createElement('button', {
              type: 'button', className: 'rc-btn', onClick: () => setConfirming(false),
            }, '取消'),
          )
        : React.createElement('button', {
            type: 'button', className: 'rc-btn', title: '从职位库移除这个岗位',
            onClick: () => setConfirming(true),
          }, '删除'),
    ),
    collapsed ? null : React.createElement('div', { className: 'rc-fields' },
      React.createElement('div', { className: 'rc-field' },
        React.createElement('label', null, '线上岗位名（精确）'),
        React.createElement('input', { value: draft.jobKeyword ?? '', onChange: set('jobKeyword') })),
      React.createElement('div', { className: 'rc-field' },
        React.createElement('label', null, '岗位标题'),
        React.createElement('input', { value: draft.title ?? '', onChange: set('title') })),
      React.createElement('div', { className: 'rc-field' },
        React.createElement('label', null, '单岗每日上限'),
        React.createElement('input', { type: 'number', min: 0, value: draft.dailyCap ?? 0, onChange: set('dailyCap') })),
      ...STANDARD_FIELDS.map((f) => React.createElement('div', { key: f.key, className: 'rc-field wide' },
        React.createElement('label', null, f.label, React.createElement('span', { style: { color: 'var(--dsw-danger, #b42318)' } }, ' *')),
        React.createElement('textarea', {
          rows: f.rows,
          value: std[f.key],
          placeholder: f.hint,
          onChange: setStd(f.key),
        }),
        React.createElement('div', { className: 'rc-note' }, f.hint),
      )),
    ),
    collapsed ? null : React.createElement('div', { className: 'rc-foot' },
      missing.length > 0
        ? React.createElement('span', { className: 'rc-warn' },
            `六项标准都必须人工填写，缺：${missing.map((f) => `「${f.label}」`).join('、')}。没填全不能保存，也不会参与筛选。`)
        : React.createElement('span', { className: 'rc-note' },
            '筛选时按 CHECK 1 → CHECK 2 → CHECK 3 序贯一票否决；三关全过才会打招呼。'),
      React.createElement('span', { className: 'rc-note' }, c.savedById?.[profile.id]
        ? `最近一次保存 ${c.savedById[profile.id]}，已生效`
        : '保存后立即生效，脚本下一轮就读到'),
    ),
  );
}

function RecentTable({ console: c }) {
  const rows = c.data?.recent ?? [];
  if (rows.length === 0) return window.React.createElement('div', { className: 'rc-empty' }, '今天还没有打招呼记录');
  return window.React.createElement('table', { className: 'rc-table' },
    window.React.createElement('thead', null, window.React.createElement('tr', null,
      ...['时间', '候选人', '岗位', '结果', '核验'].map((t) => window.React.createElement('th', { key: t }, t)))),
    window.React.createElement('tbody', null, ...rows.map((r, i) => window.React.createElement('tr', { key: `${r.name}-${i}` },
      window.React.createElement('td', null, r.at ? r.at.slice(11, 19) : ''),
      window.React.createElement('td', null, r.name),
      window.React.createElement('td', null, r.job),
      window.React.createElement('td', null, r.result),
      window.React.createElement('td', null, r.verify || '—'),
    ))),
  );
}

function ConsolePage(props) {
  const React = window.React;
  const c = useConsole();
  const [showProfiles, setShowProfiles] = React.useState(true);
  const [collapsed, setCollapsed] = React.useState({});
  const data = c.data;
  return React.createElement('div', { className: 'rc-root' },
    React.createElement('style', { dangerouslySetInnerHTML: { __html: CSS } }),
    React.createElement('div', { className: 'rc-head' },
      React.createElement('div', { className: 'rc-title' }, '招聘自动化'),
      React.createElement('div', { className: 'rc-sub' }, 'BOSS 直聘 · 推荐池筛选与打招呼的闸门和规则库'),
      data?.state?.updatedAt ? React.createElement('div', { className: 'rc-sub', style: { marginLeft: 'auto' } }, `${BUILD} · 开关更新 ${new Date(data.state.updatedAt).toLocaleString()}`) : null,
    ),
    c.error ? React.createElement('div', { className: 'rc-banner' }, `读取失败：${c.error}`) : null,
    !data ? React.createElement('div', { className: 'rc-empty' }, '加载中…') : React.createElement(React.Fragment, null,
      React.createElement('div', { className: 'rc-grid' },
        React.createElement(GateCard, { console: c }),
        React.createElement(TodayCard, { console: c }),
        React.createElement(CostCard, { console: c }),
        React.createElement(ScreenCard, { console: c }),
      ),
      React.createElement('div', { className: 'rc-section' },
        React.createElement('h2', null,
          '岗位标准',
          React.createElement('span', { className: 'rc-pill' }, `${(data.profiles ?? []).length} 个岗位`),
          React.createElement('button', {
            type: 'button', className: 'rc-btn', style: { marginLeft: 'auto' },
            disabled: c.busy, title: '新增一个岗位，填好线上岗位名再打开「参与筛选」',
            onClick: async () => {
              const id = await c.createProfile();
              if (id) {
                setShowProfiles(true);
                setCollapsed((prev) => ({ ...prev, [id]: false }));
                setTimeout(() => {
                  const el = document.querySelectorAll('.rc-profile');
                  const last = el[el.length - 1];
                  if (last && last.scrollIntoView) last.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }, 80);
              }
            },
          }, '+ 新增岗位'),
          React.createElement('button', { type: 'button', className: 'rc-btn', onClick: () => setShowProfiles((v) => !v) }, showProfiles ? '收起' : '展开'),
        ),
        showProfiles
          ? React.createElement('div', null, ...(data.profiles ?? []).map((p) => React.createElement(ProfileEditor, {
              key: p.id, console: c, profile: p,
              collapsed: collapsed[p.id] === true,
              onToggle: () => setCollapsed((prev) => ({ ...prev, [p.id]: !prev[p.id] })),
            })))
          : null,
      ),
      React.createElement('div', { className: 'rc-section' },
        React.createElement('h2', null, '最近打招呼'),
        React.createElement(RecentTable, { console: c }),
      ),
      React.createElement('div', { className: 'rc-section' },
        React.createElement('div', { className: 'rc-note' },
          '事实源：工作区的 state.json（闸门）、profiles.json（规则）、runtime/greet-log.jsonl（战况）。',
          data.root ? ` 工作区：${data.root}。` : '',
          c.savedAt ? ` 上次保存 ${c.savedAt}。` : '',
        ),
      ),
    ),
  );
}

function apply(ctx) {
  const slots = ctx.slots;
  if (!slots || typeof slots.inject !== 'function') return;
  const disposers = [];
  const register = (seat, options, component) => {
    try {
      disposers.push(slots.inject(seat, () => slots.register(options, component)));
    } catch (err) {
      console.error('[recruit-console] seat registration failed:', seat, err);
    }
  };
  register('sidebar.panellist', {
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: PANEL_ORDER,
    label: '招聘自动化',
  }, PanelIcon);
  register('main', {
    name: 'main',
    key: PANEL_ID,
    inject: () => ({ ctx }),
  }, ConsolePage);
  ctx.effect(() => () => {
    for (const dispose of disposers.splice(0)) {
      try { dispose(); } catch { /* teardown must not throw */ }
    }
  }, 'recruit-console: seats');
}

window.__ModuleLoader__.load({
  id: 'recruit-console',
  factory(require) {
    window.React = require('react');
    return { inject: ['slots'], apply };
  },
});

})();
