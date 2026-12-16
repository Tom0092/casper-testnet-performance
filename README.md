# Casper testnet: 98 % check

**[tom0092.github.io/casper-testnet-performance](https://tom0092.github.io/casper-testnet-performance/)**

The Casper Testnet Rewards Program pays a TTL validator for a month only if its
on-chain performance stays at 98 % or more. That leaves about 14.9 hours of
trouble in a 31-day month. This page answers, for every validator on
`casper-test`: **how much of that budget is gone, and am I signing right now?**

It counts finality signatures block by block from the chain. Nothing to install,
no registration, no agent on your node.

## What it shows

For the running month (UTC) and every month before it, per validator:

| Column | Meaning |
|---|---|
| This month | Share of blocks it signed, from its first era in the validator set this month |
| Without signatures | Missed blocks times the average block time |
| Budget left | 2 % of the month's blocks minus the blocks missed so far, as time. Below zero, 98 % is out of reach this month |
| Newest blocks | Signatures in the newest 100 blocks that are final for this count |
| Status | On track · Little budget left (under a quarter) · Below 98 % so far · Can't reach 98 % this month · Out of the validator set |

Select a validator (or link to it with `?key=<public key>`) for its daily
chart, the eras in which it missed blocks and how many blocks it proposed.
A scheduled upgrade is shown at the top with its activation era.

## How it is counted

Every Casper 2.x block carries `rewarded_signatures`: for each of the 6 blocks
before it, a bitmap over that block's era validators (sorted by public key, most
significant bit first) of the finality signatures it includes. Each signature is
rewarded once, so the 6 blocks after a block say exactly who signed it. A late
signature still counts as signed; how many came in the very next block is shown
separately. Signatures for the last blocks of an era arrive in the first blocks of
the next one and are matched against the old era's validator set.

- **Months are UTC calendar months.** An era that runs over midnight at the end of
  a month is split by block time.
- **Counting starts with a validator's first era in the set that month.** Eras after
  that in which it is not in the set count as missed: a validator that the chain
  marked inactive, or that lost its bid, is not validating.
- **Budget:** the rest of the month is estimated at the current block time. A
  missed block stays missed, so the budget only shrinks.
- **If the chain stops, nobody misses anything:** no blocks are made, so there is
  nothing to sign.

**This is not the program's own figure.** The program measures "on-chain
performance" and publishes its list each quarter. This page counts one clear
thing, signatures, so operators see trouble early and can check that list.

## Where the data comes from

A GitHub workflow runs every hour, reads the new blocks from the public testnet
RPC (`node.testnet.casper.network`), updates the data and publishes the page.
GitHub starts scheduled runs late now and then; the next run reads everything
that was missed, so only freshness suffers. The data lives on the `data` branch
and is served with the page:

| File | Content |
|---|---|
| `data/index.json` | Months with data, where counting started |
| `data/months/YYYY-MM.json` | One entry per era (or part of an era) in that month: blocks, and per validator signed, signed in the next block, proposed; inactive validators and equivocators from the switch block |
| `data/live.json` | Newest block, protocol version, next upgrade, the newest 100 final blocks per validator and the era still running |

Keys are listed once per month file and referenced by index (`v`), with the
counts in the same order (`s` signed, `e` in the next block, `p` proposed).

### Load on the public endpoint

About 450 blocks an hour, one `chain_get_block` call each, at most 3 at a time.
The endpoint does not allow browser requests (no CORS), which is why the data is
collected by the workflow and not by the page.

## Check your own validator

```sh
git clone https://github.com/Tom0092/casper-testnet-performance
cd casper-testnet-performance
npm run check -- <your public key>        # exit code 1 if at risk or not signing
npm run check -- <key> --month 2026-12    # a past month
```

Node.js 20 or newer, no dependencies. The exit code makes it usable from cron or
a monitoring check.

## Count it yourself

The collector works against any node's JSON-RPC (the sidecar, port 7777):

```sh
npm run collect -- --rpc http://127.0.0.1:7777/rpc --data ./data --from 2026-12-01
```

`--from` (UTC date) is only read on the first run; later runs continue where the
last one stopped. Your own node answers much faster than the public endpoint.
Serve `site/` with the `data` directory inside it to see the page.

## Layout

```
collector/   chain.mjs (RPC and block format), tally.mjs (the count), store.mjs
             (data files), collect.mjs (the run)
site/        the page: index.html, app.js, logic.js (month figures and budget,
             shared with the check), format.js, style.css, fonts/
scripts/     check.mjs: one validator's verdict in the terminal
test/        unit tests for the count, the month files and the budget
```

`npm test` runs the tests.

## License

MIT. Not affiliated with the Casper Association.
