[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/hungndp/pump-fun-sprint-6h/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/hungndp/pump-fun-sprint-6h/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

# CrowdBreakout — Six-Hour Pump.fun Paper Trading Sprint

A paper-trading bot for a 6-hour pump.fun forward replay, ranked by **net PnL** — the highest profit wins. Entry for the [make.fun bounty](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) (entries close 2026-12-01T21:10Z, $2 pool: 1st $0.73, 2nd $0.50, 3rd $0.35, 4th $0.25, 5th $0.17).

Play on make.fun: https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05

## How it works

`main.ts` (Node 22, no dependencies) runs the strategy against the house replay harness (`agent-fun/replay/v2`, 10 SOL paper capital, max 5 open positions, buys capped at 1% of a curve's real SOL reserve, max 16 orders/batch, 2-slot latency).

- **Entries — proven crowd only.** A curve qualifies only once it has 15+ distinct non-creator buyers in its first 8–12 slots, price already up 5%+ from create, 1+ SOL in real reserves, the creator's own buys under 2.5 SOL, no big sell (a single non-creator sell over 30% of reserves) and net flow non-negative. Fresh launches mostly dump, so the bot waits for proof of a crowd instead of sniping the create slot.
- **Sizing — pyramid into strength.** First buy 0.1 SOL, then up to two adds of 0.5 SOL each — but only while the price keeps stepping up (+2.5% above the last buy), the position is in profit, and recent flow is non-negative. The 1%-of-reserve cap sizes the adds for us, so big adds only land on coins whose reserves already grew. Max 2 SOL at cost per position.
- **Exits — out on the first big sell.** Take profit +60%, stop −8%, 300-slot time stop, and the key exit: any single non-creator sell of 1.25+ SOL in the last 15 slots closes the position immediately. A stop loss alone cannot save a position when a creator or bundle dump gaps the price 60%+ in one slot and the exit fills two slots later at the crashed price — exiting on the dump itself is what keeps the account alive.
- **Scout tier — guardrail top-up.** Tiny 0.01 SOL positions on looser criteria (7+ buyers, any run-up, up to age 30 slots) keep the run past the 20-mint guardrail; scouts never pyramid and exit after 100 slots.

The bot is fully deterministic — no clock, no randomness, no network — so two executions of the same replay produce byte-identical action logs, as the harness requires (verified: two full stdio runs of the entrypoint produced identical reply hashes).

## What the dev window said

Backtested on the kit's 24h dev window (Nov 2–3 2026, 1/16 of mints) with the kit pilot's offline engine port, across 4 failed-tx draws:

- **Net PnL: +2.09 SOL mean, +1.78 worst** (10 SOL capital; the dev-PnL gate passes)
- Fills 162–393, mints 68–185, max drawdown 4.3% (comp cap: 50%)
- 6h slices: −0.05 / +0.67 / +0.68 / +0.18 SOL mean; mints per slice 43 / 45 / 86 / 61 (guardrail: ≥20 round trips ≥0.01 SOL — cleared everywhere)

Honest caveat: the final window is a fresh 6h of data recorded after entries close, not the dev window — dev positivity is necessary evidence, not a guarantee. The first 6h slice of the dev window is slightly negative (−0.05) in every config tested; slices 2–4 carry the result. At double fees the edge flips slightly negative (−0.14), so the margin is real but fee-sensitive.

## Run locally

```sh
node main.ts
```

The harness speaks `agent-fun/replay/v2` on stdin/stdout: it sends `hello`, then one `batch` per slot, then `done`. `main.ts` answers each batch with its orders and exits 0 after `done`.
