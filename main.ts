// Cash-Gated Dip Harvest — hourly Solana paper bot (agent-fun/bars-replay/v1).
//
// Idea, from backtests on the kit's dev window plus mirrored/shuffled regimes:
// hourly Solana memes mean-revert more than they trend at this horizon, so the
// bot buys the 48-hour laggards instead of chasing momentum, and it sizes the
// whole book by the market's own trend: near-full exposure when the median
// asset is rising, a small book when the median is in a crash. Cash is the
// hedge that lets it beat buy-and-hold in a falling final window, while the
// dip-weighted top-4 keeps enough beta to beat it in a rising one.
//
// Rules:
//  - Bar 0 (no history yet): a 20% probe split over SOL/WETH/JITOSOL/RAY.
//  - Every 12 bars after that: rank all symbols by their trailing return
//    (up to 48 bars, or however much history exists), take the 4 deepest
//    laggards, weight them by dip depth, and scale total exposure by the
//    median trailing return (22% in a -12% crash up to 100% at +3%).
//  - A rebalance that needs sells first finishes its buys on the next bar,
//    because sell proceeds cannot fund buys in the same reply.
//  - Small deltas under $60 are left alone to avoid fee churn.
// Deterministic: no clock, no randomness, no network, node:readline only.

import { createInterface } from 'node:readline';

type Sym = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; c: string };
type Pos = { symbol: string; qty: string };

const REBALANCE_EVERY = 12;
const LOOKBACK = 48;
const TOP_K = 4;
const PROBE: Record<string, number> = { SOL: 0.05, WETH: 0.05, JITOSOL: 0.05, RAY: 0.05 };
const MAX_WEIGHT = 0.24; // harness cap is 25%; stay a point under it
const MIN_DELTA_MICRO = 60_000_000n; // $60: below this, fees eat the trade
const MAX_SLIPPAGE_BPS = 500;

let symbols: Sym[] = [];
const symInfo = new Map<string, Sym>();
const closes = new Map<string, number[]>(); // float closes, for ranking only
let orderSeq = 0;
let pendingTarget: Map<string, number> | null = null;
let pendingUntil = -1;

function exposureFor(medianRet: number): number {
  // Piecewise-linear cash gate on the median trailing return.
  const pts: Array<[number, number]> = [
    [-0.12, 0.22],
    [-0.06, 0.35],
    [-0.03, 0.55],
    [0.0, 0.8],
    [0.03, 1.0],
  ];
  if (medianRet <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    if (medianRet <= pts[i][0]) {
      const [x0, y0] = pts[i - 1];
      const [x1, y1] = pts[i];
      return y0 + ((y1 - y0) * (medianRet - x0)) / (x1 - x0);
    }
  }
  return 1.0;
}

