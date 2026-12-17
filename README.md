# Pump Sprint: 0.08 SOL Stakes, +35% TP / -6% SL, 20+ Round-Trips

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/txwhoyy/tidy-pump-313/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/txwhoyy/tidy-pump-313/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A pump.fun 6-hour paper-trading bot for the make.fun pumpfun-replay template.
It scalps short-window buy-flow momentum on liquid curves only: curve at
least ~250 slots old, real SOL reserve 5–40 SOL, net buy inflow of at least
2.5 SOL over the last ~45 slots from at least 6 distinct wallets, price up
10–80% over that window and still near its recent high. Stake is a fixed
0.08 SOL per coin within the 1%-of-reserve order cap, one round trip per
mint across 20+ coins, at most 5 open positions.

Exits are mechanical: hard take-profit at +35%, a trailing stop that arms at
+12% and sells on a 6% give-back, stop-loss at -6%, and a time stop after
about 600 slots unless the position is up at least 5%. A circuit breaker
halves stakes after -0.5 SOL realized and drops to minimum-size entries
after -1.0 SOL until the round-trip guardrail is banked.

Run with Node 22+: `node main.ts` (the SDK shim is vendored in
`vendor/makefun-bot.ts`; no dependencies, deterministic).

Built with make.fun. Join with referral code `g586rfkm`.
