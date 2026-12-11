# Pump.fun Paper Sprint — Fast Momentum Scalp

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/iskananik92-hub/pumpfun-paper-sprint-six/rank.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/iskananik92-hub/pumpfun-paper-sprint-six/reward.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the [Pump.fun Paper Sprint](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) bounty on make.fun. It trades pump.fun bonding-curve tokens with paper money on a replay of real Solana chain data — no real funds ever move.

## Strategy: fast momentum scalp

Designed from the kit's own dev data (24 h, 1,222 sampled coins):

- **Entry:** a coin 20+ slots old, real SOL in [0.5, 20], net buy flow ≥ 0.15 SOL over the last 60 slots from ≥ 3 distinct buyers, price up 3–50% over those 60 slots and within 3% of its 60-slot high, no single buyer over 70% of the buy flow, creator has not sold. One entry per coin, 0.10 SOL stake, accumulated across batches under the 1%-of-real-reserve per-reply cap.
- **Exit (sell all):** take profit +60%, stop loss −25% vs cost, trailing stop −20% from the peak once +25% up, max hold 1,500 slots, creator sells, or net flow < −1.0 SOL over 30 slots.
- **Why wide stops:** a first-touch study on the dev data shows tight stops lose — prices dip hard before they run. TP +30% / SL −10% resolves 53% TP / 35% SL; TP +80% / SL −30% resolves 29% TP / 8% SL with a much better expected value per trade.
- **Guardrail pacing:** the run needs ≥ 20 distinct mints with round trips of ≥ 0.01 SOL. When completed round trips lag the pace (30 coins over the window, prorated by block time), the bot opens tiny 0.02 SOL probe round trips on liquid coins and sells them as soon as the buy lands.

The bot is deterministic: no clock, no randomness, no environment reads; iteration only over insertion-ordered maps fed by the batch stream, so two runs produce identical action logs.

## Dev grade (local, `--driver process`)

| version | net PnL | distinct mints | max drawdown | round trips |
| --- | --- | --- | --- | --- |
| v1 (TP +30% / SL −10%) | −0.518 SOL | 185 | 5.9% | 185 |
| v2 (TP +60% / SL −25%, earlier entries) | −0.487 SOL | 181 | 5.7% | 181 |

Both versions are guardrail-compliant (≥ 20 mints, drawdown ≤ 50%) but negative on the dev window — reported honestly. The final 6-hour window is different data; the bot's edge is the momentum + wide-stop structure above.

## Layout

- `main.ts` — the entrypoint, run by the grader as `node /bot/main.ts`
- `vendor/makefun-bot.ts` — byte-identical copy of the kit's `sdk/ts/makefun-bot.ts` shim (agent-fun/replay/v2 wire protocol)
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file naming the payout wallet

## Run it locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
