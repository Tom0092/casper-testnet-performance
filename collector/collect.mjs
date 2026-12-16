#!/usr/bin/env node
// Reads every new block from a Casper node and updates the data files of the page.
//
//   node collector/collect.mjs --data ./data [--rpc http://127.0.0.1:7777/rpc] [--from 2026-12-01]
//
// --from is only used on the first run (no state yet): counting starts with the first
// block at or after that time (UTC). Later runs continue where the last one stopped and
// read each era until its switch block plus 6 blocks, because the signatures for the
// last blocks of an era are included in the first blocks of the next one.
//
// Against the public node this is slow (one era is about 900 blocks, ~0.7 s each).
// Point it at your own node's sidecar for anything beyond a test.

import { parseArgs } from 'node:util';
import { join } from 'node:path';
import {
  blocksFrom,
  createRpc,
  firstHeightAtOrAfter,
  getStatus,
  validatorSetOfEra,
} from './chain.mjs';
import { DELAY, Tally } from './tally.mjs';
import { decodeMonth, encodeMonth, mergeParts, monthPath, readJson, writeJson } from './store.mjs';

const { values: opt } = parseArgs({
  options: {
    data: { type: 'string', default: 'data' },
    rpc: { type: 'string', default: process.env.CASPER_RPC ?? 'https://node.testnet.casper.network/rpc' },
    from: { type: 'string' },
    'max-blocks': { type: 'string' },
    concurrency: { type: 'string', default: '4' },
    quiet: { type: 'boolean', default: false },
  },
});

const log = (...args) => {
  if (!opt.quiet) console.log(new Date().toISOString(), ...args);
};

// The "now" view: how each validator did in the newest final blocks.
const RECENT_BLOCKS = 100;

