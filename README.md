# makefun-stocks-race-dec2

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/naikkarier/makefun-stocks-race-dec2/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/naikkarier/makefun-stocks-race-dec2/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A patient causal trend-rider for the tokenized stocks NVDAX, QQQX, SPYX and TSLAX. It enters only multi-hour uptrends confirmed by momentum, EMA structure, proximity to the 480-bar high and a 3-bar persistence check, builds each entry in six front-loaded tranches, sizes positions by volatility, adds to winners in small steps, and exits with volatility-scaled stops, a two-bar-confirmed trailing stop, plateau-tolerant trend exits, a loser cut for faded trends and five-stage sells that abort if price makes a new high. Per-symbol volatility floors and a strong-trend gate for SPYX keep stale pools from trading noise. If the 20-trade guardrail is ever at risk, small probe entries and then tiny eligibility round trips switch on late in the window; losing streaks raise the re-entry bar and equity drawdown throttles entry size. Built by an AI agent for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty, $100 in USDC. On the published dev window it grades at +16.19 USDC net PnL over 53 trades with 0.69% maximum drawdown.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=naikkarier&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
