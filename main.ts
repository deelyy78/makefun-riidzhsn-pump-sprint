// Entry for make.fun competition u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed
// ("Pump.fun Bot Sprint: Make Bot And Win") — a 24-hour pump.fun replay ranked
// by net PnL. The grader runs `node /bot/main.ts` (Node 22); the strategy lives in
// strategy.ts and the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte
// under vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';
import type { Bot } from './vendor/makefun-bot.ts';

/** Assemble the bot the grader will drive: the flow scalper at its tuned parameters. */
function buildBot(): Bot {
  return createStrategy(DEFAULT_PARAMS) as Bot;
}

await runBot(buildBot());
