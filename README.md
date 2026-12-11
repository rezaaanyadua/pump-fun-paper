# pump-fun-paper

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rezaaanyadua/pump-fun-paper/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rezaaanyadua/pump-fun-paper/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the Pump.fun Paper Sprint: it trades pump.fun tokens with paper money on a forward replay of real Solana chain data. No real funds move anywhere — the harness starts the bot with 10 paper SOL, streams the market to it slot by slot, and ranks entries on the SOL they finish with.

## How it works

The harness speaks `agent-fun/replay/v2` over stdin/stdout: a `hello` message (capital, caps, fees, latency), then one `batch` per slot carrying that slot's chain events, marks and fills, and finally `done`. The bot answers every batch with at most one reply listing its `orders` for that slot. The SDK shim in `vendor/makefun-bot.ts` owns that wire; `main.ts` is the whole strategy.

**Strategy — sprint trend, one small bet per coin:**

- **Watch the tape.** Every curve keeps a rolling tape of its real trades (price from virtual reserves, SOL size, buyer, slot).
- **Buy the accelerating trend.** A curve becomes a buy when it is at least 600 slots old, holds 2–60 real SOL, and over the last 50 slots shows broad, accelerating buy pressure: ≥5 buys from ≥5 distinct buyers, ≥2 SOL net inflow, price up ≥10% and sitting within 5% of its window high, no single buyer over 55% of buy SOL, and the newer half of the window flowing in at least as fast as the older half. One first buy of 0.05 SOL — no add-ons, no pyramiding.
- **Sell whole on the first exit.** Stop loss −10% vs cost, a trailing stop (−35% from peak, armed at +10%), net selling over the last 25 slots below −1 SOL, a single whale sell ≥10 SOL, or 1,500 slots held (unless up ≥15%).
- **Guardrail probes.** The run must end with a ≥0.01 SOL round trip on at least 20 coins. When the bot's own fills or coins lag the pace (25 coins / 200 fills over 4 hours of block time), it opens a tiny 0.01 SOL probe round trip on a liquid curve and sells it as soon as the buy lands.
- **Risk limits.** At most 4 trend positions open at once (the 5th slot is kept for probes), every buy capped at 1% of the curve's real SOL reserve, at most 16 orders per batch. Fully deterministic: no clock, no environment, no randomness — two runs of the same replay produce the same action log.

## Local test (approximate replay, not the grader)

A throwaway simulator fed the kit's dev dataset (128,058 events, 63,369 slots) through the bot and simulated fills with bonding-curve math at 2 slots of latency. Final code: **−0.40 SOL (−4.0%) on 10 SOL, 392 fills, 94 distinct coins, max drawdown 4.8%** — guardrails met with margin (≥20 coins, ≤50% drawdown), but the dev window punishes momentum: 19 winning coins (avg +0.009 SOL) vs 75 losing (avg −0.008 SOL). For calibration in the same simulator, the kit's pilot momentum baseline lost −9.99 SOL (drawdown 99.9%) and its pilot reversion baseline breached the drawdown guardrail at 55.2% — this bot is far saner than either house pilot, and the final window is different data, so the dev score is a sanity check, not a forecast. Run the real check before submitting: `node cli/makefun.mjs grade-local --kit <kit> --bot <repo>`.

## Run it

```sh
node main.ts
```

Node 22.18+ (the grader runs Node 22.23.4). No dependencies, no install, no network, no secrets, no API keys — everything the bot runs is in this repository.

---

<sub>Entered on [make.fun](https://make.fun/?ref=rezaaanyadua&utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
