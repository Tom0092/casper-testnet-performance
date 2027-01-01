import { HOUR, LOCALE, MIN, fmtAgo, fmtHours, fmtInt, fmtRate, shortKey } from './format.js';
import {
  NOW,
  QUARTER,
  STATUS,
  TARGET,
  dailySeries,
  monthParts,
  monthStats,
  nowStatus,
  quarterMonths,
  quarterOf,
  quarterSentence,
  summarize,
} from './logic.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const $ = (id) => document.getElementById(id);
const DATA = 'data';
const EXPLORER = 'https://testnet.cspr.live/validator';
const REFRESH_MS = 5 * MIN;
// The workflow runs hourly, but GitHub starts scheduled runs late or not at all.
const STALE_MS = 3 * HOUR;
const ERA_MS = 2 * HOUR;

const params = new URLSearchParams(location.search);
const state = {
  index: null,
  live: null,
  // Used in a link even when the data can't be loaded, so only a real month gets in.
  month: /^\d{4}-\d{2}$/.test(params.get('month') ?? '') ? params.get('month') : null,
  monthDoc: null,
  stats: null,
  quarter: null, // quarterOf() plus the monthStats loaded for it
  filter: 'all',
  query: params.get('q') ?? '',
  key: (params.get('key') ?? '').toLowerCase() || null,
  error: null,
};

// ---------------------------------------------------------------- format

const UTC = { timeZone: 'UTC' };
const fmtUtc = (t) =>
  `${new Date(t).toLocaleString(LOCALE, { ...UTC, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} UTC`;
const fmtMonth = (m) => {
  const [y, mo] = m.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, 1)).toLocaleString(LOCALE, { ...UTC, month: 'long', year: 'numeric' });
};
const fmtMonthPart = (m, width) => {
  const [y, mo] = m.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, 1)).toLocaleString(LOCALE, { ...UTC, month: width });
};
const fmtDayLabel = (t) => new Date(t).toLocaleString(LOCALE, { ...UTC, day: 'numeric', month: 'short' });

// ---------------------------------------------------------------- status icons

const ICONS = {
  good: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7.5" fill="var(--good)"/><path d="M4.6 8.3l2.2 2.2 4.6-4.8" fill="none" stroke="var(--on-good)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  warning: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.2l7.2 13H.8z" fill="var(--warn)" stroke="var(--warn)" stroke-width="1.2" stroke-linejoin="round"/><path d="M8 6v3.6" stroke="#17202b" stroke-width="1.7" stroke-linecap="round"/><circle cx="8" cy="11.9" r="1" fill="#17202b"/></svg>',
  critical: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.1.8h5.8l4.1 4.1v5.8l-4.1 4.1H5.1L1 10.7V4.9z" fill="var(--crit)"/><path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" stroke="var(--on-crit)" stroke-width="1.7" stroke-linecap="round"/></svg>',
  neutral: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.6" fill="none" stroke="var(--muted)" stroke-width="1.6"/></svg>',
};

function statusEl(level, label) {
  const span = document.createElement('span');
  span.className = 'status';
  span.innerHTML = ICONS[level] || ICONS.neutral; // constant markup only
  const text = document.createElement('span');
  text.textContent = label;
  span.append(text);
  return span;
}

// ---------------------------------------------------------------- loading

