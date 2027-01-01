import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  averageBlockMs,
  classify,
  dailySeries,
  monthBounds,
  monthParts,
  monthStats,
  nowStatus,
  quarterMonths,
  quarterOf,
  quarterSentence,
  summarize,
  TARGET,
} from '../site/logic.js';
import { encodeMonth } from '../collector/store.mjs';

const H = 3_600_000;
const DEC = Date.UTC(2026, 11, 1);

// 900 blocks of 8 s = 2 h per era, eras back to back from 1 December.
function era(n, keys, signed, { blocks = 900, inactive = null } = {}) {
  const start = DEC + n * 2 * H;
  return {
    era: 1000 + n,
    month: '2026-12',
    from: 1 + n * blocks,
    to: (n + 1) * blocks,
    start,
    end: start + (blocks - 1) * 8000,
    blocks,
    keys,
    signed,
    early: signed,
    proposed: keys.map(() => 0),
    switchBlock: !!inactive,
    inactive,
    equivocators: inactive ? [] : null,
  };
}

const full = (keys) => keys.map(() => 900);

test('month bounds are UTC calendar months', () => {
  assert.deepEqual(monthBounds('2026-12'), { start: Date.UTC(2026, 11, 1), end: Date.UTC(2027, 0, 1) });
  assert.deepEqual(monthBounds('2027-02'), { start: Date.UTC(2027, 1, 1), end: Date.UTC(2027, 2, 1) });
});

test('average block time comes from the data', () => {
  assert.equal(averageBlockMs([era(0, ['a'], [900])]), 8000);
  assert.equal(averageBlockMs([]), 8000);
});

test('a validator that signs everything is on track', () => {
  const parts = [era(0, ['a', 'b'], full(['a', 'b'])), era(1, ['a', 'b'], full(['a', 'b']))];
  const s = monthStats(parts, { month: '2026-12', now: DEC + 5 * H });
  const a = s.rows.find((r) => r.key === 'a');
  assert.equal(a.rate, 1);
  assert.equal(a.status, 'ok');
  // Budget: 2 % of a 31-day month at 8 s per block.
  assert.ok(Math.abs(a.leftMs - 0.02 * 31 * 24 * H) < 60_000);
});

test('missing 15 hours early in December already makes 98 % impossible', () => {
  // 31 days: the budget is 0.02 * 744 h = 14.88 h. Era = 2 h, so 8 silent eras = 16 h.
  const keys = ['a', 'b'];
  const parts = [];
  for (let n = 0; n < 12; n += 1) parts.push(era(n, keys, [n < 8 ? 0 : 900, 900]));
  const s = monthStats(parts, { month: '2026-12', now: DEC + 24 * H });
  const a = s.rows.find((r) => r.key === 'a');
  assert.equal(a.status, 'lost');
  assert.equal(a.silentEras, 8);
  assert.ok(a.leftMs < 0);
});

test('a short outage early on is below 98 % so far but still recoverable', () => {
  // 1 silent era (2 h) out of 3 so far: 66 % now, but 2 h < 14.88 h budget.
  const parts = [era(0, ['a'], [0]), era(1, ['a'], [900]), era(2, ['a'], [900])];
  const s = monthStats(parts, { month: '2026-12', now: DEC + 6 * H });
  const a = s.rows[0];
  assert.ok(a.rate < TARGET);
  assert.equal(a.status, 'behind');
  assert.ok(Math.abs(a.leftMs - (0.02 * 31 * 24 * H - 900 * 8000)) < 60_000);
});

test('eras out of the validator set after the first count as missed', () => {
  const parts = [era(0, ['a', 'b'], [900, 900]), era(1, ['b'], [900]), era(2, ['b'], [900])];
  const s = monthStats(parts, { month: '2026-12', now: DEC + 6 * H });
  const a = s.rows.find((r) => r.key === 'a');
  assert.equal(a.blocksOut, 1800);
  assert.equal(a.erasOut, 2);
  assert.ok(Math.abs(a.rate - 1 / 3) < 1e-9);
  assert.equal(a.status, 'out');
});

