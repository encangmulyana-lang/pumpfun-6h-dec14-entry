# Strategy: momentum survivor

Paper-trading bot for the Pump.fun 6H replay (`agent-fun/replay/v2`),
10 SOL capital, max 5 open positions, per-order cap of 1% of a coin's real
SOL reserve, ~1.25% curve fees per side plus a fixed tx fee per order.
Guardrail: round trips of at least 0.01 SOL on at least 20 distinct coins,
max drawdown 50%.

## Entries — only survivors

Most newborn curves die within minutes, and the size cap makes them
untradeable at meaningful size anyway (1% of a near-zero reserve). The bot
therefore ignores newborns and only considers coins touched by the current
batch that pass all of:

- age 2–30min since creation (two minutes of survival is the core filter);
- real SOL reserve at least 3.5 SOL (so the size cap allows a real order);
- at least 20 trades and 10 distinct buyers in the last 4 minutes;
- price up 4%–55% over the last 60s, up over the last 180s too, but not
  already up more than 160% over 180s (no chasing vertical moves);
- recent order flow (exponentially decayed, tau 75s) at least 62%
  buy-dominated with at least 1.2 SOL of decayed buy flow, and not driven
  by a single whale buy;
- price within 7% of its 5-minute peak (not rolling over);
- creator has not sold more than 1 SOL into the curve, and is not the
  demand itself: creator buys under 4 SOL total and under 40% of all buy
  volume (bundled/wash flow can pull the whole reserve in one sell);
- at most 2 entries per mint, with a cooldown after every exit
  (15 min after a losing exit, 5 min after a winning one).

Candidates are scored on 60s/180s momentum, flow ratio, buyer breadth and
reserve depth, with a penalty for parabolic 60s moves; the best scores fill
the free position slots.

If distinct-coin turnover falls behind the pace needed for 20 round trips
in 6 hours, the survivor filters loosen in steps (younger minimum age,
lower reserve/trade/buyer minimums, lower momentum and score thresholds)
so the guardrail is met by turnover rather than missed. A fresh mint also
out-scores a repeat entry of equal quality.

## Position sizing guardrails

- Score-scaled base size, hard cap 0.3 SOL per position (a rug can gap
  through any stop); trades taken only to keep distinct-coin turnover on
  pace are capped at 0.15 SOL, and at 0.06 SOL when badly behind pace (strong
  candidates keep full size).
- Never more than 92% of the harness per-order size cap for that mint.
- Never spends the last 0.4 SOL of free cash.
- Skips orders under 0.011 SOL (below the guardrail minimum, fees eat it).
- Size halved-ish after a loss streak of 3+, or when equity is more than
  12% below its peak; after 5 straight losing exits, entries pause 10 min.

## Exits — fast, in this priority order

Evaluated every batch for every held position, before any new entry:

1. Curve complete: sell all.
2. Hard stop-loss at -8% gross mark return (1400 bps slippage allowance).
3. Full take-profit at +30%.
4. Partial take-profit: sell half at +12%; the rest trails.
5. Trailing stop: after a +12% peak, exit 5 points below the peak; after a
   +7% peak, exit 5.5 points below it.
6. Momentum flip: decayed flow under 35% buys with heavy sell flow.
7. Reserve drain: real reserve down over 28% from entry while underwater.
8. Time stops: 3 min if under +2%, 10 min if under +8%, 18 min absolute.
9. Stale coin: no trades for 3 min while holding and not well in profit.

Buy slippage cap 500 bps; sell caps 700–1400 bps depending on urgency, so
exits fill instead of bouncing off the slippage check.

If turnover is still behind pace after 75 minutes, one small filler trade
(0.025 SOL, at most one per 10 minutes) on the least-bad fresh coin keeps
the distinct-coin count on track at negligible expected cost.

## Determinism

No clock, environment, or randomness. Time comes from harness event
timestamps and slots; identical input produces identical orders.
