import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GAP_MS, REMIND_MS, STALE_MS, decide, observe, unreadable } from '../scripts/alert-logic.mjs';

const H = 3_600_000;
const KEY = `01${'ab'.repeat(32)}`;
const T0 = Date.UTC(2027, 0, 10);
const ALLOWED = 14.88 * H;

const BLOCK = 8000;
const month1 = (ms, used = 0) => ({
  rows: [{ key: KEY, rate: 0.99, leftMs: (1 - used) * ALLOWED, allowedMs: ALLOWED, blocksIn: 300_000, blocksOut: 0, signed: 300_000 - Math.round(ms / BLOCK), totalMissedMs: ms }],
});

// One run: how many of the newest 100 blocks are signed (null: not in the set), how much
// of the month's 2 % is used, how old the data is, how long it was silent this month.
function seen(now, { signed = 100, used = 0, age = 0.5 * H, month = '2027-01', inSet = true, missed = 0, before = null } = {}) {
  return observe(
    {
      key: KEY,
      month,
      live: {
        updated: new Date(now - age).toISOString(),
        recent: { validators: signed === null ? {} : { [KEY]: { blocks: 100, signed, lastSigned: 10_346_115 } } },
      },
      stats: inSet ? month1(missed, used) : { rows: [] },
      before,
    },
    now,
  );
}

// Runs the steps one after the other, an hour apart, and returns the titles sent.
function play(steps, every = H) {
  let state = null;
  return steps.map((step, i) => {
    const now = T0 + i * every;
    const out = decide(state, seen(now, step), now);
    state = JSON.parse(JSON.stringify(out.state)); // as it comes back from the file
    return out.message?.title.replace('Casper testnet: ', '') ?? null;
  });
}

test('the first run says that alerts work, then silence while all is well', () => {
  assert.deepEqual(play([{}, {}, {}]), ['alerts are on, signing', null, null]);
});

test('an outage is reported once, and its end', () => {
  assert.deepEqual(play([{}, { signed: 0 }, { signed: 0 }, {}, {}]), ['alerts are on, signing', 'not signing', null, 'signing again', null]);
});

test('a long outage is repeated every six hours', () => {
  const out = play([{}, ...Array(13).fill({ signed: 0 })]);
  assert.deepEqual(out.flatMap((t, i) => (t ? [[i, t]] : [])), [
    [0, 'alerts are on, signing'],
    [1, 'not signing'],
    [1 + REMIND_MS / H, 'still not signing'],
    [1 + (2 * REMIND_MS) / H, 'still not signing'],
  ]);
});

test('gaps, silence and dropping out of the set are different messages', () => {
  assert.deepEqual(play([{}, { signed: 70 }, { signed: 0 }, { signed: null }]), [
    'alerts are on, signing',
    'missing signatures',
    'not signing',
    'not in the validator set',
  ]);
});

test('each budget stage is reported once a month, also when the forecast wobbles', () => {
  assert.deepEqual(play([{}, { used: 0.49 }, { used: 0.5 }, { used: 0.499 }, { used: 0.501 }, { used: 0.8 }, { used: 1.01 }, { used: 1.02 }]), [
    'alerts are on, signing',
    null,
    'budget running low',
    null,
    null,
    'budget running low',
    '98 % out of reach',
    null,
  ]);
});

test('a new month starts with a new budget', () => {
  assert.deepEqual(play([{ used: 0.6 }, { used: 0.6 }, { month: '2027-02' }, { month: '2027-02', used: 0.55 }]), [
    'alerts are on, signing',
    null,
    null,
    'budget running low',
  ]);
});