async function getJson(path) {
  const res = await fetch(`${DATA}/${path}`, { cache: 'no-cache' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

let loads = 0;

async function load() {
  loads += 1;
  const mine = loads;
  try {
    const [index, live] = await Promise.all([getJson('index.json'), getJson('live.json')]);
    if (!index) throw new Error('no data yet');
    const months = index.months.map((m) => m.month);
    const current = live?.open?.[0]?.month;
    if (current && !months.includes(current)) months.push(current);
    months.sort();
    const month = months.includes(state.month) ? state.month : months[months.length - 1];
    const monthDoc = await getJson(`months/${month}.json`);
    // Another month was picked meanwhile: that load shows it. Nothing is stored before
    // this line, or one month's blocks could end up under the other one's name.
    if (mine !== loads) return;
    Object.assign(state, { index, live, months, month, monthDoc });
    state.error = null;
    // Here and not in render(): 24,000 validator-era steps, and only new data changes them.
    state.stats = monthStats(monthParts(state.monthDoc, live, state.month), { month: state.month });
    state.summary = summarize(state.stats, live?.recent?.validators);
    const quarter = quarterOf(state.month);
    if (state.quarter?.label !== quarter.label) state.quarter = { ...quarter, stats: new Map() };
    state.quarter.stats.set(state.month, state.stats);
    resolveKey();
  } catch (err) {
    if (mine !== loads) return;
    state.error = err.message;
    // The numbers on the page are still those of the month before the click.
    if (state.stats && state.month !== state.stats.month) {
      state.month = state.stats.month;
      updateUrl();
    }
  }
  render();
  if (!state.error) loadQuarter();
}

// The quarter's other months, after the first render: the page is useful without
// them, and each is a file of its own.
async function loadQuarter() {
  const { quarter, live } = state;
  const others = quarter.months.filter((m) => m !== state.month && state.months.includes(m));
  if (!others.length) return;
  await Promise.all(
    others.map(async (month) => {
      try {
        quarter.stats.set(month, monthStats(monthParts(await getJson(`months/${month}.json`), live, month), { month }));
      } catch {
        // Shown as "Not loaded"; the next refresh tries again.
      }
    }),
  );
  if (state.quarter === quarter) renderSelection();
}

const quarterFor = (key) => quarterMonths(key, state.quarter, state.quarter.stats, state.months);

// ---------------------------------------------------------------- render

function recentOf(key) {
  return state.live?.recent?.validators?.[key];
}

function render() {
  const now = Date.now();
  renderChrome(now);
  renderHero(now);
  renderKpis();
  renderMonths();
  renderSelection();
}

// All that depends on the selected validator.
function renderSelection() {
  renderTable();
  renderDetail();
}

// A shortened key from a link or a chat ("?key=013502afad38") selects the validator
// when exactly one key of the month starts with it.
function resolveKey() {
  const k = state.key;
  if (!k || state.stats.rows.some((r) => r.key === k)) return;
  const hits = state.stats.rows.filter((r) => r.key.startsWith(k));
  if (hits.length === 1) {
    state.key = hits[0].key;
    updateUrl();
  }
}

function renderChrome(now) {
  const updated = state.live?.updated ? Date.parse(state.live.updated) : null;
  $('updated').textContent = state.error
    ? `Couldn't load the data (${state.error}).`
    : updated
      ? `Data from ${fmtAgo(now - updated)}`
      : 'Loading…';
  $('month-link').href = state.month ? `${DATA}/months/${state.month}.json` : `${DATA}/index.json`;
  $('month-link').textContent = state.month ? `${state.month}.json` : 'this month';
}

function renderHero(now) {
  const hero = $('hero');
  const s = state.stats;
  const label = hero.querySelector('.state-label');
  const icon = hero.querySelector('.state-icon');
  if (!s) {
    hero.setAttribute('aria-busy', state.error ? 'false' : 'true');
    label.textContent = state.error ? 'No data' : 'Loading';
    icon.innerHTML = ICONS.neutral;
    $('verdict').textContent = state.error ? 'The data could not be loaded.' : 'Counting signatures…';
    $('verdict-detail').textContent = state.error ? 'Try again in a few minutes.' : '';
    return;
  }
  hero.setAttribute('aria-busy', 'false');
  const c = state.summary;
  const updated = state.live?.updated ? Date.parse(state.live.updated) : 0;
  const stale = s.running && now - updated > STALE_MS;
  label.textContent = !s.running ? 'Final' : stale ? 'Stale' : 'Live';
  icon.innerHTML = !s.running ? ICONS.neutral : stale ? ICONS.warning : ICONS.good;

  const month = fmtMonth(s.month);
  $('verdict').textContent = s.running
    ? `${c.ok} of ${c.all} validators are on track for 98\u00a0% in ${month}.`
    : `${c.ok} of ${c.all} validators reached 98\u00a0% in ${month}.`;
  const bits = [];
  if (s.dataEnd) bits.push(`Counted from every block's finality signatures up to ${fmtUtc(s.dataEnd)}.`);
  if (s.running) {
    if (c.lost) bits.push(`${c.lost} can no longer reach 98\u00a0% this month.`);
    if (c.risk) bits.push(`${c.risk} ${c.risk === 1 ? 'is' : 'are'} at risk.`);
    if (c.out) bits.push(`Of these, ${c.out} ${c.out === 1 ? 'is' : 'are'} not in the validator set right now.`);
  } else if (c.lost) {
    bits.push(`${c.lost} stayed below 98\u00a0%.`);
  }
  $('verdict-detail').textContent = bits.join(' ');

  const notices = [];
  if (stale) {
    notices.push(['warning', `The data is ${fmtAgo(now - updated)}. It is collected hourly by a GitHub workflow, and GitHub sometimes starts those runs late.`]);
  }
  const up = state.live?.node?.nextUpgrade;
  if (up && state.live.tip?.era != null) {
    const eras = up.activationEra - state.live.tip.era;
    const when = state.live.tip.time ? Date.parse(state.live.tip.time) + eras * ERA_MS : null;
    notices.push([
      'warning',
      `Upgrade to ${up.protocol} at era ${fmtInt(up.activationEra)}${when ? `, around ${fmtUtc(when)}` : ''}. Stage it now: a node without it stops signing at that era.`,
    ]);
  }
  const from = state.index?.from ? Date.parse(state.index.from) : null;
  if (from && from > s.monthStart && from < s.monthEnd) {
    notices.push(['neutral', `Counting starts on ${fmtUtc(from)}, when this page began.`]);
  }
  const list = $('notices');
  list.textContent = '';
  for (const [level, text] of notices) {
    const li = document.createElement('li');
    li.append(statusEl(level, text));
    list.append(li);
  }
  list.hidden = !notices.length;
}

function renderKpis() {
  const s = state.stats;
  if (!s) return;
  const c = state.summary;
  $('kpi-all').textContent = fmtInt(c.all);
  $('kpi-all-sub').textContent = `${fmtInt(s.blocks)} blocks in ${fmtInt(s.eras)} eras`;
  $('kpi-ok-label').textContent = s.running ? 'On track' : 'Reached 98\u00a0%';
  $('kpi-ok').textContent = fmtInt(c.ok);
  $('kpi-ok-sub').textContent = c.all ? `${Math.round((c.ok / c.all) * 100)}\u00a0% of validators` : '';
  $('kpi-risk').textContent = fmtInt(c.risk);
  $('kpi-risk-sub').textContent = s.running ? 'below 98\u00a0% so far, under ¼ of the budget left, or out of the set' : '';
  $('kpi-lost-label').textContent = s.running ? 'Can’t reach 98\u00a0%' : 'Below 98\u00a0%';
  $('kpi-lost').textContent = fmtInt(c.lost);
  $('kpi-lost-sub').textContent = s.running && c.silentNow ? `${c.silentNow} not signing right now` : '';
}

function renderMonths() {
  const host = $('months');
  host.textContent = '';
  for (const m of state.months ?? []) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = fmtMonth(m);
    b.setAttribute('aria-pressed', String(m === state.month));
    b.onclick = () => {
      state.month = m;
      updateUrl();
      load();
    };
    host.append(b);
  }
}

function matches(r) {
  const q = state.query.trim().toLowerCase();
  if (q && !r.key.includes(q)) return false;
  const level = STATUS[r.status].level;
  if (state.filter === 'problems') return level !== 'good';
  if (state.filter === 'silent') return nowStatus(recentOf(r.key)) === 'silent';
  return true;
}

function sortRows(rows) {
  return [...rows].sort(
    (a, b) => STATUS[a.status].rank - STATUS[b.status].rank || (a.rate ?? 0) - (b.rate ?? 0) || a.key.localeCompare(b.key),
  );
}

function renderTable() {
  const s = state.stats;
  const body = $('rows');
  body.textContent = '';
  if (!s) return;

  const c = state.summary;
  const counts = { all: c.all, problems: c.risk + c.lost, silent: c.silentNow };
  for (const el of document.querySelectorAll('[data-count]')) el.textContent = fmtInt(counts[el.dataset.count]);
  $('filter').querySelector('[data-filter="silent"]').hidden = !s.running;
  $('left-head').textContent = s.running ? 'Budget left' : 'Budget left at month end';
  $('now-head').hidden = !s.running;
  $('quarter-head').textContent = state.quarter.label;
  const recent = state.live?.recent;
  $('now-head').title = recent?.from ? `Blocks ${recent.from} to ${recent.to}` : '';

  const rows = sortRows(s.rows.filter(matches));
  for (const r of rows) {
    const tr = body.insertRow();
    if (r.key === state.key) tr.classList.add('is-selected');

    const name = tr.insertCell();
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'op-key';
    btn.textContent = shortKey(r.key);
    btn.title = `${r.key}\nShow details`;
    btn.onclick = () => select(r.key);
    name.append(btn);
    const sub = document.createElement('span');
    sub.className = 'op-sub';
    sub.textContent = r.erasOut
      ? `in the set ${r.eras} of ${r.eras + r.erasOut} eras`
      : `${fmtInt(r.eras)} eras · ${fmtInt(r.proposed)} blocks proposed`;
    name.append(sub);

    const rate = tr.insertCell();
    rate.className = 'num';
    rate.dataset.label = 'This month';
    rate.textContent = fmtRate(r.rate);

    const missed = tr.insertCell();
    missed.className = 'num';
    missed.dataset.label = 'Without signatures';
    missed.textContent = r.totalMissedMs > 0 ? fmtHours(r.totalMissedMs) : '–';

    const left = tr.insertCell();
    left.className = 'num';
    left.dataset.label = $('left-head').textContent;
    left.textContent = r.leftMs < 0 ? `${fmtHours(-r.leftMs)} over` : fmtHours(r.leftMs);
    left.title = `2\u00a0% of the month: ${fmtHours(r.allowedMs)}`;

    if (s.running) {
      const nowCell = tr.insertCell();
      nowCell.dataset.label = 'Newest blocks';
      const rec = recentOf(r.key);
      const ns = nowStatus(rec);
      nowCell.append(statusEl(NOW[ns].level, rec?.blocks ? `${rec.signed}/${rec.blocks}` : NOW[ns].label));
      if (rec?.blocks) nowCell.title = NOW[ns].label;
    }

    const st = tr.insertCell();
    st.dataset.label = 'Status';
    st.append(statusEl(STATUS[r.status].level, STATUS[r.status].label));

    const qc = tr.insertCell();
    qc.dataset.label = state.quarter.label;
    qc.append(quarterMarks(quarterFor(r.key)));
  }

  const empty = $('empty');
  empty.hidden = rows.length > 0;
  empty.textContent = s.rows.length ? 'No validator matches.' : 'No data for this month yet.';
  const banner = $('banner');
  banner.hidden = !state.key || s.rows.some((r) => r.key === state.key);
  banner.textContent = `The key ${shortKey(state.key ?? '')} was not in the validator set in ${fmtMonth(s.month)}.`;
}

// Three small marks, one per month, read out as one sentence.
function quarterMarks(entries) {
  const words = entries.map((e) => {
    const rate = e.rate === null ? '' : ` ${fmtRate(e.rate)},`;
    return `${fmtMonthPart(e.month, 'long')}:${rate} ${QUARTER[e.state].label}`;
  });
  const host = document.createElement('span');
  host.className = 'q-marks';
  host.setAttribute('role', 'img');
  host.setAttribute('aria-label', words.join('. '));
  host.title = words.join('\n');
  for (const e of entries) {
    const mark = document.createElement('span');
    mark.innerHTML = ICONS[QUARTER[e.state].level]; // constant markup only
    const initial = document.createElement('span');
    initial.textContent = fmtMonthPart(e.month, 'narrow');
    mark.append(initial);
    host.append(mark);
  }
  return host;
}

// ---------------------------------------------------------------- detail

function select(key) {
  state.key = key;
  updateUrl();
  renderSelection();
  $('detail').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
}

function renderDetail() {
  const s = state.stats;
  const r = s?.rows.find((x) => x.key === state.key);
  const box = $('detail');
  box.hidden = !r;
  if (!r) return;

  $('detail-title').textContent = `${shortKey(r.key)} in ${fmtMonth(s.month)}`;
  $('detail-key').textContent = r.key;
  $('detail-link').href = `${EXPLORER}/${r.key}`;
  $('detail-copy').onclick = async () => {
    await navigator.clipboard?.writeText(r.key);
    $('detail-copy').textContent = 'Copied';
    setTimeout(() => ($('detail-copy').textContent = 'Copy key'), 1500);
  };

  const rec = recentOf(r.key);
  const facts = [
    ['Signed', `${fmtRate(r.rate)} (${fmtInt(r.signed)} of ${fmtInt(r.blocksIn + r.blocksOut)} blocks)`],
    ['Without signatures', r.totalMissedMs > 0 ? `≈ ${fmtHours(r.totalMissedMs)}` : 'none'],
    [s.running ? 'Budget left' : 'Budget left at month end', r.leftMs < 0 ? `${fmtHours(-r.leftMs)} over (2\u00a0% = ${fmtHours(r.allowedMs)})` : `${fmtHours(r.leftMs)} of ${fmtHours(r.allowedMs)}`],
    ['Signed in the next block', r.signed ? `${fmtRate(r.early / r.signed)} of its signatures` : '–'],
    ['Eras', r.erasOut ? `${r.eras} in the set, ${r.erasOut} out of it` : `${r.eras}, from ${fmtUtc(r.firstSeen)}`],
    ['Eras with no signature', `${r.silentEras}${r.inactiveEras ? `, ${r.inactiveEras} marked inactive by the chain` : ''}`],
    ['Blocks proposed', fmtInt(r.proposed)],
  ];
  if (s.running) {
    const last = rec?.lastSigned ? `, last signature in block ${fmtInt(rec.lastSigned)}` : '';
    facts.push(['Newest blocks', rec?.blocks ? `${rec.signed} of ${rec.blocks} signed${last}` : 'not in the set']);
  }
  const dl = $('detail-facts');
  dl.textContent = '';
  for (const [k, v] of facts) {
    const div = document.createElement('div');
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    div.append(dt, dd);
    dl.append(div);
  }

  renderQuarter(r.key);
  renderDaily(r, s);
  fillTable(
    'worst-table',
    [['Era'], ['From (UTC)'], ['To (UTC)'], ['Signed', 1], ['Missed', 1]],
    r.worst.map((w) => [
      `${fmtInt(w.era)}${w.open ? ' (running)' : ''}`,
      fmtUtc(w.start),
      fmtUtc(w.end),
      `${fmtInt(w.signed)} / ${fmtInt(w.blocks)}`,
      fmtInt(w.blocks - w.signed),
    ]),
    'No missed blocks this month.',
  );
}

function renderQuarter(key) {
  const entries = quarterFor(key);
  $('quarter-title').textContent = state.quarter.label;
  const list = $('quarter-months');
  list.textContent = '';
  for (const e of entries) {
    const li = document.createElement('li');
    const month = document.createElement('span');
    month.className = 'q-month';
    month.textContent = fmtMonthPart(e.month, 'long');
    const rate = document.createElement('span');
    rate.className = 'q-rate';
    rate.textContent = fmtRate(e.rate);
    li.append(month, rate, statusEl(QUARTER[e.state].level, QUARTER[e.state].label));
    list.append(li);
  }
  $('quarter-note').textContent = quarterSentence(entries, (m) => fmtMonthPart(m, 'long'));
}

// ---------------------------------------------------------------- chart

function svgEl(tag, attrs, parent) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  parent?.append(n);
  return n;
}

function frame(box) {
  box.textContent = '';
  const w = Math.max(280, box.clientWidth);
  const h = box.clientHeight || 200;
  const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, width: w, height: h, 'aria-hidden': 'true' });
  box.append(svg);
  return { svg, w, h };
}

