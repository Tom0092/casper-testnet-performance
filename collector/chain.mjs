// Reading Casper 2.x blocks over JSON-RPC (the sidecar, port 7777 on a node).
// Only what the tally needs: height, era, time, proposer, the rewarded signature
// bitmaps and the era end of switch blocks.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createRpc(url, { concurrency = 4, timeoutMs = 30_000, retries = 3 } = {}) {
  let active = 0;
  const waiting = [];

  async function acquire() {
    if (active < concurrency) {
      active += 1;
      return;
    }
    await new Promise((resolve) => waiting.push(resolve));
    active += 1;
  }

  function release() {
    active -= 1;
    const next = waiting.shift();
    if (next) next();
  }

  async function call(method, params = {}) {
    await acquire();
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
          const body = await res.json();
          if (body.error) {
            const err = new Error(`${method}: ${body.error.message}${body.error.data ? ` (${body.error.data})` : ''}`);
            err.rpc = body.error;
            throw err;
          }
          return body.result;
        } catch (err) {
          // An RPC error is the node's answer (block not there yet, bad params), not a hiccup.
          if (err.rpc || attempt >= retries) throw err;
          await sleep(1000 * 2 ** attempt);
        }
      }
    } finally {
      release();
    }
  }

  return { call };
}

// Keys come as hex; some tools print them with mixed-case checksums. The node orders
// validators by key bytes (tag byte first), which is the order of lowercase hex.
// Anything but hex is refused: the keys go into public files. No check on the length or
// the tag byte, because the block right after an upgrade is proposed by the system key "00".
export function normKey(key) {
  const k = String(key).toLowerCase();
  if (!/^[0-9a-f]{2,68}$/.test(k)) throw new Error('the node sent a malformed public key');
  return k;
}

// The time names the month file, so a wrong one would leave a bogus month on the page.
function blockTime(timestamp) {
  const ts = Date.parse(timestamp);
  if (!(ts <= Date.now() + 3_600_000)) throw new Error('the node sent a block with an impossible time');
  return ts;
}

export function normalizeBlock(result) {
  const wrapper = result?.block_with_signatures?.block;
  const inner = wrapper?.Version2;
  if (!inner) {
    const kind = wrapper ? Object.keys(wrapper)[0] : 'nothing';
    throw new Error(`expected a Version2 block, got ${kind}`);
  }
  const { header, body } = inner;
  const end = header.era_end;
  return {
    height: header.height,
    era: header.era_id,
    ts: blockTime(header.timestamp),
    proposer: normKey(header.proposer),
    // rewarded[k] holds the signatures for block height - 1 - k, as a bitmap over the
    // validator set of that block's era, sorted by key, most significant bit first.
    rewarded: body.rewarded_signatures ?? [],
    eraEnd: end
      ? {
          nextValidators: end.next_era_validator_weights.map((w) => normKey(w.validator)).sort(),
          inactive: (end.inactive_validators ?? []).map(normKey).sort(),
          equivocators: (end.equivocators ?? []).map(normKey).sort(),
        }
      : null,
  };
}

export async function getBlock(rpc, height) {
  const result = await rpc.call('chain_get_block', { block_identifier: { Height: height } });
  return normalizeBlock(result);
}

export async function getStatus(rpc) {
  const s = await rpc.call('info_get_status');
  const last = s.last_added_block_info ?? {};
  // Only chain facts. The status also lists the node's peers and addresses, which stay out.
  return {
    chain: s.chainspec_name,
    protocol: s.protocol_version ?? s.api_version,
    build: s.build_version,
    tipHeight: last.height,
    tipEra: last.era_id,
    tipTs: last.timestamp ? Date.parse(last.timestamp) : null,
    nextUpgrade: s.next_upgrade
      ? { activationEra: s.next_upgrade.activation_point, protocol: s.next_upgrade.protocol_version }
      : null,
  };
}

// First height whose block satisfies pred, pred false before and true after (monotone).
// lo must fail the predicate, hi must pass it.
export async function firstHeight(rpc, lo, hi, pred) {
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (pred(await getBlock(rpc, mid))) hi = mid;
    else lo = mid;
  }
  return hi;
}

// About 900 blocks per two-hour era on the testnet; only used to bracket the search.
const BLOCKS_PER_ERA_GUESS = 900;

export async function firstHeightOfEra(rpc, era, tipHeight) {
  let hi = tipHeight;
  let hiBlock = await getBlock(rpc, hi);
  if (hiBlock.era < era) throw new Error(`era ${era} has not started (tip is in era ${hiBlock.era})`);
  let lo = Math.max(0, hi - (hiBlock.era - era + 1) * BLOCKS_PER_ERA_GUESS);
  let loBlock = await getBlock(rpc, lo);
  while (loBlock.era >= era && lo > 0) {
    hi = lo;
    lo = Math.max(0, lo - 4 * BLOCKS_PER_ERA_GUESS);
    loBlock = await getBlock(rpc, lo);
  }
  if (loBlock.era >= era) return lo;
  return firstHeight(rpc, lo, hi, (b) => b.era >= era);
}

export async function firstHeightAtOrAfter(rpc, ts, tipHeight) {
  const tip = await getBlock(rpc, tipHeight);
  if (tip.ts < ts) throw new Error(`no block at or after ${new Date(ts).toISOString()} yet`);
  let lo = Math.max(0, tipHeight - Math.ceil((tip.ts - ts) / 8000) - 1000);
  let loBlock = await getBlock(rpc, lo);
  while (loBlock.ts >= ts && lo > 0) {
    lo = Math.max(0, lo - 20_000);
    loBlock = await getBlock(rpc, lo);
  }
  if (loBlock.ts >= ts) return lo;
  return firstHeight(rpc, lo, tipHeight, (b) => b.ts >= ts);
}

// The validator set of an era is announced in the switch block that ends the era before.
export async function validatorSetOfEra(rpc, era, tipHeight) {
  const first = await firstHeightOfEra(rpc, era, tipHeight);
  const switchBlock = await getBlock(rpc, first - 1);
  if (!switchBlock.eraEnd || switchBlock.era !== era - 1) {
    throw new Error(`block ${first - 1} is not the switch block of era ${era - 1}`);
  }
  return { firstHeight: first, keys: switchBlock.eraEnd.nextValidators };
}

// Fetch heights in order, a window at a time, so a run can stop cleanly at any block.
export async function* blocksFrom(rpc, start, end, window = 64) {
  for (let h = start; h <= end; h += window) {
    const last = Math.min(end, h + window - 1);
    const batch = await Promise.all(
      Array.from({ length: last - h + 1 }, (_, i) => getBlock(rpc, h + i)),
    );
    yield* batch;
  }
}