test('a validator that joins mid-month is counted from its first era', () => {
  const parts = [era(0, ['b'], [900]), era(1, ['a', 'b'], [900, 900])];
  const s = monthStats(parts, { month: '2026-12', now: DEC + 4 * H });
  const a = s.rows.find((r) => r.key === 'a');
  assert.equal(a.blocksOut, 0);
  assert.equal(a.rate, 1);
  assert.equal(a.firstSeen, parts[1].start);
});

test('a finished month is judged on its final rate only', () => {
  const r = { rate: 0.9801, inSetNow: false, leftMs: -1, allowedMs: 1 };
  assert.equal(classify(r, false), 'reached');
  assert.equal(classify({ ...r, rate: 0.9799 }, false), 'missed');
});

test('little budget left is a warning before it is lost', () => {
  assert.equal(classify({ rate: 0.99, inSetNow: true, leftMs: 0.2 * H, allowedMs: H }, true), 'tight');
  assert.equal(classify({ rate: 0.99, inSetNow: true, leftMs: 0.5 * H, allowedMs: H }, true), 'ok');
});

test('signing now: none of the newest blocks is "not signing"', () => {
  assert.equal(nowStatus({ blocks: 100, signed: 0 }), 'silent');
  assert.equal(nowStatus({ blocks: 100, signed: 85 }), 'partly');
  assert.equal(nowStatus({ blocks: 100, signed: 100 }), 'signing');
  assert.equal(nowStatus(undefined), 'absent');
});

test('days without data are listed as empty, up to the end of the data', () => {
  const parts = [era(0, ['a'], [450]), era(13, ['a'], [900])]; // 1 Dec 00:00 and 2 Dec 02:00
  const s = monthStats(parts, { month: '2026-12', now: DEC + 30 * H });
  const days = dailySeries(s.rows[0], s);
  assert.deepEqual(days.map((d) => d.day), ['2026-12-01', '2026-12-02']);
  assert.equal(days[0].signed, 450);
  assert.ok(Math.abs(days[0].missedMs - 450 * 8000) < 1);
});

test('the running era from live.json is added once, only for its month', () => {
  const done = [era(0, ['a'], [900])];
  const open = era(1, ['a'], [100], { blocks: 100 });
  const monthDoc = encodeMonth('casper-test', '2026-12', done);
  const live = {
    open: [encodeMonth('casper-test', '2026-12', [open]), encodeMonth('casper-test', '2027-01', [{ ...open, era: 9999 }])],
  };
  const parts = monthParts(monthDoc, live, '2026-12');
  assert.deepEqual(parts.map((p) => [p.era, !!p.open]), [[1000, false], [1001, true]]);
  const again = monthParts(encodeMonth('casper-test', '2026-12', [...done, open]), live, '2026-12');
  assert.equal(again.length, 2);
});

test('summary counts on track, at risk and lost', () => {
  const parts = [era(0, ['a', 'b', 'c'], [900, 0, 900]), era(1, ['a', 'c'], [900, 900])];
  const s = monthStats(parts, { month: '2026-12', now: DEC + 4 * H });
  const c = summarize(s, { a: { blocks: 100, signed: 100 }, c: { blocks: 100, signed: 0 } });
  // b missed 2 h and has been out of the set for 2 h: bad, but 98 % is still possible.
  assert.deepEqual(c, { all: 3, ok: 2, risk: 1, lost: 0, out: 1, silentNow: 1 });
});

test('a validator out of the set is only lost once its budget is gone', () => {
  const days = (n) => [era(0, ['a', 'b'], [900, 900]), ...Array.from({ length: n * 12 - 1 }, (_, i) => era(i + 1, ['a'], [900]))];
  const at = (n) => summarize(monthStats(days(n), { month: '2026-12', now: DEC + n * 24 * H }));
  assert.deepEqual(at(0.5), { all: 2, ok: 1, risk: 1, lost: 0, out: 1, silentNow: 0 }); // 10 h missed of 14.9
  assert.deepEqual(at(1), { all: 2, ok: 1, risk: 0, lost: 1, out: 1, silentNow: 0 }); // 22 h
});

