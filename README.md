# Dip-and-Breakout Swing Bot — stocks-race-24h-20261202-0400

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/koejanvok-oss/cbstocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/koejanvok-oss/cbstocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Entry for the [make.fun bounty "Race a tokenized stock trading bot live for 24 hours"](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400): a bot trading the four tokenized US stocks NVDAX, QQQX, SPYX and TSLAX against USDC on 1-minute bars, starting from $1,000 of paper money, long-only, no leverage.

## Strategy

On 1-minute bars these stocks mostly drift in a narrow band, then break out
in a sustained multi-hour climb, and afterwards oscillate a percent or two
around the new level. The bot fishes for the two shapes that pay for the
~42 bps round trip:

1. **Dip buy** — the price has fallen clearly below its 2-hour high and is
   starting to bounce (a 10- or 30-minute bounce, or a lift off the 10-bar
   low), while the 4-hour return is no worse than −0.5%. This catches the
   early leg of a climb and the bounces inside the later range.
2. **Breakout buy** — a fresh 4-hour high with strong 30-minute momentum
   that is not already over-extended (4-hour return under +3.5%).

Every position is capped at 50% of equity (at most two positions at once) and
entered in tranches — 70% on the signal, then 15% / 10% / 5% as the move
confirms +0.25% / +0.35% / +0.45% above the first fill. Trend positions sell
half at a +2% take-profit; everything rides a trailing stop from the peak
(1.0–1.2%, tighter once the trend take-profit has fired) with a hard stop
underneath (−2% trend, −1.2% dip). No new entries in the last two hours of
the window, and a 60-bar cooldown after a full exit.

The bot is fully deterministic: every decision comes only from the bars seen
so far — no clock, no network, no environment reads, no randomness — so two
runs on the same data produce identical orders.

## Local dev-window grade

Graded with the kit's own command
(`grade-local --kit ... --bot ... --driver process`, two executions,
reproduced byte for byte):

- **Net PnL: +$25.72 USDC** (return +2.57%; 90% interval $3.82 – $48.89)
- **Trades: 21** over 3 symbols (win rate 0.75, 0 rejected)
- **Max drawdown: 1.12%**
- Fees: $4.07 USDC (net PnL at 2x fees: +$21.64)
- Guardrails met (trades, symbols, drawdown)

Dev-window leaderboard context at build time: 1,604 ranked entries, leader
$99.00, median $8.96, top-20% cutoff $15.70, top-10% cutoff $25.50.

## Layout

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte
- `LICENSE` — MIT
