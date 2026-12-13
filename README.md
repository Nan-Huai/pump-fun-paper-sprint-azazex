# Pump.fun Paper Sprint — Launch Sniper

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Nan-Huai/pump-fun-paper-sprint-azazex/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Nan-Huai/pump-fun-paper-sprint-azazex/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`, 10 SOL paper capital, max 5 open positions).

## Strategy

Buy at launch, exit within a few slots. Measured on the kit's dev window
(24 h, 1222 sampled mints): a coin's price jumps in its first few slots
(median +17% by +3 slots) and then mean-reverts — buying later and holding
loses in every early-signal bucket, momentum entries win only 11–15% of
trips, and letting winners ride loses far more than exiting fast. Every
round trip costs ~2.5% curve fees plus two tx fees, so the bot is built
around paying as little fee per trade as possible:

- **Entry (quality sleeve):** within 3 slots of creation, real SOL reserve
  0.3–30 SOL, creator bought 0.02–2.5 SOL in the create slot (nothing in =
  dump signal; whale-size = dump signal), at most 3 distinct non-creator
  buyers seen. One buy per coin, 0.1 SOL target, never under 0.02 SOL
  (tx fee alone would be >1%), never split (each piece pays its own tx
  fee), buy slippage 300 bps so a fill that jumped in the 2-slot latency
  is refused instead of chasing the spike top.
- **Exits:** take profit +15%, stop loss −12%, hard exit after 5 slots,
  exit if the creator sells after entry. Sells use 500 bps slippage.
- **Filler sleeve (guardrail insurance):** the final window is 6 h and the
  guardrail needs ≥ 20 coins with a ≥ 0.01 SOL round trip; the quality
  sleeve trades ~22 coins per 6 h on dev pace, too close to 20. The filler
  watches the pace (qualifying coins vs elapsed block time over a 6 h
  horizon) and, only when the projection falls below 28 coins, buys
  unfiltered launches at 0.012 SOL with the same fast exits.

No adds, no pyramid, no re-entry after an exit. Deterministic: no clock,
no randomness, no I/O, no network.

## Local backtest (dev window)

| window | net PnL (SOL) | coins | fills | max DD |
| --- | --- | --- | --- | --- |
| full 24 h | −0.089 | 114 | 228 | 1.4% |
| 6 h Q0 | +0.005 | 28 | 56 | 0.3% |
| 6 h Q1 | +0.023 | 30–32 | 64 | 0.2% |
| 6 h Q2 | −0.065 | 28–30 | 56 | 0.8% |
| 6 h Q3 | −0.039 | 29–30 | 60 | 0.6% |

Mean over the four 6 h quarters: −0.019 SOL; 2 of 4 quarters positive.
At 2× fees the full-window net is −0.194 SOL. Full report (baselines,
sweeps, risks): `../paper-sprint-report.md` in the workspace (not shipped).

## Layout

- `main.ts` — entrypoint (`node main.ts`), runs the strategy via the SDK shim.
- `strategy.ts` — the strategy (own code; see header comment for the research notes).
- `vendor/makefun-bot.ts` — the kit's SDK shim, byte-identical to
  `sdk/ts/makefun-bot.ts`.
- `LICENSE` — MIT.

---

<sub>Entered on [make.fun](https://make.fun/?ref=hc1jzcsx&utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