test('a finished month below 98 % is lost, whoever was out at its end', () => {
  const parts = [era(0, ['a', 'b'], [900, 900]), era(1, ['a'], [900])];
  const c = summarize(monthStats(parts, { month: '2026-12', now: Date.UTC(2027, 0, 2) }));
  assert.deepEqual(c, { all: 2, ok: 1, risk: 0, lost: 1, out: 0, silentNow: 0 });
});

// ---- quarter

const stats = (running, rows) => ({ running, rows: Object.entries(rows).map(([key, [status, rate]]) => ({ key, status, rate })) });
const states = (entries) => entries.map((e) => e.state);
const name = (m) => ({ '01': 'January', '02': 'February', '03': 'March' })[m.slice(5)];

test('a quarter is three calendar months', () => {
  assert.deepEqual(quarterOf('2026-12'), { label: 'Q4 2026', months: ['2026-10', '2026-11', '2026-12'] });
  assert.deepEqual(quarterOf('2027-01'), { label: 'Q1 2027', months: ['2027-01', '2027-02', '2027-03'] });
  assert.deepEqual(quarterOf('2027-05').months, ['2027-04', '2027-05', '2027-06']);
});

test('quarter: finished, running and coming months', () => {
  const byMonth = new Map([
    ['2027-01', stats(false, { a: ['reached', 0.999], b: ['missed', 0.95] })],
    ['2027-02', stats(true, { a: ['ok', 1], b: ['lost', 0.9] })],
  ]);
  const q = quarterOf('2027-02');
  const a = quarterMonths('a', q, byMonth, ['2027-01', '2027-02']);
  assert.deepEqual(states(a), ['reached', 'ok', 'upcoming']);
  assert.equal(quarterSentence(a, name), '1 of 1 finished month at 98\u00a0% or more. February: on track.');
  const b = quarterMonths('b', q, byMonth, ['2027-01', '2027-02']);
  assert.equal(quarterSentence(b, name), '0 of 1 finished month at 98\u00a0% or more. February: can’t reach 98\u00a0% this month.');
});

test('quarter: months before the page began are not counted, not failed', () => {
  const byMonth = new Map([['2026-12', stats(false, { a: ['reached', 0.9989] })]]);
  const a = quarterMonths('a', quarterOf('2026-12'), byMonth, ['2026-12', '2027-01']);
  assert.deepEqual(states(a), ['uncounted', 'uncounted', 'reached']);
  assert.equal(quarterSentence(a, name), '1 of 1 finished month at 98\u00a0% or more.');
});

test('quarter: out of the set counts after the first month in it, not before', () => {
  const byMonth = new Map([
    ['2027-01', stats(false, { early: ['reached', 1] })],
    ['2027-02', stats(false, { late: ['reached', 1] })],
    ['2027-03', stats(true, { late: ['ok', 1] })],
  ]);
  const months = ['2027-01', '2027-02', '2027-03'];
  const early = quarterMonths('early', quarterOf('2027-03'), byMonth, months);
  assert.deepEqual(states(early), ['reached', 'gone', 'gone']);
  assert.equal(quarterSentence(early, name), '1 of 2 finished months at 98\u00a0% or more. March: out of the validator set.');
  const late = quarterMonths('late', quarterOf('2027-03'), byMonth, months);
  assert.deepEqual(states(late), ['before', 'reached', 'ok']);
  assert.equal(quarterSentence(late, name), '1 of 1 finished month at 98\u00a0% or more. March: on track.');
});

test('quarter: a month that could not be loaded is neither reached nor failed', () => {
  const byMonth = new Map([['2027-02', stats(true, { a: ['ok', 1] })]]);
  const a = quarterMonths('a', quarterOf('2027-02'), byMonth, ['2027-01', '2027-02']);
  assert.deepEqual(states(a), ['unloaded', 'ok', 'upcoming']);
  assert.equal(quarterSentence(a, name), 'February: on track.');
});
