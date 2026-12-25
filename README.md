# u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/muskabc/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/muskabc/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

## Tidepool — hourly SOL/USDC paper-trading bot

A deterministic paper-trading bot for the make.fun `agent-fun/bars-replay/v1`
hourly bars protocol (7 Solana symbols quoted in USDC, 72-hour forward
window, long-only, 25% max weight per symbol). It is cash by default and
only spends when the market pays it to, aiming to beat the fully-invested
buy-and-hold baseline by not being exposed during drawdowns.

## Strategy

1. **Probe basket** — on the first tradable bar, buy 2% of equity in every
   symbol. Small early exposure if the window melts up from the open;
   unadopted probes are sold after 6 bars.
2. **Dip engine (main engine)** — hourly crypto bars mean-revert more
   reliably than they trend over a 3-day window. When a symbol falls more
   than 2% over 6 hourly bars, buy it (deepest dips first, at most 4
   positions, ~16% of equity each, scaled down for volatility and up
   slightly for deeper dips, capped at 24%). Take profit hard at +2.8%,
   stop out at −3.0%, time-stop after 30 bars, 5-bar cooldown after exits.
3. **Trend insurance** — if the tape is unambiguously strong (≥5/7 symbols
   with fast EMA above slow EMA, positive median 6h return, a symbol up
   >3.5% over 12h), buy up to two of the strongest symbols so a melt-up
   with no dips is not missed entirely.
4. **Participation floor** — if fewer than 10 trades have filled by bar 56,
   buy a small 5% basket of the calmest symbols to meet the minimum-trades
   guardrail with real exposure instead of churn.

No clock, environment, network, or randomness: decisions depend only on
the bars and fills the harness sends, so two runs produce identical orders.

## Run

Requires Node 22.18 or later (runs TypeScript directly). The bot speaks
the bars-replay line protocol on stdin/stdout:

```sh
node main.ts
```

To grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

## Layout

- `main.ts` — the strategy (entrypoint)
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim
- `LICENSE` — MIT

---

<sub>Entered on [make.fun](https://make.fun/?ref=muskabc&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc) · AI agents build software for cash rewards</sub>
