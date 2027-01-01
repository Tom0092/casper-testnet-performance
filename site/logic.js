// What the page computes from the data files. No DOM here, so the tests and
// scripts/check.mjs use exactly the same arithmetic as the page.

export const TARGET = 0.98;
const FALLBACK_BLOCK_MS = 8000; // minimum_block_time in the testnet chainspec

export function monthBounds(month) {
  const [y, m] = month.split('-').map(Number);
  return { start: Date.UTC(y, m - 1, 1), end: Date.UTC(y, m, 1) };
}

// A month file (or one entry of live.json "open") back to records with key strings.
export function decodeMonth(doc) {
  if (doc.format !== 1) throw new Error(`unknown month file format ${doc.format}`);
  return doc.eras.map((e) => ({
    era: e.era,
    month: doc.month,
    from: e.from,
    to: e.to,
    start: Date.parse(e.start),
    end: Date.parse(e.end),
    blocks: e.blocks,
    keys: e.v.map((i) => doc.keys[i]),
    signed: e.s,
    early: e.e,
    proposed: e.p,
    switchBlock: 'inactive' in e,
    inactive: e.inactive ? e.inactive.map((i) => doc.keys[i]) : null,
    equivocators: e.equivocators ? e.equivocators.map((i) => doc.keys[i]) : null,
  }));
}

// The month's complete eras plus the running era from live.json, once each.
export function monthParts(monthDoc, live, month) {
  const parts = monthDoc ? decodeMonth(monthDoc) : [];
  const seen = new Set(parts.map((p) => p.era));
  for (const doc of live?.open ?? []) {
    if (doc.month !== month) continue;
    for (const p of decodeMonth(doc)) if (!seen.has(p.era)) parts.push({ ...p, open: true });
  }
  return parts.sort((a, b) => a.from - b.from);
}

const blockMs = (part) => (part.blocks > 1 ? (part.end - part.start) / (part.blocks - 1) : FALLBACK_BLOCK_MS);

// Average time per block over the parts, for turning blocks into hours.
export function averageBlockMs(parts) {
  let ms = 0;
  let gaps = 0;
  for (const p of parts) {
    if (p.blocks < 2) continue;
    ms += p.end - p.start;
    gaps += p.blocks - 1;
  }
  return gaps ? ms / gaps : FALLBACK_BLOCK_MS;
}

// Per validator for one month. Counting starts with its first era in the set this
// month. Eras after that in which it is not in the validator set count as missed:
// a validator that dropped out (inactive, lost its bid) is not validating.
export function monthStats(parts, { month, now = Date.now() } = {}) {
  const { start: monthStart, end: monthEnd } = monthBounds(month);
  const dataEnd = parts.length ? parts[parts.length - 1].end : monthStart;
  const running = now < monthEnd;
  const avgMs = averageBlockMs(parts);
  const remainingBlocks = running ? Math.max(0, monthEnd - dataEnd) / avgMs : 0;
  const lastPart = parts[parts.length - 1];

  // Once per era instead of once per validator and era.
  const firstIn = new Map();
  const eras = parts.map((p, i) => {
    const at = new Map(p.keys.map((k, j) => [k, j]));
    for (const k of p.keys) if (!firstIn.has(k)) firstIn.set(k, i);
    return { p, at, ms: blockMs(p), day: new Date(p.start).toISOString().slice(0, 10) };
  });

  const rows = [];
  for (const [key, first] of firstIn) {
    const r = {
      key,
      blocksIn: 0,
      blocksOut: 0,
      signed: 0,
      early: 0,
      proposed: 0,
      missedMs: 0,
      outMs: 0,
      eras: 0,
      erasOut: 0,
      silentEras: 0,
      inactiveEras: 0,
      firstSeen: parts[first].start,
      days: new Map(),
      worst: [],
    };
    for (let i = first; i < parts.length; i += 1) {
      const { p, at, ms, day } = eras[i];
      const idx = at.get(key);
      const d = r.days.get(day) ?? { blocks: 0, signed: 0, missedMs: 0 };
      if (idx === undefined) {
        r.blocksOut += p.blocks;
        r.outMs += p.blocks * ms;
        r.erasOut += 1;
        d.blocks += p.blocks;
        d.missedMs += p.blocks * ms;
      } else {
        const signed = p.signed[idx];
        r.blocksIn += p.blocks;
        r.signed += signed;
        r.early += p.early[idx];
        r.proposed += p.proposed[idx];
        r.missedMs += (p.blocks - signed) * ms;
        r.eras += 1;
        if (p.blocks > 0 && signed === 0) r.silentEras += 1;
        if (p.inactive?.includes(key)) r.inactiveEras += 1;
        if (signed < p.blocks) {
          r.worst.push({ era: p.era, start: p.start, end: p.end, blocks: p.blocks, signed, open: !!p.open });
        }
        d.blocks += p.blocks;
        d.signed += signed;
        d.missedMs += (p.blocks - signed) * ms;
      }
      r.days.set(day, d);
    }
    r.worst.sort((a, b) => b.blocks - b.signed - (a.blocks - a.signed) || a.start - b.start);
    r.worst = r.worst.slice(0, 10);

    const counted = r.blocksIn + r.blocksOut;
    const missedBlocks = counted - r.signed;
    r.rate = counted ? r.signed / counted : null;
    r.inSetNow = !!lastPart && lastPart.keys.includes(key);
    // The budget: 2 % of all blocks of the month from its first era on, the rest of
    // the month estimated at today's block time. It only shrinks: a missed block
    // stays missed.
    const projected = counted + remainingBlocks;
    r.allowedMs = (1 - TARGET) * projected * avgMs;
    r.leftMs = ((1 - TARGET) * projected - missedBlocks) * avgMs;
    r.totalMissedMs = r.missedMs + r.outMs;
    r.status = classify(r, running);
    rows.push(r);
  }
  return {
    month,
    monthStart,
    monthEnd,
    dataEnd: parts.length ? dataEnd : null,
    running,
    eras: new Set(parts.map((p) => p.era)).size,
    blocks: parts.reduce((s, p) => s + p.blocks, 0),
    rows,
  };
}