// Bar with a 4px rounded data end and a square base.
function barPath(x, y, w, base) {
  const hgt = base - y;
  const r = Math.max(0, Math.min(4, w / 2, hgt));
  return `M${x},${base}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${base}Z`;
}

function niceScale(v, floor, target = 4) {
  const m = Math.max(v, floor);
  const raw = m / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((x) => x * mag).find((x) => x >= raw - 1e-9);
  const ticks = Math.max(1, Math.ceil(m / step - 1e-9));
  return { max: ticks * step, ticks };
}

const tip = $('tooltip');
function showTip(lines, x, y) {
  tip.textContent = '';
  lines.forEach((line, i) => {
    const n = document.createElement(i === 0 ? 'strong' : 'span');
    n.textContent = line;
    tip.append(n);
  });
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let left = x + 14;
  let top = y - r.height - 12;
  if (left + r.width > window.innerWidth - 8) left = x - r.width - 14;
  if (left < 8) left = 8;
  if (top < 8) top = y + 16;
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}
const hideTip = () => (tip.hidden = true);

function renderDaily(row, s) {
  const box = $('daily');
  const days = dailySeries(row, s);
  const { svg, w, h } = frame(box);
  const left = 44;
  const right = w - 8;
  const top = 12;
  const base = h - 24;
  const paceMs = (1 - TARGET) * 24 * HOUR; // 2 % of a day, 28.8 min
  const inHours = Math.max(...days.map((d) => d.missedMs)) > 2 * HOUR;
  const unit = inHours ? HOUR : MIN;
  const scale = niceScale(Math.max(...days.map((d) => d.missedMs), paceMs * 1.25) / unit, inHours ? 1 : 10, 4);
  const yOf = (ms) => base - (Math.min(ms / unit, scale.max) / scale.max) * (base - top);
  const nDays = Math.round((s.monthEnd - s.monthStart) / (24 * HOUR));
  const slot = (right - left) / nDays;
  const bw = Math.max(2, Math.min(18, slot - 2));
  const xOf = (i) => left + i * slot + (slot - bw) / 2;

  for (let i = 0; i <= scale.ticks; i += 1) {
    const v = (scale.max / scale.ticks) * i;
    const y = base - ((base - top) * i) / scale.ticks;
    svgEl('line', { class: i === 0 ? 'baseline' : 'grid', x1: left, x2: right, y1: Math.round(y) + 0.5, y2: Math.round(y) + 0.5 }, svg);
    const t = svgEl('text', { class: 'axis-label', x: left - 6, y: y + 4, 'text-anchor': 'end' }, svg);
    t.textContent = `${Number(v.toFixed(1))} ${inHours ? 'h' : 'min'}`;
  }
  const paceY = Math.round(yOf(paceMs)) + 0.5;
  svgEl('line', { class: 'pace', x1: left, x2: right, y1: paceY, y2: paceY }, svg);
  const paceLabel = svgEl('text', { class: 'axis-label', x: right, y: paceY - 4, 'text-anchor': 'end' }, svg);
  paceLabel.textContent = '2\u00a0% of a day';

  for (const [text, x, anchor] of [[fmtDayLabel(s.monthStart), left, 'start'], [fmtDayLabel(s.monthEnd - 24 * HOUR), right, 'end']]) {
    const t = svgEl('text', { class: 'axis-label', x, y: h - 6, 'text-anchor': anchor }, svg);
    t.textContent = text;
  }

  const nodes = days.map((d, i) =>
    d.missedMs > 0 ? svgEl('path', { class: 'bar', d: barPath(xOf(i), Math.min(yOf(d.missedMs), base - 1), bw, base) }, svg) : null,
  );

  let active = -1;
  const set = (i, cx, cy) => {
    if (i < 0 || i >= days.length) return;
    active = i;
    nodes.forEach((n, j) => n?.classList.toggle('is-active', j === i));
    const d = days[i];
    const rect = svg.getBoundingClientRect();
    showTip(
      [
        `${fmtDayLabel(d.t)}: ${d.missedMs > 0 ? `≈ ${fmtHours(d.missedMs)} without signatures` : 'every block signed'}`,
        d.blocks ? `${fmtInt(d.signed)} of ${fmtInt(d.blocks)} blocks signed` : 'not counted yet',
      ],
      cx ?? rect.left + xOf(i) + bw / 2,
      cy ?? rect.top + rect.height / 3,
    );
  };
  box.onpointermove = (e) => {
    const x = e.clientX - svg.getBoundingClientRect().left;
    set(Math.max(0, Math.min(days.length - 1, Math.floor((x - left) / slot))), e.clientX, e.clientY);
  };
  box.onpointerleave = () => {
    active = -1;
    nodes.forEach((n) => n?.classList.remove('is-active'));
    hideTip();
  };
  box.onblur = box.onpointerleave;
  box.onkeydown = (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      set(Math.max(0, Math.min(days.length - 1, active < 0 ? days.length - 1 : active + (e.key === 'ArrowRight' ? 1 : -1))));
    } else if (e.key === 'Escape') box.onpointerleave();
  };

  fillTable(
    'daily-table',
    [['Day (UTC)'], ['Blocks', 1], ['Signed', 1], ['Without signatures', 1]],
    days.map((d) => [fmtDayLabel(d.t), fmtInt(d.blocks), fmtInt(d.signed), d.missedMs > 0 ? fmtHours(d.missedMs) : '–']),
  );
}

