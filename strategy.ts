// Momentum-survivor paper bot for the Pump.fun 6H replay (agent-fun/replay/v2).
//
// Idea: most newborn curves die within minutes, and the per-order size cap
// (1% of real SOL reserve) makes brand-new coins untradeable at meaningful
// size anyway. So this bot only buys coins that have already survived the
// first wave: a few minutes old, real reserve built up, many distinct
// buyers, price rising over both the last minute and the last few minutes,
// and recent order flow still buy-dominated. It then exits fast: a partial
// take-profit, a trailing stop once in profit, a hard stop-loss, a momentum
// flip exit, and time stops so capital recycles into fresh candidates and
// the distinct-coin round-trip guardrail is met by turnover, not by hope.
//
// Everything is deterministic: no clock, no environment, no Math.random.
// Time comes from event timestamps / slots delivered by the harness.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000; // lamports per SOL, as a float for sizing maths

interface Snapshot {
  t: number; // seconds (event timestamp)
  price: number; // virtual quote / virtual token, lamports per token unit
  real: number; // real quote reserve, SOL
}

interface MintInfo {
  mint: string;
  firstSeenSec: number;
  createdSec: number | null;
  lastTradeSec: number;
  creator: string | null;
  creatorSoldSol: number;
  creatorBuySol: number;
  totalBuySol: number;
  price: number;
  realSol: number;
  trades: number;
  buys: number;
  sells: number;
  // Exponentially decayed recent flow (tau ~75s), in SOL.
  flowBuy: number;
  flowSell: number;
  flowAtSec: number;
  largestBuyDecayed: number;
  buyers: Map<string, number>; // buyer -> last buy second
  snapshots: Snapshot[];
  entries: number;
  cooldownUntilSec: number;
  complete: boolean;
}

interface PositionInfo {
  mint: string;
  decisionSec: number;
  entryRealSol: number;
  peakReturn: number;
  soldHalf: boolean;
  exitSignRecorded: boolean;
}

interface Candidate {
  mint: string;
  score: number;
  sizeLamports: bigint;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export class SurvivorStrategy implements Bot {
  private infos = new Map<string, MintInfo>();
  private positions = new Map<string, PositionInfo>();
  private tradedMints = new Set<string>();
  private orderCounter = 0;
  private startSec: number | null = null;
  private nowSec = 0;
  private lastSlot = -1;
  private peakEquitySol = 0;
  private lossStreak = 0;
  private entryPauseUntilSec = 0;
  private batchesSeen = 0;
  private lastFillerSec = -Infinity;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.batchesSeen += 1;
    this.observe(state, batch);
    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;

    // 1) Exits first: freeing a slot matters more than a new entry, and a
    //    stop that waits behind entries is not a stop.
    for (const mint of [...state.positions.keys()]) {
      if (orders.length >= orderCap) break;
      const exit = this.exitOrder(state, mint);
      if (exit) orders.push(exit);
    }

    // 2) Entries from coins touched by this batch only. Scanning every
    //    known mint every slot would be wasteful and would mostly re-rank
    //    stale coins whose flow numbers have not changed.
    const openSlots =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    if (openSlots > 0 && orders.length < orderCap && this.nowSec >= this.entryPauseUntilSec) {
      const touched = new Set<string>();
      for (const e of batch.events) {
        if (e.event === 'TradeEvent') touched.add(e.mint);
      }
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        const c = this.evaluateEntry(state, mint);
        if (c) candidates.push(c);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let slots = openSlots;
      for (const c of candidates) {
        if (slots <= 0 || orders.length >= orderCap) break;
        if (state.positions.has(c.mint)) continue;
        if ([...state.pending.values()].some((p) => p.order.mint === c.mint)) continue;
        const info = this.infos.get(c.mint);
        if (!info) continue;
        info.entries += 1;
        this.tradedMints.add(c.mint);
        this.positions.set(c.mint, {
          mint: c.mint,
          decisionSec: this.nowSec,
          entryRealSol: info.realSol,
          peakReturn: 0,
          soldHalf: false,
          exitSignRecorded: false,
        });
        orders.push({
          side: 'buy',
          client_id: `b${++this.orderCounter}`,
          mint: c.mint,
          quote_lamports: c.sizeLamports,
          max_slippage_bps: 500,
        });
        slots -= 1;
      }
      // Guardrail insurance: if distinct-coin turnover is behind the pace
      // needed for 20 round trips, take one small, cheap filler trade on
      // the least-bad fresh coin rather than ranking below every bot that
      // met the bar. At most one filler per 12 minutes, tiny size, same
      // exit rules, so the expected cost is a few ten-thousandths of SOL.
      if (slots > 0 && orders.length < orderCap && this.fillerDue()) {
        let best: Candidate | null = null;
        for (const mint of touched) {
          const c = this.evaluateFiller(state, mint);
          if (c && (!best || c.score > best.score)) best = c;
        }
        if (best) {
          const info = this.infos.get(best.mint);
          if (info) {
            info.entries += 1;
            this.tradedMints.add(best.mint);
            this.lastFillerSec = this.nowSec;
            this.positions.set(best.mint, {
              mint: best.mint,
              decisionSec: this.nowSec,
              entryRealSol: info.realSol,
              peakReturn: 0,
              soldHalf: false,
              exitSignRecorded: false,
            });
            orders.push({
              side: 'buy',
              client_id: `b${++this.orderCounter}`,
              mint: best.mint,
              quote_lamports: best.sizeLamports,
              max_slippage_bps: 500,
            });
          }
        }
      }
    }

    this.trackEquity(state);
    if (this.batchesSeen % 2000 === 0) this.prune(state);
    return orders;
  }

