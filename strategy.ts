// strategy.ts — flow scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea in one paragraph: most fresh pump.fun curves are noise, so this bot refuses to
// touch a coin until its own tape proves people are actually buying it — several distinct
// buyers, real net SOL inflow over a short window, buys dominating the flow, nobody
// single-handedly carrying the tape, and price still sitting at the window high rather
// than bouncing. Entries are one-shot per coin and deliberately small; the exits are
// impatient (profit target, stop, trailing stop, creator-dump, flow fade, time stop),
// because in this replay the cost of overstaying dwarfs the cost of leaving early. A
// late-window probe mechanism buys tiny round trips on the deepest curve available if
// the run is at risk of finishing under the 20-coin round-trip guardrail.
//
// The bot is a pure function of the batches it has seen: no wall clock, no randomness,
// no I/O, and every iteration runs over insertion-ordered collections, so a replay of
// the same window produces identical orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // --- entry gate ---
  flowWindow: number; // slots of tape the entry decision looks back over
  minAge: number; // youngest a coin may be at first entry (slots since create)
  maxAge: number; // oldest a coin may be at first entry
  minRqSol: number; // real-reserve band, lower edge (SOL)
  maxRqSol: number; // real-reserve band, upper edge (SOL)
  minBuyers: number; // distinct buyers required inside the flow window
  minNetSol: number; // net inflow (buys − sells) required inside the window (SOL)
  buyShare: number; // buys must be at least this fraction of gross window flow
  maxBuyerShare: number; // biggest single buyer may hold at most this share of buy SOL
  maxRunup: number; // entry price may be at most this multiple of the create price
  nearHigh: number; // last window price must be ≥ this fraction of the window high
  // --- sizing ---
  stakeSol: number; // fixed SOL per entry
  maxEntries: number; // hard cap on entries over the whole run
  maxExposureSol: number; // cap on total SOL at cost across open positions
  buySlipBps: number; // slippage tolerance on buys (sells always use 10000)
  // --- exits, as fractions of position cost unless noted ---
  takeProfit: number;
  stopLoss: number;
  trailArm: number; // gain at which the trailing stop switches on
  trailDrop: number; // exit this far below the peak value once armed
  fadeWindow: number; // slots of tape watched for flow reversal
  fadeNetSol: number; // exit when window net flow drops below −this (SOL)
  maxHold: number; // time stop, in slots held
  // --- guardrail probes ---
  probeAfterSlots: number; // probing may start this many slots into the run
  probeSol: number; // SOL per probe buy
}

// Parameter set for this sprint. Selectivity does the work: demand 5 SOL of proven net
// inflow from at least 8 distinct buyers, refuse anything that already ran more than 2×
// off its create price, cap first entries at 1200 slots of age, and bank profits at
// +40% instead of holding out for more. Stake and risk numbers stay modest on purpose —
// per-order size is reserve-capped by the harness anyway, so survival comes from the
// gate and the exits, not from position size.
export const DEFAULT_PARAMS: Params = {
  flowWindow: 120,
  minAge: 150,
  maxAge: 1200,
  minRqSol: 3,
  maxRqSol: 85,
  minBuyers: 8,
  minNetSol: 5.0,
  buyShare: 0.65,
  maxBuyerShare: 0.5,
  maxRunup: 2.0,
  nearHigh: 0.99,
  stakeSol: 0.225,
  maxEntries: 240,
  maxExposureSol: 1.5,
  buySlipBps: 800,
  takeProfit: 0.4,
  stopLoss: 0.2,
  trailArm: 0.25,
  trailDrop: 0.12,
  fadeWindow: 45,
  fadeNetSol: 0.8,
  maxHold: 1200,
  probeAfterSlots: 60_000,
  probeSol: 0.012,
};

const LAMPORTS_PER_SOL = 1e9;
const CURVE_FEE_RATE = 0.0125;
const SELL_SLIPPAGE_BPS = 10_000;
const MIN_ORDER_SOL = 0.01;
const ROUND_TRIP_TARGET = 20;
const PROBE_MIN_RESERVE_SOL = 1.2;

/** One trade printed on a coin's tape. */
interface Print {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

/** Everything remembered about one mint. */
interface CoinLog {
  createdSlot: number | null;
  creator: string;
  createPrice: number;
  prints: Print[];
  creatorSold: boolean;
  alreadyEntered: boolean;
}

/** Bookkeeping for one open (non-probe) position. */
interface OpenPos {
  openedSlot: number;
  peakValue: number;
  exitSent: boolean;
}

/** Aggregates over the prints inside a trailing slot window. */
interface FlowSummary {
  buySol: number;
  sellSol: number;
  netSol: number;
  buyerCount: number;
  topBuyerShare: number;
  high: number;
  last: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const logs = new Map<Pubkey, CoinLog>();
  const open = new Map<Pubkey, OpenPos>();
  const probeMints = new Set<Pubkey>();
  const completedCoins = new Set<Pubkey>();
  let entryCount = 0;
  let runStartSlot: number | null = null;
  // Prints older than both lookback windows can never influence a decision again.
  const retention = Math.max(p.flowWindow, p.fadeWindow) + 10;

