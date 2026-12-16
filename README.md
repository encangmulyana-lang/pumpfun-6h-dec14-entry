# Pump.fun 6H Paper Sprint bot

Deterministic momentum-survivor paper-trading bot for make.fun's
`pumpfun-replay` template (`agent-fun/replay/v2`). See `STRATEGY.md` for
the full rules.

- `main.ts` — entry point run by the grader (`node main.ts`)
- `strategy.ts` — the strategy
- `vendor/makefun-bot.ts` — unmodified kit SDK shim (wire protocol)

No dependencies. Node 22+ type stripping runs the TypeScript directly.