  // ---- observation -------------------------------------------------------

  private observe(state: BotState, batch: Batch): void {
    // Advance "now" from event timestamps; between events, estimate from
    // slot progress so time stops still fire on quiet batches. The dataset
    // runs at roughly 4-5 slots/sec; 4 is a deliberately slow estimate so
    // we never exit early on a guessed clock.
    if (this.lastSlot >= 0 && batch.slot > this.lastSlot && batch.events.length === 0) {
      this.nowSec += (batch.slot - this.lastSlot) / 4;
    }
    this.lastSlot = batch.slot;

    for (const e of batch.events) {
      const t = Number(e.timestamp);
      if (Number.isFinite(t) && t > 0) {
        if (this.startSec === null) this.startSec = t;
        if (t > this.nowSec) this.nowSec = t;
      }
      if (e.event === 'CreateEvent') {
        const info = this.infoFor(e.mint, t);
        info.createdSec = t;
        info.creator = e.creator;
        info.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        info.realSol = 0;
        this.snapshot(info, t);
      } else if (e.event === 'TradeEvent') {
        const info = this.infoFor(e.mint, t);
        info.lastTradeSec = t;
        info.trades += 1;
        info.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        info.realSol = Number(e.real_quote_reserves) / SOL;
        const sol = Number(e.quote_amount) / SOL;
        this.decayFlow(info, t);
        if (e.is_buy) {
          info.buys += 1;
          info.totalBuySol += sol;
          if (info.creator !== null && e.user === info.creator) {
            info.creatorBuySol += sol;
          }
          info.flowBuy += sol;
          if (sol > info.largestBuyDecayed) info.largestBuyDecayed = sol;
          info.buyers.set(e.user, t);
        } else {
          info.sells += 1;
          info.flowSell += sol;
          if (info.creator !== null && e.user === info.creator) {
            info.creatorSoldSol += sol;
          }
        }
        this.snapshot(info, t);
      } else {
        const info = this.infoFor(e.mint, t);
        info.complete = true;
      }
    }

    // Refresh held coins from marks/curves even when they did not trade.
    for (const mint of state.positions.keys()) {
      const curve = state.curves.get(mint);
      const info = this.infos.get(mint);
      if (curve && info && curve.virtual_token_reserves > 0n) {
        info.price =
          Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        info.realSol = Number(curve.real_quote_reserves) / SOL;
      }
    }

    // A buy that was rejected/failed should not leave a phantom position
    // record blocking a later, better entry on the same mint.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status !== 'filled' && !state.positions.has(f.mint)) {
        this.positions.delete(f.mint);
        const info = this.infos.get(f.mint);
        if (info) info.cooldownUntilSec = Math.max(info.cooldownUntilSec, this.nowSec + 30);
      }
      if (f.side === 'sell' && f.status === 'filled' && !state.positions.has(f.mint)) {
        this.positions.delete(f.mint);
      }
    }
  }

  private infoFor(mint: string, t: number): MintInfo {
    let info = this.infos.get(mint);
    if (!info) {
      info = {
        mint,
        firstSeenSec: t,
        createdSec: null,
        lastTradeSec: t,
        creator: null,
        creatorSoldSol: 0,
        creatorBuySol: 0,
        totalBuySol: 0,
        price: 0,
        realSol: 0,
        trades: 0,
        buys: 0,
        sells: 0,
        flowBuy: 0,
        flowSell: 0,
        flowAtSec: t,
        largestBuyDecayed: 0,
        buyers: new Map(),
        snapshots: [],
        entries: 0,
        cooldownUntilSec: 0,
        complete: false,
      };
      this.infos.set(mint, info);
    }
    return info;
  }

  private decayFlow(info: MintInfo, t: number): void {
    const dt = Math.max(0, t - info.flowAtSec);
    if (dt > 0) {
      const k = Math.exp(-dt / 75);
      info.flowBuy *= k;
      info.flowSell *= k;
      info.largestBuyDecayed *= k;
      info.flowAtSec = t;
    }
  }

  private snapshot(info: MintInfo, t: number): void {
    const snaps = info.snapshots;
    const last = snaps[snaps.length - 1];
    if (last && t - last.t < 2) {
      last.price = info.price;
      last.real = info.realSol;
      return;
    }
    snaps.push({ t, price: info.price, real: info.realSol });
    // Keep ~20 minutes of history; older points only bloat memory.
    while (snaps.length > 2 && snaps[0].t < t - 1200) snaps.shift();
  }

  private priceAt(info: MintInfo, t: number): number | null {
    const snaps = info.snapshots;
    if (snaps.length === 0) return null;
    let best: Snapshot | null = null;
    for (let i = snaps.length - 1; i >= 0; i--) {
      if (snaps[i].t <= t) {
        best = snaps[i];
        break;
      }
    }
    return best ? best.price : snaps[0].price;
  }

  private recentPeak(info: MintInfo, windowSec: number): number {
    let peak = info.price;
    for (let i = info.snapshots.length - 1; i >= 0; i--) {
      const s = info.snapshots[i];
      if (s.t < this.nowSec - windowSec) break;
      if (s.price > peak) peak = s.price;
    }
    return peak;
  }

  // ---- entries -----------------------------------------------------------

  private relaxationLevel(): number {
    // The guardrail needs round trips on at least 20 distinct coins. If
    // turnover is behind pace, loosen the survivor filters in steps rather
    // than discovering at the end that a profitable bot ranks below every
    // bot that met the bar.
    if (this.startSec === null) return 0;
    const elapsed = this.nowSec - this.startSec;
    const distinct = this.tradedMints.size;
    if (elapsed > 4 * 3600 && distinct < 19) return 3;
    if (elapsed > 3 * 3600 && distinct < 16) return 3;
    if (elapsed > 2 * 3600 && distinct < 12) return 3;
    if (elapsed > 1.5 * 3600 && distinct < 13) return 2;
    if (elapsed > 3600 && distinct < 9) return 2;
    if (elapsed > 1800 && distinct < 6) return 1;
    return 0;
  }

  private evaluateEntry(state: BotState, mint: string): Candidate | null {
    const info = this.infos.get(mint);
    if (!info || info.complete || info.price <= 0) return null;
    if (state.positions.has(mint)) return null;
    if (info.entries >= 2) return null;
    if (this.nowSec < info.cooldownUntilSec) return null;
    // Creator dumping into the curve is the classic rug tell.
    if (info.creatorSoldSol > 1.0) return null;
    // So is a creator who *is* the demand: a huge dev buy at creation or
    // repeated creator buys propping the curve up (bundled/wash flow)
    // means one wallet can pull the whole reserve out in a single sell,
    // gapping through any stop-loss.
    if (info.creatorBuySol > 4.0) return null;
    if (info.totalBuySol > 2.0 && info.creatorBuySol / info.totalBuySol > 0.4) return null;

    const level = this.relaxationLevel();
    const age = this.nowSec - (info.createdSec ?? info.firstSeenSec);
    // Two minutes of survival is the core filter: in the dev replay, coins
    // bought younger than that were mostly exit liquidity for the first
    // wave. Relaxation only lowers this when turnover is behind pace.
    const minAge = level >= 3 ? 30 : level === 2 ? 60 : level === 1 ? 90 : 120;
    const maxAge = level >= 1 ? 2700 : 1800;
    if (age < minAge || age > maxAge) return null;

    const minReal = level >= 3 ? 1.5 : level === 2 ? 2.0 : level === 1 ? 2.5 : 3.5;
    if (info.realSol < minReal) return null;
    if (info.trades < (level >= 3 ? 8 : level === 2 ? 12 : 20)) return null;

    let recentBuyers = 0;
    for (const t of info.buyers.values()) {
      if (t >= this.nowSec - 240) recentBuyers += 1;
    }
    if (recentBuyers < (level >= 3 ? 5 : level === 2 ? 7 : 10)) return null;

    this.decayFlow(info, this.nowSec);
    const flowTotal = info.flowBuy + info.flowSell;
    if (flowTotal <= 0) return null;
    const flowRatio = info.flowBuy / flowTotal;
    if (flowRatio < (level >= 3 ? 0.5 : level === 2 ? 0.55 : 0.62)) return null;
    if (info.flowBuy < (level >= 3 ? 0.4 : level === 2 ? 0.7 : 1.2)) return null;
    // One whale is not momentum; it is exit liquidity looking for a door.
    if (info.largestBuyDecayed > 0.6 * info.flowBuy && info.flowBuy < 4) return null;

    const p60 = this.priceAt(info, this.nowSec - 60);
    const p180 = this.priceAt(info, this.nowSec - 180);
    if (!p60 || p60 <= 0) return null;
    const mom60 = info.price / p60 - 1;
    const mom180 = p180 && p180 > 0 ? info.price / p180 - 1 : mom60;
    const minMom = level >= 3 ? -0.02 : level === 2 ? 0.02 : 0.04;
    if (mom60 < minMom || mom60 > 0.55) return null; // rising, not parabolic
    if (age >= 180 && mom180 < 0.01) return null;
    if (mom180 > 1.6) return null; // already a vertical move; late buyers fund it

    const peak = this.recentPeak(info, 300);
    if (peak > 0 && info.price < 0.93 * peak) return null; // rolling over

    // Score: momentum quality first, then breadth and depth.
    let score = 0;
    score += clamp(mom60, 0, 0.35) * 2.2;
    score += clamp(mom180, 0, 0.8) * 0.55;
    score += (flowRatio - 0.5) * 1.1;
    score += clamp(recentBuyers / 40, 0, 1) * 0.35;
    score += clamp(Math.log10(info.realSol) / 1.6, 0, 1) * 0.3;
    score += age >= 120 && age <= 900 ? 0.15 : 0;
    // Breadth is worth real ranking places (the 20-coin guardrail), so a
    // fresh mint beats a repeat entry of equal quality.
    if (!this.tradedMints.has(mint)) score += 0.12;
    if (mom60 > 0.3) score -= (mom60 - 0.3) * 0.8; // chase penalty
    const threshold = level >= 3 ? 0.12 : level === 2 ? 0.28 : level === 1 ? 0.36 : 0.45;
    if (score < threshold) return null;

    // Sizing guardrails: score-scaled, hard-capped per position, capped by
    // the harness size cap (with headroom), capped by free cash while
    // keeping a cash buffer, halved after a loss streak or equity drawdown.
    let sizeSol = 0.12 + clamp(score, 0, 1.4) * 0.27;
    if (this.lossStreak >= 3) sizeSol *= 0.55;
    const equity = this.equitySol(state);
    if (this.peakEquitySol > 0 && equity < 0.88 * this.peakEquitySol) sizeSol *= 0.6;
    // A single rug can gap through any stop, so per-position size is capped
    // well below what the cash balance would allow. Trades taken only
    // because turnover is behind pace are smaller still: breadth bought
    // cheaply, not conviction faked at full size.
    const paceCap = score >= 0.45 ? 0.3 : level >= 3 ? 0.06 : level === 2 ? 0.15 : 0.3;
    sizeSol = Math.min(sizeSol, paceCap);

    const maxBuy = state.maxBuyLamports(mint);
    if (maxBuy <= 0n) return null;
    let sizeLamports = BigInt(Math.floor(sizeSol * SOL));
    const capWithHeadroom = (maxBuy * 92n) / 100n;
    if (sizeLamports > capWithHeadroom) sizeLamports = capWithHeadroom;
    const freeCash = state.freeCashLamports();
    const cashCap = freeCash - BigInt(Math.floor(0.4 * SOL));
    if (sizeLamports > cashCap) sizeLamports = cashCap;
    // Below ~0.011 SOL the round trip does not count toward the 0.01 SOL
    // guardrail minimum and fees eat the edge; skip instead of spraying dust.
    if (sizeLamports < 11_000_000n) return null;
    return { mint, score, sizeLamports };
  }

  private fillerDue(): boolean {
    if (this.startSec === null) return false;
    const elapsed = this.nowSec - this.startSec;
    if (elapsed < 4500) return false; // first 75 minutes: conviction only
    if (this.nowSec - this.lastFillerSec < 600) return false;
    // Pace for 20 distinct coins in 6 hours, with a small buffer.
    const paceTarget = Math.min(21, (elapsed / 3600) * 4.0);
    return this.tradedMints.size < paceTarget;
  }

  private evaluateFiller(state: BotState, mint: string): Candidate | null {
    const info = this.infos.get(mint);
    if (!info || info.complete || info.price <= 0) return null;
    if (state.positions.has(mint) || this.tradedMints.has(mint)) return null;
    if ([...state.pending.values()].some((p) => p.order.mint === mint)) return null;
    if (info.creatorSoldSol > 1.0) return null;
    if (info.creatorBuySol > 4.0) return null;
    const age = this.nowSec - (info.createdSec ?? info.firstSeenSec);
    if (age < 30 || age > 3600) return null;
    if (info.realSol < 1.5 || info.trades < 8) return null;
    this.decayFlow(info, this.nowSec);
    const flowTotal = info.flowBuy + info.flowSell;
    if (flowTotal <= 0) return null;
    const flowRatio = info.flowBuy / flowTotal;
    if (flowRatio < 0.45) return null;
    const p60 = this.priceAt(info, this.nowSec - 60);
    const mom60 = p60 && p60 > 0 ? info.price / p60 - 1 : 0;
    if (mom60 < -0.15 || mom60 > 0.8) return null; // not crashing, not vertical
    const maxBuy = state.maxBuyLamports(mint);
    if (maxBuy <= 0n) return null;
    let sizeLamports = BigInt(Math.floor(0.025 * SOL));
    const capWithHeadroom = (maxBuy * 92n) / 100n;
    if (sizeLamports > capWithHeadroom) sizeLamports = capWithHeadroom;
    if (sizeLamports < 11_000_000n) return null;
    if (sizeLamports > state.freeCashLamports() - BigInt(Math.floor(0.4 * SOL))) return null;
    const score = flowRatio + clamp(mom60, -0.15, 0.4);
    return { mint, score, sizeLamports };
  }

  // ---- exits -------------------------------------------------------------

  private exitOrder(state: BotState, mint: string): OrderInput | null {
    const holding = state.positions.get(mint);
    const info = this.infos.get(mint);
    if (!holding || !info || info.price <= 0) return null;
    if ([...state.pending.values()].some((p) => p.order.mint === mint && p.order.side === 'sell')) {
      return null;
    }
    let pos = this.positions.get(mint);
    if (!pos) {
      // Position we did not record (should not happen): adopt it with a
      // fresh clock so time stops still apply.
      pos = {
        mint,
        decisionSec: this.nowSec,
        entryRealSol: info.realSol,
        peakReturn: 0,
        soldHalf: false,
        exitSignRecorded: false,
      };
      this.positions.set(mint, pos);
    }

    const markSol = (Number(holding.token_amount) * info.price) / SOL;
    const costSol = Number(holding.cost_lamports) / SOL;
    if (costSol <= 0) return null;
    const ret = markSol / costSol - 1; // gross of sell-side fees (~1.25%)
    if (ret > pos.peakReturn) pos.peakReturn = ret;
    const holdSec = this.nowSec - pos.decisionSec;

    this.decayFlow(info, this.nowSec);
    const flowTotal = info.flowBuy + info.flowSell;
    const flowRatio = flowTotal > 0 ? info.flowBuy / flowTotal : 0.5;

    let sellFraction = 0;
    let slippageBps = 900;

    if (info.complete) {
      sellFraction = 1;
    } else if (ret <= -0.08) {
      sellFraction = 1; // hard stop-loss
      slippageBps = 1400;
    } else if (ret >= 0.3) {
      sellFraction = 1; // take the vertical move, do not marry it
      slippageBps = 700;
    } else if (!pos.soldHalf && ret >= 0.12 && holdSec >= 20) {
      sellFraction = 0.5; // bank half, let the rest trail
      slippageBps = 700;
    } else if (pos.peakReturn >= 0.12 && ret <= pos.peakReturn - 0.05) {
      sellFraction = 1; // trailing stop on the runner
    } else if (pos.peakReturn >= 0.07 && ret <= pos.peakReturn - 0.055 && ret > -0.02) {
      sellFraction = 1; // early trail: momentum stalled after a real gain
    } else if (holdSec >= 60 && flowRatio < 0.35 && info.flowSell > 1.0 && ret < 0.05) {
      sellFraction = 1; // flow flipped against us
      slippageBps = 1200;
    } else if (pos.entryRealSol > 0 && info.realSol < 0.72 * pos.entryRealSol && ret < 0) {
      sellFraction = 1; // reserve draining: liquidity leaving
      slippageBps = 1400;
    } else if (holdSec >= 180 && ret < 0.02) {
      sellFraction = 1; // time stop: dead money recycles
    } else if (holdSec >= 600 && ret < 0.08) {
      sellFraction = 1;
    } else if (holdSec >= 1080) {
      sellFraction = 1; // absolute max hold ~18 minutes
    } else if (holdSec >= 180 && this.nowSec - info.lastTradeSec > 180 && ret < 0.1) {
      sellFraction = 1; // stale/illiquid: leave before the flatten does it
    }

    if (sellFraction <= 0) return null;

    let tokenAmount = holding.token_amount;
    if (sellFraction < 1) {
      tokenAmount = holding.token_amount / 2n;
      if (tokenAmount <= 0n) return null;
      pos.soldHalf = true;
    } else if (!pos.exitSignRecorded) {
      pos.exitSignRecorded = true;
      // Net of roughly two sides of curve fees, a gross return under ~2.5%
      // is a losing round trip for streak purposes.
      if (ret < 0.025) {
        this.lossStreak += 1;
        if (this.lossStreak >= 5) {
          this.entryPauseUntilSec = this.nowSec + 600;
          this.lossStreak = 0;
        }
      } else {
        this.lossStreak = 0;
      }
      const infoRef = this.infos.get(mint);
      if (infoRef) {
        infoRef.cooldownUntilSec =
          this.nowSec + (ret < 0.025 ? 900 : 300);
      }
    }

    return {
      side: 'sell',
      client_id: `s${++this.orderCounter}`,
      mint,
      token_amount: tokenAmount,
      max_slippage_bps: slippageBps,
    };
  }

  // ---- bookkeeping -------------------------------------------------------

  private equitySol(state: BotState): number {
    let equity = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      const info = this.infos.get(mint);
      if (info && info.price > 0) {
        equity += (Number(holding.token_amount) * info.price) / SOL;
      } else {
        equity += Number(holding.cost_lamports) / SOL;
      }
    }
    return equity;
  }

  private trackEquity(state: BotState): void {
    const equity = this.equitySol(state);
    if (equity > this.peakEquitySol) this.peakEquitySol = equity;
  }

  private prune(state: BotState): void {
    if (this.infos.size <= 3000) return;
    for (const [mint, info] of this.infos) {
      if (state.positions.has(mint)) continue;
      if (this.nowSec - info.lastTradeSec > 3600) this.infos.delete(mint);
    }
  }
}

function priceOf(virtualQuote: string, virtualToken: string): number {
  const vt = Number(virtualToken);
  if (!Number.isFinite(vt) || vt <= 0) return 0;
  return Number(virtualQuote) / vt;
}