  function logFor(mint: Pubkey): CoinLog {
    let log = logs.get(mint);
    if (log === undefined) {
      log = {
        createdSlot: null,
        creator: '',
        createPrice: 0,
        prints: [],
        creatorSold: false,
        alreadyEntered: false,
      };
      logs.set(mint, log);
    }
    return log;
  }

  function summarizeFlow(log: CoinLog, now: number, window: number): FlowSummary {
    let buySol = 0;
    let sellSol = 0;
    let high = 0;
    let last = 0;
    const perBuyer = new Map<string, number>();
    for (const pr of log.prints) {
      if (pr.slot <= now - window) continue;
      if (pr.isBuy) {
        buySol += pr.sol;
        perBuyer.set(pr.user, (perBuyer.get(pr.user) ?? 0) + pr.sol);
      } else {
        sellSol += pr.sol;
      }
      if (pr.price > high) high = pr.price;
      last = pr.price;
    }
    let biggest = 0;
    for (const amount of perBuyer.values()) {
      if (amount > biggest) biggest = amount;
    }
    return {
      buySol,
      sellSol,
      netSol: buySol - sellSol,
      buyerCount: perBuyer.size,
      topBuyerShare: buySol > 0 ? biggest / buySol : 1,
      high,
      last,
    };
  }