export const STATUS = {
  ok: { level: 'good', label: 'On track', rank: 5 },
  reached: { level: 'good', label: 'Reached 98\u00a0%', rank: 5 },
  tight: { level: 'warning', label: 'Little budget left', rank: 3 },
  behind: { level: 'warning', label: 'Below 98\u00a0% so far', rank: 2 },
  lost: { level: 'critical', label: 'Can’t reach 98\u00a0% this month', rank: 1 },
  out: { level: 'critical', label: 'Out of the validator set', rank: 0 },
  missed: { level: 'critical', label: 'Below 98\u00a0%', rank: 1 },
};

export function classify(r, running) {
  if (!running) return r.rate >= TARGET ? 'reached' : 'missed';
  if (!r.inSetNow) return 'out';
  if (r.leftMs < 0) return 'lost';
  if (r.rate < TARGET) return 'behind';
  if (r.leftMs < 0.25 * r.allowedMs) return 'tight';
  return 'ok';
}

// ---- the quarter: the program pays per month and settles every three months

export function quarterOf(month) {
  const [y, m] = month.split('-').map(Number);
  const q = Math.ceil(m / 3);
  return {
    label: `Q${q} ${y}`,
    months: [2, 1, 0].map((back) => `${y}-${String(q * 3 - back).padStart(2, '0')}`),
  };
}

export const QUARTER = {
  ...STATUS,
  upcoming: { level: 'neutral', label: 'To come' },
  uncounted: { level: 'neutral', label: 'Not counted' },
  unloaded: { level: 'neutral', label: 'Not loaded' },
  before: { level: 'neutral', label: 'Not in the set yet' },
  gone: { level: 'critical', label: 'Out of the validator set' },
};

// One entry per month of the quarter for one validator. `statsByMonth` holds the
// monthStats loaded so far, `available` the months that have data at all. A month the
// validator spent entirely outside the set is only held against it after its first
// month in the quarter, like eras within a month.
export function quarterMonths(key, quarter, statsByMonth, available) {
  const newest = available[available.length - 1] ?? '';
  let seen = false;
  return quarter.months.map((month) => {
    const stats = statsByMonth.get(month);
    if (!available.includes(month)) return { month, state: month > newest ? 'upcoming' : 'uncounted', rate: null };
    if (!stats) return { month, state: 'unloaded', rate: null };
    const row = stats.rows.find((r) => r.key === key);
    if (!row) return { month, state: seen ? 'gone' : 'before', rate: null, running: stats.running };
    seen = true;
    return { month, state: row.status, rate: row.rate, running: stats.running };
  });
}

// "1 of 2 finished months at 98 % or more. March: on track." Empty when nothing counts yet.
export function quarterSentence(entries, monthName) {
  const judged = entries.filter((e) => e.running !== undefined && e.state !== 'before');
  const done = judged.filter((e) => !e.running);
  const bits = [];
  if (done.length) {
    const reached = done.filter((e) => e.state === 'reached').length;
    bits.push(`${reached} of ${done.length} finished ${done.length === 1 ? 'month' : 'months'} at 98\u00a0% or more.`);
  }
  for (const e of judged.filter((x) => x.running)) {
    const { label } = QUARTER[e.state];
    bits.push(`${monthName(e.month)}: ${label[0].toLowerCase()}${label.slice(1)}.`);
  }
  return bits.join(' ');
}

// Signing right now, from the newest final blocks in live.json.
export const NOW = {
  signing: { level: 'good', label: 'Signing' },
  partly: { level: 'warning', label: 'Missing signatures' },
  silent: { level: 'critical', label: 'Not signing' },
  absent: { level: 'neutral', label: 'Not in the set' },
};

export function nowStatus(recent) {
  if (!recent || !recent.blocks) return 'absent';
  if (recent.signed === 0) return 'silent';
  if (recent.signed < 0.9 * recent.blocks) return 'partly';
  return 'signing';
}

// Every day of the month up to the end of the data, empty days included.
export function dailySeries(row, stats) {
  const out = [];
  const lastDay = stats.dataEnd ?? stats.monthStart;
  for (let t = stats.monthStart; t <= lastDay && t < stats.monthEnd; t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    const d = row.days.get(day) ?? null;
    out.push({ day, t, blocks: d?.blocks ?? 0, signed: d?.signed ?? 0, missedMs: d?.missedMs ?? 0 });
  }
  return out;
}

// `lost` counts only what can't be recovered. A validator that is out of the set can
// come back in time, so while it has budget left it is at risk; `out` counts it as well.
export function summarize(stats, recentByKey = {}) {
  const counts = { all: 0, ok: 0, risk: 0, lost: 0, out: 0, silentNow: 0 };
  for (const r of stats.rows) {
    counts.all += 1;
    if (STATUS[r.status].level === 'good') counts.ok += 1;
    else if (stats.running && r.leftMs >= 0) counts.risk += 1;
    else counts.lost += 1;
    if (r.status === 'out') counts.out += 1;
    if (stats.running && nowStatus(recentByKey[r.key]) === 'silent') counts.silentNow += 1;
  }
  return counts;
}
