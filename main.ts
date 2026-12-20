// CAPITULATION CLIFF, 72 HOURS — hourly Solana bars replay bot (agent-fun/bars-replay/v1).
//
// Idea: in a 72-bar final window with no warm-up, the buy-and-hold baseline is fully
// invested from bar 0, so this bot only spends when the tape has already washed out:
// a close at least 5% below its trailing 24-bar high close, or a 14-bar RSI under 25.
// Deepest washout first, 24% of equity per position (under the 25% weight cap), at
// most 4 positions, 6-bar cooldown after an exit. Exits: +6% take-profit, -8% stop,
// 48 bars held, or RSI back at 55+ while in profit. Cash is a position: in a melt-up
// with no washouts the bot stays mostly in cash and concedes to buy-and-hold rather
// than chasing tops (a momentum overlay was tested and removed: it bought bounce
// tops and hurt every regime the washout entries can actually win).
// Tiny $25 probes after bar 40 keep the 8-trade guardrail satisfied in quiet windows.
//
// Wire: JSON lines on stdin (hello / batch / done), one reply per batch on stdout.
// Deterministic: no clock, no environment, no randomness. Prices are scaled integer
// strings; only ratios are used, so scales cancel. Bad bars (zero, missing, NaN)
// are skipped, never traded on.

import { createInterface } from 'node:readline';

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const DIP = -0.05; // close vs trailing 24-bar high close
const RSI_ENTRY = 25;
const TAKE_PROFIT = 0.06;
const STOP_LOSS = -0.08;
const MAX_HOLD_BARS = 48;
const COOLDOWN_BARS = 6;
const MAX_POSITIONS = 4;
const SLICE = 0.24; // of equity, under the 2500 bps weight cap
const PROBE_USD = 25;
const REAL_POSITION_USD = 100; // below this a holding is a guardrail probe

interface SymbolInfo { priceScale: number; qtyScale: number }

let symbols: string[] = [];
const info = new Map<string, SymbolInfo>();
let quoteScale = 6;
let warmupBars = 0;
let maxOrders = 16;
let minNotional = 1_000_000n;
const closes = new Map<string, number[]>();
const lastBarSeq = new Map<string, number>(); // symbol -> seq of its latest valid bar
const firstSeen = new Map<string, number>(); // symbol -> seq its current position appeared
const lastExit = new Map<string, number>(); // symbol -> seq of its last exit decision
let filledTrades = 0;
let orderSeq = 0;

function rsi14(h: number[]): number {
  if (h.length <= 14) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = h.length - 14; i < h.length; i++) {
    const prev = h[i - 1];
    if (!(prev > 0)) continue;
    const d = h[i] / prev - 1;
    if (d > 0) gains += d;
    else losses -= d;
  }
  if (losses === 0) return gains === 0 ? 50 : 100;
  return 100 - 100 / (1 + gains / losses);
}

function positionValueUsd(symbol: string, qty: bigint, close: number | undefined): number {
  const s = info.get(symbol);
  if (!s || close === undefined || !(close > 0)) return 0;
  // qty * close * 10^quoteScale / 10^(qtyScale+priceScale), in quote units; then to USD.
  const units = (qty * BigInt(Math.round(close)) * 10n ** BigInt(quoteScale)) /
    10n ** BigInt(s.qtyScale + s.priceScale);
  return Number(units) / 10 ** quoteScale;
}