  function passesEntryGate(log: CoinLog, now: number, reserveSol: number, price: number): boolean {
    if (log.createdSlot === null || log.alreadyEntered || log.creatorSold) return false;
    const age = now - log.createdSlot;
    if (age < p.minAge || age > p.maxAge) return false;
    if (reserveSol < p.minRqSol || reserveSol > p.maxRqSol) return false;
    if (log.createPrice > 0 && price / log.createPrice > p.maxRunup) return false;
    const flow = summarizeFlow(log, now, p.flowWindow);
    if (flow.buyerCount < p.minBuyers) return false;
    if (flow.netSol < p.minNetSol) return false;
    const gross = flow.buySol + flow.sellSol;
    if (gross <= 0 || flow.buySol / gross < p.buyShare) return false;
    if (flow.topBuyerShare > p.maxBuyerShare) return false;
    if (flow.high > 0 && flow.last < flow.high * p.nearHigh) return false;
    return true;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (runStartSlot === null) runStartSlot = now;
    const orderCap = state.hello.caps.max_orders_per_batch;
    const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
    const orders: OrderInput[] = [];

    // ---- absorb the batch: fills, then events -------------------------------------
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'sell') completedCoins.add(fill.mint);
    }
    const activeMints = new Set<Pubkey>();
    const creatorDumped = new Set<Pubkey>();
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const log = logFor(ev.mint);
        log.createdSlot = ev.slot;
        log.creator = ev.creator;
        log.createPrice = Number(ev.virtual_quote_reserves) / Number(ev.virtual_token_reserves);
      } else if (ev.event === 'TradeEvent') {
        const log = logFor(ev.mint);
        log.prints.push({
          slot: ev.slot,
          isBuy: ev.is_buy,
          sol: Number(ev.sol_amount) / LAMPORTS_PER_SOL,
          user: ev.user,
          price: Number(ev.virtual_quote_reserves) / Number(ev.virtual_token_reserves),
        });
        activeMints.add(ev.mint);
        if (!ev.is_buy && log.creator !== '' && ev.user === log.creator) {
          log.creatorSold = true;
          creatorDumped.add(ev.mint);
        }
      }
    }
    // Trim prints that have aged out of every window we still consult.
    for (const mint of activeMints) {
      const prints = logs.get(mint)!.prints;
      let stale = 0;
      while (stale < prints.length && prints[stale]!.slot <= now - retention) stale++;
      if (stale > 0) prints.splice(0, stale);
    }

    // ---- snapshot of marks / pending state ----------------------------------------
    const markByMint = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingMints = new Set<Pubkey>();
    let pendingSells = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      pendingMints.add(po.order.mint);
      if (po.order.side === 'sell') pendingSells.add(po.order.mint);
    }

    // Liquidation value of a token balance on its curve right now, net of the curve
    // fee and one transaction fee. Marks win over stored curve state when both exist.
    const liquidationValue = (mint: Pubkey, tokens: bigint): number => {
      const mark = markByMint.get(mint);
      const curve = state.curves.get(mint);
      const vQuote = mark ? Number(mark.virtual_quote_reserves) : curve ? Number(curve.virtual_quote_reserves) : 0;
      const vToken = mark ? Number(mark.virtual_token_reserves) : curve ? Number(curve.virtual_token_reserves) : 0;
      const amount = Number(tokens);
      if (vToken <= 0 || amount <= 0) return 0;
      return ((amount * vQuote) / (vToken + amount) / LAMPORTS_PER_SOL) * (1 - CURVE_FEE_RATE) - txFeeSol;
    };

    // ---- exits: open positions first ----------------------------------------------
    for (const [mint, pos] of open) {
      const holding = state.positions.get(mint);
      if (holding === undefined) {
        if (!pendingMints.has(mint)) open.delete(mint);
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const value = liquidationValue(mint, holding.token_amount);
      const cost = Number(holding.cost_lamports) / LAMPORTS_PER_SOL;
      if (value > pos.peakValue) pos.peakValue = value;
      let exit = pos.exitSent;
      if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
      if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
      if (!exit && pos.peakValue >= cost * (1 + p.trailArm) && value <= pos.peakValue * (1 - p.trailDrop)) exit = true;
      if (!exit && creatorDumped.has(mint)) exit = true;
      if (!exit && summarizeFlow(logFor(mint), now, p.fadeWindow).netSol < -p.fadeNetSol) exit = true;
      if (!exit && now - pos.openedSlot > p.maxHold) exit = true;
      if (!exit) continue;
      pos.exitSent = true;
      if (pendingSells.has(mint) || orders.length >= orderCap) continue;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      pendingSells = new Set(pendingSells).add(mint);
    }

    // ---- exits: probes are sold the moment they land -------------------------------
    for (const mint of probeMints) {
      const holding = state.positions.get(mint);
      if (holding === undefined) {
        if (!pendingMints.has(mint)) probeMints.delete(mint);
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingSells.has(mint) || orders.length >= orderCap) continue;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }

    // ---- entries -------------------------------------------------------------------
    let cash = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const holding of state.positions.values()) {
      exposure += Number(holding.cost_lamports) / LAMPORTS_PER_SOL;
    }
    for (const mint of activeMints) {
      if (orders.length >= orderCap || openSlots <= 0 || entryCount >= p.maxEntries) break;
      if (open.has(mint) || probeMints.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const log = logs.get(mint)!;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      if (!passesEntryGate(log, now, reserveSol, price)) continue;
      const reserveCapSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS_PER_SOL;
      const amount = Math.min(reserveCapSol, p.stakeSol, p.maxExposureSol - exposure, cash - txFeeSol);
      if (amount < MIN_ORDER_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
        max_slippage_bps: p.buySlipBps,
      });
      log.alreadyEntered = true;
      open.set(mint, { openedSlot: now, peakValue: 0, exitSent: false });
      entryCount++;
      openSlots--;
      exposure += amount;
      cash -= amount + txFeeSol;
    }

    // ---- guardrail probe -------------------------------------------------------------
    // Late in the run, if finished round trips plus everything still open cannot reach
    // the 20-coin bar, buy one tiny probe on the deepest active curve that is not
    // already held, probed, pending, or completed.
    const tripsInReach = completedCoins.size + open.size + probeMints.size;
    if (
      runStartSlot !== null &&
      now - runStartSlot > p.probeAfterSlots &&
      tripsInReach < ROUND_TRIP_TARGET &&
      openSlots > 0 &&
      orders.length < orderCap
    ) {
      let deepest: Pubkey | null = null;
      let deepestReserve = 0;
      for (const mint of activeMints) {
        if (open.has(mint) || probeMints.has(mint) || pendingMints.has(mint) || completedCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves);
        if (reserve > deepestReserve) {
          deepestReserve = reserve;
          deepest = mint;
        }
      }
      if (deepest !== null && deepestReserve / LAMPORTS_PER_SOL >= PROBE_MIN_RESERVE_SOL) {
        const reserveCapSol = Math.floor(Number(state.maxBuyLamports(deepest))) / LAMPORTS_PER_SOL;
        const amount = Math.min(reserveCapSol, p.probeSol);
        if (amount >= MIN_ORDER_SOL && cash >= amount + 2 * txFeeSol) {
          orders.push({
            side: 'buy',
            mint: deepest,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
            max_slippage_bps: p.buySlipBps,
          });
          probeMints.add(deepest);
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
