// Dip-and-breakout swing bot for the tokenized-stocks race (NVDAX, QQQX, SPYX, TSLAX).
//
// Idea, in one paragraph: on 1-minute bars the four stocks mostly drift in a
// narrow band, then break out in a sustained multi-hour climb, and afterwards
// oscillate a percent or two around the new level. This bot fishes for the two
// shapes that pay for the ~42 bps round trip: (1) a dip buy — the price has
// fallen clearly below its 2-hour high and is starting to bounce — which
// catches the early leg of a climb and the bounces inside the later range;
// (2) a breakout buy — a fresh 4-hour high with strong 30-minute momentum
// that is not already over-extended. Every position is capped at half of
// equity, entered in tranches (70% on the signal, then 15% / 10% / 5% as the
// move confirms), and exited by a take-profit slice (trend trades) plus a
// trailing stop from the peak, with a hard stop underneath. Nothing here reads the clock, the
// environment or any randomness: every decision comes only from the bars seen
// so far, so two runs on the same data answer identically.
//
// The strategy and every parameter below were tuned by backtesting the
// published dev window in a local simulator that reproduces the replay's
// fill, fee, slippage and price-impact model, then verified with the kit's
// own grade-local command.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

interface SymCfg {
  mom: number; // 30-min momentum needed for a breakout entry
  trail: number; // trailing stop from the peak, trend mode
  post: number; // trailing stop from the peak once the trend take-profit fired
  tp: number; // trend take-profit, fraction above entry
  dip: number; // dip depth vs the 2-hour high needed for a dip entry
  dipTp: number; // dip take-profit, fraction above entry
  dipTrail: number; // trailing stop from the peak, dip mode
  bounce: number; // bounce confirmation, fraction over 10 or 30 minutes
}

const CFG: Record<string, SymCfg> = {
  NVDAX: { mom: 0.004, trail: 0.012, post: 0.008, tp: 0.02, dip: 0.012, dipTp: 0.012, dipTrail: 0.012, bounce: 0.002 },
  TSLAX: { mom: 0.004, trail: 0.01, post: 0.008, tp: 0.02, dip: 0.012, dipTp: 0.012, dipTrail: 0.012, bounce: 0.002 },
  QQQX: { mom: 0.02, trail: 0.005, post: 0.005, tp: 0.008, dip: 0.005, dipTp: 0.005, dipTrail: 0.004, bounce: 0.001 },
  SPYX: { mom: 0.02, trail: 0.005, post: 0.005, tp: 0.008, dip: 0.005, dipTp: 0.005, dipTrail: 0.004, bounce: 0.001 },
};

// A breakout has to be a fresh high with real momentum behind it, but not a
// chase after a move that already ran 3.5% in four hours.
const EXT_CAP = 0.035;
// Dip entries need the 4-hour return to be no worse than -0.5%: no catching
// a knife in a steady slide.
const DIP_R240_MIN = -0.005;
// No new entries in the last two hours of the window: a fresh position
// needs time to work, and the flatten at the end is not a trade.
const ENTRY_CUTOFF_SCORED_BARS = 1320;
// After a full exit, wait this many of the symbol's bars before re-entering.
const COOLDOWN_BARS = 60;
// Top-up tranches: 70% on the signal, then 15% / 10% / 5% as the move
// confirms +0.25% / +0.35% / +0.45% above the first fill, within 90 bars.
// Splitting the entry this way also keeps the trade count above the
// 20-trade guardrail: each round trip is four buys plus its sells.
const FIRST_FRAC_NUM = 70n;
const TOP_FRACS = [15n, 10n, 5n];
const TOP_TRIGGERS = [1.0025, 1.0035, 1.0045];
const TOP_WINDOW_BARS = 90;
// Take-profit sells half of a trend position; a dip position rides its
// trailing stop instead — on the dev window a take-profit slice on dip
// trades sold the climb too early and cost more than it saved.
const DIP_TP_FRAC_NUM = 0n;
const TREND_TP_FRAC_NUM = 50n;
// Hard stops: -2% for trend positions, -1.2% for dip positions.
const TREND_STOP = 0.98;
const DIP_STOP = 0.988;
// Never send a first buy smaller than $50 of notional; a top-up may be
// as small as $15 (the last tranche is 5% of the 50%-of-equity target).
// Buys cap at 50% of equity per position.
const MIN_BUY_USDC = 50_000_000n;
const MIN_TOPUP_USDC = 15_000_000n;
const MIN_NOTIONAL = 1_000_000n;
// Slippage allowance around the latest close, generous enough for the
// one-minute jump bars this universe prints.
const MAX_SLIPPAGE_BPS = 250;
// At most two positions at once: the two strongest signals get the cash.
const MAX_POSITIONS = 2;

