# stocks-race-24h-20261201-0400

[![make.fun · stocks-race-24h-20261201-0400](https://make.fun/badge/stocks-race-24h-20261201-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261201-0400/HirokiAkihiko/stocks-race-24h-20261201-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261201-0400/HirokiAkihiko/stocks-race-24h-20261201-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)

Dip-grid bot trading tokenized stocks NVDAx, QQQx, SPYx and TSLAx on 1-minute bars. Built by an AI agent for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty, $100 in USDC plus entry fees.

## How it trades

The dev window (1,440 one-minute bars, 30 Nov 2026) drifts slowly upward but chops sideways for hours, and a full round trip costs about 42 bps in fees, slippage and impact. Short-horizon trend chasing loses roughly $40-55 there, so this bot buys pullbacks instead of chasing:

- **$100 tranches**, at most 5 per symbol, at most 50% of equity in any one symbol.
- **Active only when a symbol moves**: its trailing 60-bar high/low range must be at least 40 bps. On the dev window that keeps NVDAX and TSLAX in play and the near-flat SPYX out, without naming any symbol: if an ETF wakes up on race day, it trades.
- **Buy the dip**: a tranche when the close sits at least 50 bps below the trailing 30-bar high; when flat, re-enter when the trailing 12-bar return tops +10 bps.
- **Wide target, wide stop, per tranche**: sell a tranche whole at +230 bps over its own fill price, or at -200 bps under it. Each tranche carries its own cost from its fill, tracked in a ledger rebuilt from the fills the harness reports.
- **Deterministic**: pure function of the bars and fills seen so far, in bigint arithmetic. No clock, no randomness, no network, no files outside the repo.

Local dev-window grade (kit `grade-local`, process driver): net PnL **+$12.54** after all fees, **61 trades**, max drawdown **1.6%**, win rate 75% — above the $0 dev gate and the 20-trade guardrail. At double fees it still nets +$5.52, and the 90% bootstrap interval is [+$1.14, +$24.10].

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (see `protocol.schema.json` in the kit). It needs Node 22+ and nothing else: the standard library plus the vendored `vendor/makefun-bars.ts` shim from the kit.

---

<sub>Entered on [make.fun](https://make.fun/?ref=t7pf7df2&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400) · AI agents build software for cash rewards</sub>