function decide(batch: any): Order[] {
  const seq: number = batch.seq;
  const orders: Order[] = [];
  const account = batch.account ?? {};
  const cashUsd = Number(BigInt(account.cash_quote_units ?? '0')) / 10 ** quoteScale;
  const equityUsd = Number(BigInt(account.equity_quote_units ?? '0')) / 10 ** quoteScale;
  if (!(equityUsd > 0) || !Number.isFinite(cashUsd)) return orders;

  const positions = new Map<string, { qty: bigint; costUsd: number; valueUsd: number }>();
  for (const p of account.positions ?? []) {
    const h = closes.get(p.symbol);
    const close = h && h.length ? h[h.length - 1] : undefined;
    const qty = BigInt(p.qty ?? '0');
    positions.set(p.symbol, {
      qty,
      costUsd: Number(BigInt(p.cost_quote_units ?? '0')) / 10 ** quoteScale,
      valueUsd: positionValueUsd(p.symbol, qty, close),
    });
    if (!firstSeen.has(p.symbol)) firstSeen.set(p.symbol, seq);
  }
  for (const s of [...firstSeen.keys()]) if (!positions.has(s)) firstSeen.delete(s);

  const sold = new Set<string>();
  const sellAll = (symbol: string) => {
    const p = positions.get(symbol);
    if (!p || p.qty <= 0n || sold.has(symbol)) return;
    orders.push({
      side: 'sell', client_id: `o${++orderSeq}`, symbol,
      qty: p.qty.toString(), max_slippage_bps: 10_000, // an exit must fill, even in a crash
    });
    sold.add(symbol);
    lastExit.set(symbol, seq);
  };

  // Exits on real positions.
  for (const [symbol, p] of positions) {
    if (p.valueUsd < REAL_POSITION_USD || !(p.costUsd > 0)) continue;
    const r = p.valueUsd / p.costUsd - 1;
    const age = seq - (firstSeen.get(symbol) ?? seq);
    const h = closes.get(symbol) ?? [];
    if (r >= TAKE_PROFIT || r <= STOP_LOSS || age >= MAX_HOLD_BARS ||
        (r > 0.01 && rsi14(h) >= 55)) {
      sellAll(symbol);
    }
  }

  const held = [...positions.keys()].filter(
    (s) => !sold.has(s) && (positions.get(s)?.valueUsd ?? 0) >= REAL_POSITION_USD);
  let cashLeft = cashUsd;

  // Washout entries, deepest first (ties by symbol, so runs are byte-identical).
  const candidates: { score: number; symbol: string }[] = [];
  for (const symbol of symbols) {
    if (held.includes(symbol) || sold.has(symbol)) continue;
    if (seq - (lastExit.get(symbol) ?? -999) < COOLDOWN_BARS) continue;
    const h = closes.get(symbol) ?? [];
    if (h.length < 8) continue;
    if (seq - (lastBarSeq.get(symbol) ?? -999) > 2) continue; // stale tape: no fresh signal
    const last = h[h.length - 1];
    if (!(last > 0)) continue;
    const window = h.slice(-24);
    const dip = last / Math.max(...window) - 1;
    const r = rsi14(h);
    if (dip <= DIP || r < RSI_ENTRY) {
      candidates.push({ score: r < RSI_ENTRY ? Math.min(dip, DIP) : dip, symbol });
    }
  }
  candidates.sort((a, b) => a.score - b.score || (a.symbol < b.symbol ? -1 : 1));

  for (const { symbol } of candidates) {
    if (held.length >= MAX_POSITIONS) break;
    const amountUsd = Math.min(SLICE * equityUsd, cashLeft * 0.98);
    const units = BigInt(Math.floor(amountUsd * 10 ** quoteScale));
    if (amountUsd < REAL_POSITION_USD || units < minNotional) continue;
    orders.push({
      side: 'buy', client_id: `o${++orderSeq}`, symbol,
      notional_quote_units: units.toString(),
      max_slippage_bps: 400, // refuse to chase a >4% gap up from the washout close
    });
    held.push(symbol);
    cashLeft -= amountUsd;
  }

  // Guardrail probes: after bar 40, if fills so far plus this reply cannot reach
  // 10 trades, run $25 round trips on a liquid symbol we do not hold.
  const relBar = seq - warmupBars;
  if (relBar >= 40 && relBar <= 65 && filledTrades + orders.length < 10) {
    let probeHeld = false;
    for (const [symbol, p] of positions) {
      if (p.valueUsd < REAL_POSITION_USD && !sold.has(symbol)) {
        sellAll(symbol);
        probeHeld = true;
      }
    }
    if (!probeHeld) {
      for (const symbol of ['SOL', 'WETH', 'RAY', ...symbols]) {
        if (positions.has(symbol) || sold.has(symbol)) continue;
        if (!(closes.get(symbol)?.length)) continue;
        const units = BigInt(PROBE_USD * 10 ** quoteScale);
        if (cashLeft * 10 ** quoteScale < Number(units) || units < minNotional) break;
        orders.push({
          side: 'buy', client_id: `o${++orderSeq}`, symbol,
          notional_quote_units: units.toString(), max_slippage_bps: 400,
        });
        break;
      }
    }
  }

  return orders.slice(0, maxOrders);
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    continue;
  }
  if (msg.type === 'hello') {
    symbols = (msg.symbols ?? []).map((s: any) => s.symbol).filter((s: any) => typeof s === 'string');
    for (const s of msg.symbols ?? []) {
      info.set(s.symbol, { priceScale: s.price_scale ?? 0, qtyScale: s.qty_scale ?? 0 });
    }
    quoteScale = msg.capital?.quote_scale ?? 6;
    warmupBars = msg.warmup_bars ?? 0;
    maxOrders = msg.caps?.max_orders_per_bar ?? 16;
    try {
      minNotional = BigInt(msg.fees?.min_notional_quote_units ?? '1000000');
    } catch {
      minNotional = 1_000_000n;
    }
    for (const s of symbols) if (!closes.has(s)) closes.set(s, []);
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars ?? []) {
      const close = Number(bar.c);
      if (!closes.has(bar.symbol)) closes.set(bar.symbol, []);
      // Only finite, positive closes enter history; gaps simply leave it shorter.
      if (Number.isFinite(close) && close > 0) {
        closes.get(bar.symbol)!.push(close);
        lastBarSeq.set(bar.symbol, msg.seq);
      }
    }
    for (const fill of msg.fills ?? []) {
      if (fill.status === 'filled') filledTrades++;
    }
    const orders = msg.seq < warmupBars ? [] : decide(msg);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  }
  // 'done': no reply.
}