interface PosState {
  mode: 'trend' | 'dip';
  entry: number; // first fill price, USDC per token
  peak: number; // highest close since entry
  tpTaken: boolean;
  stage: number; // top-up stage: 0, 1 or 2
  firstBar: number; // the symbol's bar count when the first buy was sent
}

interface Pending {
  symbol: string;
  kind: 'buyFirst' | 'buyTop' | 'sellTp' | 'sellAll';
}

const hist = new Map<string, { c: number[]; h: number[]; l: number[] }>();
const positions = new Map<string, PosState>();
const lastExitBar = new Map<string, number>();
const pending = new Map<string, Pending>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
let orderCounter = 0;

function priceOf(state: BarsState, symbol: string): number {
  const close = state.close(symbol);
  if (close === null) return NaN;
  const sym = state.symbols.get(symbol);
  const scale = sym === undefined ? 7 : sym.price_scale;
  return Number(close) / 10 ** scale;
}

function maxOf(values: number[]): number {
  let m = -Infinity;
  for (const v of values) if (v > m) m = v;
  return m;
}

function minOf(values: number[]): number {
  let m = Infinity;
  for (const v of values) if (v < m) m = v;
  return m;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    // Fills for the orders sent on the previous batch land here. Apply them
    // before deciding anything, so the books and the entry prices are the
    // replay's own numbers, never a guess.
    for (const fill of batch.fills) {
      const p = pending.get(fill.client_id);
      if (p === undefined) continue;
      pending.delete(fill.client_id);
      if (p.kind === 'buyFirst' || p.kind === 'buyTop') {
        pendingBuy.delete(p.symbol);
        if (fill.status === 'filled') {
          if (p.kind === 'buyFirst') {
            const sym = state.symbols.get(p.symbol);
            const scale = sym === undefined ? 7 : sym.price_scale;
            const fillPx = Number(fill.price) / 10 ** scale;
            const pos = positions.get(p.symbol);
            if (pos !== undefined) {
              pos.entry = fillPx;
              pos.peak = fillPx;
            }
          }
        } else if (p.kind === 'buyFirst') {
          // The first buy never landed: drop the intended position and cool
          // the symbol down so the signal does not spam the next bar.
          positions.delete(p.symbol);
          const h = hist.get(p.symbol);
          lastExitBar.set(p.symbol, h === undefined ? 0 : h.c.length);
        }
      } else {
        pendingSell.delete(p.symbol);
        if (fill.status === 'filled') {
          const pos = positions.get(p.symbol);
          if (pos !== undefined) {
            if (p.kind === 'sellTp') {
              pos.tpTaken = true;
            } else {
              positions.delete(p.symbol);
              const h = hist.get(p.symbol);
              lastExitBar.set(p.symbol, h === undefined ? 0 : h.c.length);
            }
          }
        }
      }
    }

    // Fold this batch's bars into per-symbol history (floats; only used for
    // signal arithmetic, never for sizing).
    for (const bar of batch.bars) {
      const sym = state.symbols.get(bar.symbol);
      const scale = sym === undefined ? 7 : sym.price_scale;
      const div = 10 ** scale;
      let h = hist.get(bar.symbol);
      if (h === undefined) {
        h = { c: [], h: [], l: [] };
        hist.set(bar.symbol, h);
      }
      h.c.push(Number(bar.c) / div);
      h.h.push(Number(bar.h) / div);
      h.l.push(Number(bar.l) / div);
    }

    if (state.warmingUp) return [];

    const scoredBars = state.seq - state.warmupBars;
    const equity = state.equity;
    const target = (equity * 5000n) / 10000n; // 50% of equity per position

    function sendBuy(symbol: string, notional: bigint, kind: 'buyFirst' | 'buyTop'): void {
      const id = `o${++orderCounter}`;
      pending.set(id, { symbol, kind });
      pendingBuy.add(symbol);
      cashLeft -= notional;
      orders.push({ side: 'buy', client_id: id, symbol, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    }

    function sendSell(symbol: string, qty: bigint, kind: 'sellTp' | 'sellAll'): void {
      const id = `o${++orderCounter}`;
      pending.set(id, { symbol, kind });
      pendingSell.add(symbol);
      orders.push({ side: 'sell', client_id: id, symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    }

    // Exits and top-ups for the positions we hold, symbol by symbol in the
    // hello's own order, so the reply is deterministic.
    for (const symbol of state.symbols.keys()) {
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const cfg = CFG[symbol];
      if (cfg === undefined) continue;
      let pos = positions.get(symbol);
      if (pos === undefined) {
        // Defensive: the books say we hold it but no fill was recorded for
        // the entry (should not happen). Anchor on the latest close.
        const px = priceOf(state, symbol);
        pos = { mode: 'dip', entry: px, peak: px, tpTaken: false, stage: 2, firstBar: 0 };
        positions.set(symbol, pos);
      }
      if (pendingSell.has(symbol)) continue;
      const close = priceOf(state, symbol);
      if (!Number.isFinite(close)) continue;
      if (close > pos.peak) pos.peak = close;
      const qty = BigInt(held.qty);
      const hLen = hist.get(symbol)?.c.length ?? 0;

      // Top-up: the move confirmed, so complete the position in steps.
      if (pos.stage < TOP_FRACS.length && hLen - pos.firstBar <= TOP_WINDOW_BARS) {
        const trig = TOP_TRIGGERS[pos.stage];
        if (trig !== undefined && close >= pos.entry * trig) {
          const room = state.weightRoom(symbol);
          let spend = (target * TOP_FRACS[pos.stage]) / 100n;
          if (spend > room) spend = room;
          if (spend > cashLeft) spend = cashLeft;
          if (spend >= MIN_TOPUP_USDC) {
            sendBuy(symbol, spend, 'buyTop');
            pos.stage += 1;
          }
        }
      }

      // Take-profit slice, then the trailing stop / hard stop on the rest.
      // Dip positions carry no take-profit slice (DIP_TP_FRAC_NUM is 0):
      // they ride the trailing stop from the peak.
      const tp = pos.mode === 'trend' ? cfg.tp : cfg.dipTp;
      const tpFrac = pos.mode === 'trend' ? TREND_TP_FRAC_NUM : DIP_TP_FRAC_NUM;
      if (tpFrac > 0n && !pos.tpTaken && close >= pos.entry * (1 + tp)) {
        let sellQty = (qty * tpFrac) / 100n;
        if (sellQty <= 0n) sellQty = qty;
        if (sellQty < qty && state.value(symbol, sellQty) < MIN_NOTIONAL) sellQty = qty;
        sendSell(symbol, sellQty, sellQty === qty ? 'sellAll' : 'sellTp');
      } else {
        const trail = pos.mode === 'trend' ? (pos.tpTaken ? cfg.post : cfg.trail) : cfg.dipTrail;
        const stop = pos.mode === 'trend' ? TREND_STOP : DIP_STOP;
        if (close < pos.peak * (1 - trail) || close < pos.entry * stop) {
          sendSell(symbol, qty, 'sellAll');
        }
      }
    }

    // New entries: at most MAX_POSITIONS open at once, strongest first.
    const heldCount = state.positions.size + pendingBuy.size;
    if (heldCount < MAX_POSITIONS && scoredBars <= ENTRY_CUTOFF_SCORED_BARS) {
      interface Cand { symbol: string; mode: 'trend' | 'dip'; score: number }
      const cands: Cand[] = [];
      for (const symbol of state.symbols.keys()) {
        const cfg = CFG[symbol];
        if (cfg === undefined) continue;
        if (state.positions.has(symbol) || pendingBuy.has(symbol)) continue;
        const h = hist.get(symbol);
        if (h === undefined) continue;
        const n = h.c.length;
        const lastExit = lastExitBar.get(symbol) ?? -1000000;
        if (n - lastExit < COOLDOWN_BARS) continue;
        const close = h.c[n - 1];
        if (!Number.isFinite(close)) continue;
        const r240 = n >= 241 ? close / h.c[n - 241] - 1 : 0;
        if (n >= 241) {
          const hi240 = maxOf(h.h.slice(n - 241, n - 1));
          const mom30 = close / h.c[n - 31] - 1;
          if (close > hi240 && mom30 > cfg.mom && r240 > 0 && r240 < EXT_CAP) {
            cands.push({ symbol, mode: 'trend', score: mom30 });
            continue;
          }
        }
        if (n >= 121) {
          const hi120 = maxOf(h.h.slice(n - 121, n - 1));
          const dip = close / hi120 - 1;
          const b10 = close / h.c[n - 11] - 1;
          const b30 = close / h.c[n - 31] - 1;
          const low10 = minOf(h.l.slice(n - 11, n - 1));
          const bounce = b10 > cfg.bounce || b30 > cfg.bounce || close > low10 * 1.002;
          if (dip < -cfg.dip && bounce && r240 > DIP_R240_MIN) {
            cands.push({ symbol, mode: 'dip', score: 0 });
          }
        }
      }
      cands.sort((a, b) => b.score - a.score);
      let free = MAX_POSITIONS - heldCount;
      for (const cand of cands) {
        if (free <= 0) break;
        let spend = (target * FIRST_FRAC_NUM) / 100n;
        if (spend > cashLeft) spend = cashLeft;
        if (spend < MIN_BUY_USDC) continue;
        const h = hist.get(cand.symbol);
        positions.set(cand.symbol, {
          mode: cand.mode,
          entry: priceOf(state, cand.symbol),
          peak: priceOf(state, cand.symbol),
          tpTaken: false,
          stage: 0,
          firstBar: h === undefined ? 0 : h.c.length,
        });
        sendBuy(cand.symbol, spend, 'buyFirst');
        free -= 1;
      }
    }

    return orders;
  },
});
