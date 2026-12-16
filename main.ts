// Entry point for the Pump.fun 6H Paper Sprint bot.
// The grader runs `node main.ts`; the vendored shim owns the wire protocol
// and this file only hands it the strategy.

import { runBot } from './vendor/makefun-bot.ts';
import { SurvivorStrategy } from './strategy.ts';

await runBot(new SurvivorStrategy());