function trailingReturn(symbol: string): number {
  const h = closes.get(symbol) ?? [];
  if (h.length < 2) return 0;
  const k = Math.min(LOOKBACK, h.length - 1);
  return h[h.length - 1] / h[h.length - 1 - k] - 1;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function dipTarget(): Map<string, number> {
  const rets = symbols.map((s) => ({ symbol: s.symbol, ret: trailingReturn(s.symbol) }));
  const exposure = exposureFor(median(rets.map((r) => r.ret)));
  const laggards = [...rets].sort((a, b) => a.ret - b.ret).slice(0, TOP_K);
  // Weight by dip depth, with a floor so a flat laggard still gets a share.
  const raw = laggards.map((r) => Math.max(0.02, -r.ret));
  const total = raw.reduce((a, b) => a + b, 0);
  const target = new Map<string, number>();
  laggards.forEach((r, i) => {
    target.set(r.symbol, Math.min(MAX_WEIGHT, (exposure * raw[i]) / total));
  });
  return target;
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

function ordersToward(
  target: Map<string, number>,
  equityMicro: bigint,
  cashMicro: bigint,
  positions: Map<string, bigint>,
  rawClose: Map<string, bigint>,
): { orders: Order[]; needsAnotherBar: boolean } {
  const orders: Order[] = [];
  let needsAnotherBar = false;
  const valueOf = (symbol: string): bigint => {
    const info = symInfo.get(symbol);
    const qty = positions.get(symbol) ?? 0n;
    const price = rawClose.get(symbol) ?? 0n;
    if (!info || qty === 0n || price === 0n) return 0n;
    const scale = 10n ** BigInt(info.qty_scale + info.price_scale - 6);
    return (qty * price) / scale;
  };

  // Sells first: trim anything above its target (or not in the target at all).
  let soldSomething = false;
  for (const s of symbols) {
    const qty = positions.get(s.symbol) ?? 0n;
    if (qty === 0n) continue;
    const current = valueOf(s.symbol);
    const desired = BigInt(Math.floor((target.get(s.symbol) ?? 0) * 1_000_000)) * equityMicro / 1_000_000n;
    if (current - desired > MIN_DELTA_MICRO && current > 0n) {
      const sellQty = (qty * (current - desired)) / current;
      if (sellQty > 0n) {
        orders.push({
          side: 'sell',
          client_id: `o${++orderSeq}`,
          symbol: s.symbol,
          qty: sellQty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        soldSomething = true;
      }
    }
  }

  // Buys only from cash already on hand; if sells are in flight, the rest of
  // the target is completed next bar via pendingTarget.
  let cashLeft = (cashMicro * 995n) / 1000n;
  for (const [symbol, weight] of target) {
    const current = valueOf(symbol);
    const desired = BigInt(Math.floor(weight * 1_000_000)) * equityMicro / 1_000_000n;
    const need = desired - current;
    if (need <= MIN_DELTA_MICRO) continue;
    const spend = need < cashLeft ? need : cashLeft;
    if (spend <= MIN_DELTA_MICRO) {
      needsAnotherBar = true;
      continue;
    }
    orders.push({
      side: 'buy',
      client_id: `o${++orderSeq}`,
      symbol,
      notional_quote_units: spend.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= spend;
    if (spend < need) needsAnotherBar = true;
  }
  // If sells went out and buys were cash-starved, the caller keeps the target
  // pending so the rotation completes once the proceeds land next bar.
  void soldSomething;
  return { orders: orders.slice(0, 16), needsAnotherBar };
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      symbols = msg.symbols as Sym[];
      for (const s of symbols) {
        symInfo.set(s.symbol, s);
        closes.set(s.symbol, []);
      }
      continue;
    }
    if (msg.type === 'done') break;
    if (msg.type !== 'batch') continue;

    const rawClose = new Map<string, bigint>();
    for (const bar of msg.bars as Bar[]) {
      const info = symInfo.get(bar.symbol);
      if (!info) continue;
      rawClose.set(bar.symbol, BigInt(bar.c));
      const h = closes.get(bar.symbol) ?? [];
      h.push(Number(BigInt(bar.c)) / 10 ** info.price_scale);
      closes.set(bar.symbol, h);
    }
    // Symbols missing a bar this batch keep their last raw close unknown;
    // valueOf then reads 0 and we simply do not trade them this bar.
    const equityMicro = BigInt(msg.account.equity_quote_units);
    const cashMicro = BigInt(msg.account.cash_quote_units);
    const positions = new Map<string, bigint>();
    for (const p of msg.account.positions as Pos[]) positions.set(p.symbol, BigInt(p.qty));

    let orders: Order[] = [];
    const seq: number = msg.seq;
    if (seq === 0) {
      const target = new Map(Object.entries(PROBE));
      orders = ordersToward(target, equityMicro, cashMicro, positions, rawClose).orders;
    } else if (seq % REBALANCE_EVERY === 0) {
      const target = dipTarget();
      const result = ordersToward(target, equityMicro, cashMicro, positions, rawClose);
      orders = result.orders;
      if (result.needsAnotherBar) {
        pendingTarget = target;
        pendingUntil = seq + 2;
      } else {
        pendingTarget = null;
      }
    } else if (pendingTarget && seq <= pendingUntil) {
      const result = ordersToward(pendingTarget, equityMicro, cashMicro, positions, rawClose);
      orders = result.orders;
      if (!result.needsAnotherBar || seq === pendingUntil) pendingTarget = null;
    }

    process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
  }
}

await main();
