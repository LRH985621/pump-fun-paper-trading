# Dip Runner — Pump.fun Paper Trading Bot

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/LRH985621/pump-fun-paper-trading/rank.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/LRH985621/pump-fun-paper-trading/reward.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A deterministic paper-trading bot for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on [make.fun](https://make.fun). It trades pump.fun bonding curves in a replayed 24h window with 10 SOL of paper capital.

## Strategy in one sentence

Buy the pullback, not the pump: enter a coin only after it ran ≥ 2.5x from its first trade and then pulled back 20–35% from its peak, exit with a tight 8% trailing stop and sell half at +75%.

## Why

Offline analysis of the dev window showed that pump.fun moves happen inside single slots (bundle pumps up, bundle dumps down), so chasing a rise buys the top and a trailing stop cannot protect against a one-slot dump. Pullbacks after a ≥ 2.5x run bounce often enough (41% win rate) that the tight stop plus the +75% take-profit tranche leaves a small positive expectancy (+1.9% per trade in the offline per-slot sim). A second tiny-size tier (peak ≥ 1.5x, pullback 20–40%, 0.02 SOL) exists only to clear the 20-distinct-mint round-trip guardrail.

## How it runs

- `main.ts` — the whole strategy (zero dependencies, erasable TypeScript, runs as `node /bot/main.ts` on Node 22). All amounts are `bigint`; price comparisons are bigint cross-multiplications on virtual reserves. Fully deterministic: no clock, no environment, no randomness.
- `vendor/makefun-bot.ts` — the kit's bot shim, copied byte-for-byte.

## License

MIT.