function fillTable(id, head, rows, emptyText = 'No data yet.') {
  const host = $(id);
  host.textContent = '';
  const table = document.createElement('table');
  table.className = 'data-table';
  const thead = table.createTHead().insertRow();
  head.forEach(([label, num]) => {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = label;
    if (num) th.className = 'num';
    thead.append(th);
  });
  const tbody = table.createTBody();
  for (const row of rows) {
    const tr = tbody.insertRow();
    row.forEach((v, i) => {
      const td = tr.insertCell();
      td.textContent = v;
      if (head[i][1]) td.className = 'num';
    });
  }
  if (!rows.length) {
    const td = tbody.insertRow().insertCell();
    td.colSpan = head.length;
    td.textContent = emptyText;
  }
  host.append(table);
}

// ---------------------------------------------------------------- controls

function updateUrl() {
  const p = new URLSearchParams();
  if (state.month && state.month !== state.months?.[state.months.length - 1]) p.set('month', state.month);
  if (state.key) p.set('key', state.key);
  if (state.query) p.set('q', state.query);
  history.replaceState(null, '', `${location.pathname}${p.size ? `?${p}` : ''}`);
}

for (const b of $('filter').querySelectorAll('button')) {
  b.onclick = () => {
    state.filter = b.dataset.filter;
    for (const x of $('filter').querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
    renderTable();
  };
}

const search = $('search');
search.value = state.query;
search.oninput = () => {
  state.query = search.value;
  updateUrl();
  renderTable();
};

$('detail-close').onclick = () => {
  state.key = null;
  updateUrl();
  renderSelection();
};

function applyTheme(theme) {
  if (theme) document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
  const dark = theme ? theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  $('theme').textContent = dark ? 'Light' : 'Dark';
}
// Reading storage throws when the browser blocks it; the page works without.
function storedTheme(value) {
  try {
    if (value) localStorage.setItem('theme', value);
    return localStorage.getItem('theme');
  } catch {
    return null;
  }
}
applyTheme(storedTheme());
$('theme').onclick = () => {
  const dark = document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === 'dark'
    : matchMedia('(prefers-color-scheme: dark)').matches;
  const next = dark ? 'light' : 'dark';
  storedTheme(next);
  applyTheme(next);
};

let resizeTimer;
addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => state.stats && renderDetail(), 150);
});

load();
setInterval(() => {
  if (!document.hidden) load();
}, REFRESH_MS);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) load();
});
