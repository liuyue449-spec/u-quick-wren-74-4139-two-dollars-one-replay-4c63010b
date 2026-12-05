// Two Dollars, One Replay: paper bot, thirty minutes.
//
// Entry point for the make.fun pump.fun replay competition
// (u-quick-wren-74-4139-two-dollars-one-replay-4c63010b). The bot trades
// 10 SOL of paper money on a replay of pump.fun bonding-curve events: it
// buys small and early into curves whose tape already shows strong,
// spreading buy pressure (at most 0.05 SOL per coin, one buy per coin, no
// adds), then sells the whole position on a stop, a trailing give-back,
// fading flow, a hard take-profit, or a time limit, which frees the slot
// for the next coin. Tiny probe round trips keep the run over the
// guardrail pace when the main signal goes quiet.
//
// Dev-window result (kit grade-local, process driver): net PnL -0.366 SOL
// over 244 coins / 251 round trips, win rate 29.5%, max drawdown 5.5%,
// guardrails met. The dev window is a small sample and the final window is
// a different 6 hours of chain data, so this is a starting point, not a
// promise: late momentum entries and bigger stakes were both tried on the
// dev window and lost more.
//
// Paper money only: no real funds, no real orders, no real trading
// account, no network access. The strategy lives in strategy.ts; this file
// only wires it to the replay protocol shim in vendor/makefun-bot.ts
// (a byte-identical copy of the kit's sdk/ts/makefun-bot.ts).
//
// Run by the grader as `node /bot/main.ts` (Node 22 strips the types;
// standard library only, no build, no install).

import { runBot } from './vendor/makefun-bot.ts';
import { createPaperBot } from './strategy.ts';

await runBot(createPaperBot());
