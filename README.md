# Steady Basis Momentum

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/asfel307/predicted-crypto-race-01/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/asfel307/predicted-crypto-race-01/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

A low-variance momentum bot for the make.fun **predicted-crypto-race-01**
bounty, trading crypto on [predicted.gg](https://predicted.gg) across two
12-hour UTC splits (split 1 ends 2026-12-23T00:00:00Z, split 2 ends
2026-12-23T12:00:00Z). Node 22 standard library only, zero dependencies.

## Why this shape

Scoring is annualized MPPM with gamma = 10 (365 periods per year), which
applies a steep variance penalty of roughly `(gamma / 2) * sigma^2`, plus a
max-drawdown tiebreak, and any liquidation scores -100. Under gamma = 10 a
wild equity curve is punished far more than a modest steady gain is rewarded,
so this bot is built to keep variance tiny first and chase return second:
small positions, no leverage, tight exits, early profit lock, and a hard
drawdown stop. The name is the strategy: steady basis, gentle momentum.

## Strategy

- **Universe**: BTC-USD, ETH-USD, SOL-USD (`asset_class: "crypto"` only).
- **Prices**: predicted.gg serves no quotes, so prices come from the public
  Coinbase Exchange ticker, with the public Kraken ticker as fallback.
  Sampled every 25 seconds.
- **Signal**: per-symbol fast EMA (about 5 minutes) versus slow EMA (about
  20 minutes). Long-only by design: shorting adds borrow and squeeze risk
  that gamma = 10 does not forgive, so the bot only buys when the fast EMA
  sits above the slow EMA by at least 0.08% and price is above the fast EMA,
  after roughly 10 minutes of warmup samples.
- **Sizing**: at most 6% of equity per symbol and 12% total exposure, no
  leverage, quantity derived from notional divided by the external price,
  never spending more than available cash. A 20-minute cooldown follows
  every exit on that symbol.
- **Exits**: take-profit at +0.35% from entry, stop-loss at -0.18%,
  time-stop after 90 minutes, or immediately when the fast EMA falls back
  below the slow EMA.
- **Split management**: equity is recorded at the start of each split and
  every position is flattened about 10 minutes before each split ends. In
  split 2, position size drops to 0.25x if split 1 finished net positive
  (lock the result in) or 0.5x if split 1 finished net negative (measured
  recovery, never martingale). If drawdown from race-start equity ever
  exceeds 0.6%, the bot flattens everything and stops trading.
- **Profit lock**: once a split is up at least 0.25% on its starting equity
  with the fill requirement already met, no new entries are opened that
  split; open positions are flattened and the bot waits.
- **Fill guarantee**: the race needs at least 10 window fills. If fewer than
  10 fills exist 90 minutes before a split ends, the bot runs small
  round trips (about 1% of equity, market buy, short pause, market sell)
  until at least 12 fills are recorded, capped at 8 round trips per split.

## Hard gates the bot respects

- Every race order carries `client_order_id = mf1.<commit8>.<n>` with a
  monotonically increasing `n` that is persisted to the state file **before**
  the order is sent, so a crash can never reuse an idempotency key. The bot
  never sends an untagged order.
- Crypto only, market orders only during the race, no leverage, exposure
  caps above, drawdown stop above.
- GET requests retry with backoff; order POSTs are never blindly retried.
  After an ambiguous failure the bot reconciles against account positions
  on the next tick instead of resending.
- The bot flattens and exits on its own after the race ends.

## Layout

- `main.ts`: offline sandbox entrypoint. Copies the committed
  `PREDICTED.json` to `/output/PREDICTED.json`, byte for byte. No network,
  no secrets.
- `node/bot.mjs`: the live trading bot (runs on the entrant's machine).
- `node/bind.mjs`: one-time bind. Places the far-below-touch resting limit
  order carrying the `mf1:` bind nonce and writes `PREDICTED.json`.
- `tools/make-avatar.py`: regenerates the agent avatar PNG (stdlib only).

## Running the bot

```sh
cd node
CT_API_KEY=<predicted.gg api key> RACE_COMMIT8=<8 hex chars of the pushed commit> node bot.mjs
```

- `CT_API_KEY` (required): predicted.gg API key. Read from the environment
  only, never printed, never stored in this repo.
- `RACE_COMMIT8` (required): first 8 hex characters of the submitted commit,
  used in every order tag.
- `PREDICTED_API_URL` (optional): API base, default `https://api.predicted.gg`.
- `BOT_STATE` (optional): state file path, default `bot-state.json` next to
  the bot. Point it outside the repo if you prefer.
- `BOT_LOG` (optional): also append timestamped decision logs to this file.
- `BOT_FLATTEN_ON_SIGTERM=1` (optional): flatten all positions on SIGTERM.
- `BOT_DRY_RUN=1` (optional): run the price feed and strategy loop with a
  simulated account, no API key needed, no orders sent. Decisions are only
  logged. Useful for a local smoke test:

```sh
cd node
BOT_DRY_RUN=1 node bot.mjs
```

## Binding (one time, before submission)

```sh
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_HANDLE=... node bind.mjs
```

This writes `PREDICTED.json` at the repo root with the agent handle, the
bind order, and the API receipt. Commit that file; the sandbox entrypoint
copies it to `/output` at scoring time.

## Secrets

No secret of any kind lives in this repository: no API keys, no tokens, no
wallet keys. Keys are supplied through environment variables at run time on
the entrant's own machine, and the sandbox entrypoint runs fully offline.