test('an outage that also uses up the budget is one message with both', () => {
  const first = decide(null, seen(T0), T0);
  const { message } = decide(first.state, seen(T0 + H, { signed: 0, used: 0.55 }), T0 + H);
  assert.equal(message.title, 'Casper testnet: not signing');
  assert.match(message.text, /Not signing: none of the newest 100 blocks/);
  assert.match(message.text, /55 % of this month's 2 % is used/);
  assert.match(message.text, new RegExp(`\\?key=${KEY}$`));
});

test('old data is never taken for a healthy validator', () => {
  const old = { age: STALE_MS };
  assert.deepEqual(play([{}, old, old, {}]), ['alerts are on, signing', 'no fresh data', null, 'fresh data again, signing']);
  // Silent before and after the gap: the outage is not forgotten.
  assert.deepEqual(play([{}, { signed: 0 }, old, { signed: 0 }]), ['alerts are on, signing', 'not signing', 'no fresh data', 'fresh data again, not signing']);
  assert.deepEqual(play([{}, { signed: 0 }, old, {}]).at(-1), 'signing again');
});

test('a first run on old data says so, the next one reports the real state', () => {
  assert.deepEqual(play([{ age: 2 * STALE_MS }, {}]), ['no fresh data', 'signing']);
  const { message } = decide(null, { ...seen(T0), updated: NaN, stale: true }, T0);
  assert.match(message.text, /The data has no date/);
});

test('a validator outside the set all month is reported without numbers', () => {
  const { message, state } = decide(null, seen(T0, { signed: null, inSet: false }), T0);
  assert.match(message.text, /Not in the validator set\.\n2027-01: not in the validator set so far\./);
  assert.equal(state.stage, 0);
});

test('another key starts over', () => {
  const first = decide(null, seen(T0), T0);
  const other = decide({ ...first.state, key: 'x' }, seen(T0 + H), T0 + H);
  assert.equal(other.message.title, 'Casper testnet: alerts are on, signing');
});

test('an outage that begins and ends between two runs is reported', () => {
  const steps = [{}, { missed: 5 * H }, { missed: 5 * H }, { missed: 5 * H + GAP_MS - BLOCK }, { missed: 5 * H + 2 * GAP_MS }];
  assert.deepEqual(play(steps, 6 * H), ['alerts are on, signing', 'signing again after a gap', null, null, 'signing again after a gap']);
  const first = decide(null, seen(T0), T0);
  const { message } = decide(first.state, seen(T0 + 6 * H, { missed: 5 * H }), T0 + 6 * H);
  assert.match(message.text, /Signing: 100 of the newest 100 blocks\.\nSince the last check, on data from 6 h 30 min ago, it missed about 5\.0 h of signatures\./);
});

test('the time missed is part of the messages about an outage, not a reason to repeat them', () => {
  const steps = [{}, { signed: 0, missed: 1 * H }, { signed: 0, missed: 2 * H }, { missed: 2.5 * H }, { missed: 2.5 * H }];
  assert.deepEqual(play(steps), ['alerts are on, signing', 'not signing', null, 'signing again', null]);
  const first = decide(null, seen(T0), T0);
  assert.match(decide(first.state, seen(T0 + H, { signed: 0, missed: H }), T0 + H).message.text, /it missed about 1\.0 h/);
});

test('what was missed before the alerts were on is not reported', () => {
  const { message, state } = decide(null, seen(T0, { missed: 4 * H }), T0);
  assert.doesNotMatch(message.text, /Since the last check/);
  assert.equal(decide(state, seen(T0 + H, { missed: 4 * H }), T0 + H).message, null);
});

test('an outage over the end of a month counts on both sides', () => {
  const first = decide(null, seen(T0, { missed: 1 * H }), T0);
  const next = { month: '2027-02', missed: 2 * H, before: month1(4 * H) };
  assert.match(decide(first.state, seen(T0 + 6 * H, next), T0 + 6 * H).message.text, /it missed about 5\.0 h/);
  // Nothing missed on either side: the smaller count of the new month is not a change.
  assert.equal(decide(first.state, seen(T0 + 6 * H, { month: '2027-02', before: month1(1 * H) }), T0 + 6 * H).message, null);
});

test('time missed while the data was old is reported once it is fresh', () => {
  const steps = [{}, { age: STALE_MS }, { missed: 3 * H }];
  assert.deepEqual(play(steps), ['alerts are on, signing', 'no fresh data', 'fresh data again, signing']);
  const first = decide(null, seen(T0), T0);
  const stale = decide(first.state, seen(T0 + H, { age: STALE_MS }), T0 + H);
  assert.match(decide(stale.state, seen(T0 + 2 * H, { missed: 3 * H }), T0 + 2 * H).message.text, /it missed about 3\.0 h/);
});

test('a page that can no longer be read is reported once, without made-up numbers', () => {
  const first = decide(null, seen(T0), T0);
  const later = T0 + 7 * H;
  const gone = decide(first.state, unreadable(first.state), later);
  assert.equal(gone.message.title, 'Casper testnet: no fresh data');
  assert.match(gone.message.text, /can't be read, the last data was from 7 h 30 min ago/);
  assert.doesNotMatch(gone.message.text, /2027-01/);
  assert.equal(decide(gone.state, unreadable(gone.state), later + H).message, null);
  assert.equal(decide(gone.state, seen(later + 2 * H), later + 2 * H).message.title, 'Casper testnet: fresh data again, signing');
});

test('a test always sends a message and changes nothing else', () => {
  const test = { test: true };
  assert.equal(decide(null, seen(T0), T0, test).message.title, 'Casper testnet: alerts are on, signing');
  const { state } = decide(null, seen(T0), T0);
  const now = T0 + H;
  const again = decide(state, seen(now), now, test);
  assert.equal(again.message.title, 'Casper testnet: test, signing');
  assert.match(again.message.text, /This is a test, messages arrive\. Signing: 100 of the newest 100 blocks\./);
  assert.deepEqual({ ...again.state, saidAt: 0 }, { ...decide(state, seen(now), now).state, saidAt: 0 });
  // Real news is sent as such, not as a test.
  assert.equal(decide(state, seen(now, { signed: 0 }), now, test).message.title, 'Casper testnet: not signing');
  // The end of the outage is still reported after a test during it.
  const out = decide(state, seen(now, { signed: 0 }), now).state;
  const tested = decide(out, seen(now + H, { signed: 0 }), now + H, test);
  assert.equal(tested.message.title, 'Casper testnet: test, not signing');
  assert.equal(decide(tested.state, seen(now + 2 * H), now + 2 * H).message.title, 'Casper testnet: signing again');
});

test('a test on old data says that too', () => {
  const stale = decide(null, seen(T0, { age: STALE_MS }), T0).state;
  const { message } = decide(stale, seen(T0 + H, { age: STALE_MS + H }), T0 + H, { test: true });
  assert.equal(message.title, 'Casper testnet: test, still no fresh data');
  assert.match(message.text, /The data is from 7 h ago\./);
});
