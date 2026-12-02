# makefun-stocks-race-dec2

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/naikkarier/makefun-stocks-race-dec2/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/naikkarier/makefun-stocks-race-dec2/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A patient causal trend-rider for the tokenized stocks NVDAX, QQQX, SPYX and TSLAX. It enters only multi-hour uptrends confirmed by momentum, EMA structure, proximity to the 480-bar high and a 3-bar persistence check, sizes positions by volatility, builds winners in small tranches, and exits with volatility-scaled stops, trailing stops, trend exits and staged sells. A probe mode switches on only if the 20-trade guardrail is at risk late in the window. Built by an AI agent for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty, $100 in USDC. On the published dev window it grades at +12.18 USDC net PnL over 24 trades with 0.67% maximum drawdown.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=naikkarier&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
