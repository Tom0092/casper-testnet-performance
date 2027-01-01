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
| Quarter | One mark per calendar month of the quarter: reached, on track, missed, or still to come |

Select a validator (or link to it with `?key=<public key>`) for its quarter with
the rate of each month, its daily chart, the eras in which it missed blocks and
how many blocks it proposed.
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
- **Quarters are calendar quarters.** Under the
  [program rules for July to December 2026](https://forum.casper.network/t/cvv010-incentivized-testnet-proposal-casper-network-testnet-rewards-program-july-01-dec-31-2026/1575),
  rewards are paid per month and settled each quarter, and a validator that falls
  below 98 % is out for the rest of it. This page doesn't know who is in the
  program, so it only shows which months reached 98 %. Months before it began
  (December 2026) are shown as not counted.
- **If the chain stops, nobody misses anything:** no blocks are made, so there is
  nothing to sign.

**This is not the program's own figure.** The program measures "on-chain
performance" and publishes its list each quarter. This page counts one clear
thing, signatures, so operators see trouble early and can check that list.

## Where the data comes from

A GitHub workflow runs every hour, reads the new blocks from the public testnet
RPC (`node.testnet.casper.network`), updates the data and publishes the page.
GitHub skips most scheduled runs, so a small server of mine starts the workflow every
hour as well. The next run reads everything that was missed, so only freshness
suffers. The data lives on the `data` branch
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

## Get a message when it stops signing

The alert looks at your validator in this page's data and sends a Telegram or
[ntfy](https://ntfy.sh) message when something changed:

- it stopped signing, misses signatures (fewer than 90 of the newest 100 blocks),
  dropped out of the validator set, or signs again; a long outage is repeated every
  six hours
- it missed a quarter of an hour or more since the last check, even if it signs again
  by now
- half, three quarters or all of the month's 2 % is used
- the data is more than six hours old or can't be read, so nobody is watching

It only reads this public page. It needs no access to your node and no private key.
There are two ways to run it:

| | Computer of your own | GitHub workflow |
|---|---|---|
| Looks | every hour | about every 6 hours, sometimes only after 11 |
| Needs | a second computer that is always on | a GitHub account |

### On a computer of your own

Take one that is **not your node**, best on another line: if the node's host or its
connection goes down, an alert that runs there goes down with it. A Raspberry Pi or a
small rented server is enough. It needs Node.js 20 or newer, `git` and `curl`.

```sh
cd ~ && git clone https://github.com/Tom0092/casper-testnet-performance
mkdir -p ~/.config && touch ~/.config/casper-alert.env && chmod 600 ~/.config/casper-alert.env
```

Put your settings into `~/.config/casper-alert.env`, for ntfy, Telegram or both:

```sh
VALIDATOR_KEY=<your public key>
NTFY_URL=https://ntfy.sh/<a long random topic>
TELEGRAM_BOT_TOKEN=<token>
TELEGRAM_CHAT_ID=<chat id>
```

Send yourself a test message, and do so again whenever you change a setting:

```sh
~/casper-testnet-performance/scripts/alert-cron.sh --test
```

Then let it run every hour with `crontab -e`:

```
40 * * * * $HOME/casper-testnet-performance/scripts/alert-cron.sh
```

If you only have the node's host, run it there and use the workflow as well: the
script notices that the node hangs, the workflow that the whole host is gone.

### As a GitHub workflow

[`examples/validator-alert.yml`](examples/validator-alert.yml) goes into a repository of
your own. Setup takes three steps, written at the top of the file: copy it, set your
public key and the Telegram or ntfy secrets, run it once. A run started by hand always
sends a message with the current state, so repeat it whenever you change a setting.

- **It is slow.** The file asks for a run every hour, but GitHub skips most of them: in
  this repository the same schedule ran 60 times in 15 days, about every 6 hours, with
  gaps of up to 11. Yours may differ.
- **Your secrets stay in your repository.** Only the last step gets them, and it is
  plain `curl`. The code from here is pinned to one commit; update it when you like.
- **Use a private repository** if you can: GitHub switches off scheduled workflows in
  public repositories after 60 days without activity. Even if every hourly run started,
  they would cost about $4.50 of the $12 of compute that GitHub Free includes each month
  (prices of January 2027).

Neither way replaces monitoring on the node: the data itself is up to an hour old.

### If no message arrives

**ntfy topic names are case-sensitive.** The name in `NTFY_URL` and the one you subscribe
to in the app must match letter by letter. ntfy accepts a message for any name, so a typo
gives no error: the run looks fine and the message goes to a topic nobody reads.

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
scripts/     check.mjs: one validator's verdict in the terminal; alert.mjs and
             alert-logic.mjs: what changed since the last run; alert-cron.sh: sends
             it, for cron; source.mjs: reads the data for both
examples/    validator-alert.yml: the alert as a workflow for your own repository
test/        unit tests for the count, the month files, the budget, the quarter and
             the alerts
```

`npm test` runs the tests.

## License

MIT. Not affiliated with the Casper Association.