async function main() {
  const rpc = createRpc(opt.rpc, { concurrency: Number(opt.concurrency) });
  const status = await getStatus(rpc);
  if (!status.tipHeight) throw new Error('the node reports no blocks yet');
  const tip = status.tipHeight;

  const statePath = join(opt.data, 'state.json');
  let state = await readJson(statePath);
  if (state && state.network !== status.chain) {
    throw new Error(`data is for ${state.network}, the node is on ${status.chain}`);
  }

  if (!state) {
    if (!opt.from) throw new Error('first run: give --from YYYY-MM-DD (UTC) where counting starts');
    const fromTs = Date.parse(`${opt.from}T00:00:00Z`);
    const firstAfter = await firstHeightAtOrAfter(rpc, fromTs, tip);
    const firstBlockEra = (await rpc.call('chain_get_block', { block_identifier: { Height: firstAfter } }))
      .block_with_signatures.block.Version2.header.era_id;
    const set = await validatorSetOfEra(rpc, firstBlockEra, tip);
    state = {
      network: status.chain,
      from: new Date(fromTs).toISOString(),
      next: set.firstHeight,
      sets: { [firstBlockEra]: set.keys },
    };
    log(`first run: counting from ${state.from}, era ${firstBlockEra} starts at block ${set.firstHeight}`);
  }

  // Read a little before the resume point as well, so the "now" view always has the
  // newest RECENT_BLOCKS final blocks even right after an era change. Those blocks
  // were counted before and are not counted again.
  const maxBlocks = opt['max-blocks'] ? Number(opt['max-blocks']) : Infinity;
  const last = Math.min(tip, state.next + maxBlocks - 1);
  let start = state.next;
  const recentStart = last - RECENT_BLOCKS - DELAY - 1;
  const sets = new Map(Object.entries(state.sets).map(([era, keys]) => [Number(era), keys]));
  if (recentStart < start) {
    const earlier = await rpc.call('chain_get_block', { block_identifier: { Height: Math.max(0, recentStart) } });
    const era = earlier.block_with_signatures.block.Version2.header.era_id;
    for (let e = era; e < Math.min(...sets.keys()); e += 1) {
      sets.set(e, (await validatorSetOfEra(rpc, e, tip)).keys);
    }
    start = Math.max(0, recentStart);
  }

  const tally = new Tally({
    sets,
    countFrom: Date.parse(state.from),
    countFromHeight: state.next,
    recentSize: RECENT_BLOCKS,
  });

  log(`reading blocks ${start}..${last} (tip ${tip}) from ${opt.rpc}`);
  const t0 = Date.now();
  let count = 0;
  for await (const block of blocksFrom(rpc, start, last)) {
    tally.add(block);
    count += 1;
    if (count % 5000 === 0) {
      const rate = count / ((Date.now() - t0) / 1000);
      log(`${count} blocks, ${rate.toFixed(0)} per second, at ${block.height}`);
    }
  }

  // Complete eras go into their month files.
  const done = tally.takeCompleted();
  const byMonth = new Map();
  for (const part of done) {
    if (!byMonth.has(part.month)) byMonth.set(part.month, []);
    byMonth.get(part.month).push(part);
  }
  for (const [month, parts] of byMonth) {
    const path = monthPath(opt.data, month);
    const old = await readJson(path);
    const merged = mergeParts(old ? decodeMonth(old) : [], parts);
    await writeJson(path, encodeMonth(status.chain, month, merged));
  }

  // The state file goes last: if anything above fails, the next run repeats these eras.
  const next = tally.resumeHeight();
  // Keep the set of the era before as well: the next run reads a few of its blocks again.
  const nextEra = [...tally.eraFirst].find(([, height]) => height === next)?.[0] ?? Math.max(...tally.sets.keys());
  const keepEras = [...tally.sets.keys()].filter((era) => era >= nextEra - 1);
  state = {
    ...state,
    next,
    sets: Object.fromEntries(keepEras.map((era) => [era, tally.sets.get(era)])),
  };

  const recent = tally.recentWindow();
  const open = tally.openParts();
  const live = {
    format: 1,
    network: status.chain,
    updated: new Date().toISOString(),
    node: {
      protocol: status.protocol,
      build: status.build,
      nextUpgrade: status.nextUpgrade,
    },
    tip: { height: tip, era: status.tipEra, time: status.tipTs ? new Date(status.tipTs).toISOString() : null },
    final: tally.finalHeight,
    recent: {
      from: recent.from,
      to: recent.to,
      start: recent.fromTs ? new Date(recent.fromTs).toISOString() : null,
      end: recent.toTs ? new Date(recent.toTs).toISOString() : null,
      validators: Object.fromEntries(
        [...recent.stats].map(([key, s]) => {
          const ls = tally.lastSigned.get(key);
          return [key, { blocks: s.blocks, signed: s.signed, lastSigned: ls ? ls.height : null }];
        }),
      ),
    },
    // The era still running, as far as its blocks are final: one month document per
    // part (an era can run over the end of a month), same shape as the month files.
    open: open.map((part) => encodeMonth(status.chain, part.month, [part])),
  };

  const months = await monthList(opt.data, state, byMonth);
  const index = {
    format: 1,
    network: status.chain,
    updated: live.updated,
    from: state.from,
    months,
  };

  await writeJson(join(opt.data, 'live.json'), live);
  await writeJson(join(opt.data, 'index.json'), index);
  await writeJson(statePath, state);

  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  log(`done: ${count} blocks in ${secs} s, ${done.length} era records written, next run starts at ${next}`);
}

async function monthList(dir, state, touched) {
  const old = (await readJson(join(dir, 'index.json')))?.months ?? [];
  const byName = new Map(old.map((m) => [m.month, m]));
  for (const month of touched.keys()) {
    const doc = await readJson(monthPath(dir, month));
    const eras = doc.eras;
    byName.set(month, {
      month,
      eras: eras.length,
      blocks: eras.reduce((sum, e) => sum + e.blocks, 0),
      start: eras[0].start,
      end: eras[eras.length - 1].end,
    });
  }
  return [...byName.values()].sort((a, b) => a.month.localeCompare(b.month));
}

main().catch((err) => {
  console.error(new Date().toISOString(), 'failed:', err.message);
  process.exitCode = 1;
});
