# Pump.fun 6H Paper Sprint (Dec 15) — Crossing Sniper

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/soluska/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/soluska/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun)

Entry for the [make.fun](https://make.fun) competition
"Pump.fun 6H Paper Sprint (Dec 15): Free Entry, Top 10 Paid"
(slug `u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815`).
Paper money only: the bot trades 10 SOL of simulated capital on a 6-hour
pump.fun bonding-curve replay (`pumpfun-replay`, ranked by net PnL).
No real funds, no wallet, no network.

## Strategy

A sniper/momentum hybrid built around one observation: most fresh pump.fun
curves bleed out, and generic momentum entries buy the top. The shape worth
paying for is a curve that has already proven real demand.

- **Entry:** the curve's real SOL reserve has just crossed ~20 SOL, net inflow
  over the last 15 slots is at least 8 SOL from at least 6 distinct buyers,
  and the curve is at least 25 slots old (younger crossings are mostly bundled
  launches that get dumped). Curves already above 65 SOL of real reserve are
  not chased.
- **Sizing:** the harness caps each batch's buys at 1% of real reserves, so the
  bot pyramids — re-buying the cap every few slots while flow stays
  non-negative and the position is not underwater — up to a 10 SOL stake across
  at most 2 main positions. A small cash reserve is always kept for sell fees.
- **Exits:** 20% hard stop, 30% trailing stop armed after +5%, a fade exit when
  30-slot net flow drops below -8 SOL, and a 400-slot time limit that only
  bites while the position is not up 30%. Positions are valued from batch
  marks (reserves including the bot's own impact), which is the curve a sell
  would actually meet.
- **Guardrail probes:** the competition bar needs round trips of at least
  0.01 SOL on at least 20 coins, so the bot paces tiny 0.03 SOL probe round
  trips on liquid curves it does not otherwise touch, targeting 26 distinct
  coins over the window. Probes are sold as soon as the buy lands.

## Running

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout: it reads
`hello` / `batch` / `done` JSON lines and answers each batch with one reply
line of orders. It is fully deterministic — no clock, no randomness, no
environment reads — and self-contained in a single file with zero
dependencies (Node 22.18+ runs the TypeScript directly).

## License

MIT — see [LICENSE](LICENSE).
