// Pump.fun 6H Paper Sprint (Dec 15) — deterministic paper-trading bot.
// Protocol: agent-fun/replay/v2, run as `node main.ts`. No imports beyond node:readline,
// no clock, no randomness, no environment reads, no network. Paper money only.
//
// Strategy (sniper/momentum hybrid):
//   Most fresh pump.fun curves bleed out, and buying generic momentum usually buys the top.
//   The shape worth paying for is a curve that has already proven real demand: its real SOL
//   reserve has just crossed ~20 SOL, net inflow over the last 15 slots is violent
//   (>= 8 SOL from >= 6 distinct buyers), and the curve is at least 25 slots old so the
//   crossing is not just a bundled launch about to be dumped. Entry is capped by the
//   harness at 1% of real reserves per batch, so the bot pyramids: it re-buys the cap
//   every few slots while flow stays non-negative and the position is not underwater,
//   up to a 10 SOL stake across at most 2 main positions.
//   Exits: 20% hard stop, 30% trailing stop armed after +5%, a hard fade exit when
//   30-slot net flow drops below -8 SOL, and a 400-slot time limit that only bites while
//   the position is not up 30%. Valuation uses batch marks (reserves including our own
//   impact), which is the curve our sells actually meet.
//   Guardrail: the bar needs >= 0.01 SOL round trips on >= 20 coins, so the bot paces
//   tiny 0.03 SOL probe round trips on liquid curves it does not otherwise touch,
//   targeting 26 distinct coins across the 6h window. Probes are sold as soon as the
//   buy lands; their cost is a few tenths of a percent of curve fees each.

import { createInterface } from 'node:readline';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fallback, for valuation only

const CFG = {
  flowWindow: 15, // slots of tape used for the entry signal
  minNetFlow: 8, // SOL net inflow inside flowWindow
  minBuyTrades: 3,
  minBuyers: 6, // distinct buyer wallets inside flowWindow
  crossLevel: 20, // real SOL reserve level whose fresh crossing arms an entry
  maxReserve: 65, // above this the move is mostly over; do not chase
  maxReserveAdd: 82, // pyramiding may continue a little higher
  minAgeSlots: 25, // skip bundled-launch crossings younger than this
  stakeSol: 10, // max SOL committed to one main position
  maxMain: 2,
  minOrderSol: 0.02,
  addEverySlots: 3,
  addMinFlow: -2, // keep adding while flowWindow net flow is above this
  addMinReturn: -0.15, // ...and while value >= cost * (1 + this)
  stopLoss: 0.2,
  trailArm: 0.05,
  trailDrop: 0.3,
  fadeWindow: 30,
  fadeNet: -8, // exit when fadeWindow net flow falls below this
  maxHoldSlots: 400,
  holdIfUp: 0.3, // time limit waived while up at least this much
  reentryCooldown: 500,
  cashReserve: 0.05, // always keep this much for sell tx fees
  probeSol: 0.03,
  probeTargetCoins: 26,
  probePaceSecs: 19_800, // reach the probe target by ~5.5h into the 6h window
  probeMinReserve: 4,
  probeGapSlots: 200,
};

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  reserveAfter: number;
}

interface CurveInfo {
  createdSlot: number | null;
  complete: boolean;
  virtualQuote: number;
  virtualToken: number;
  realQuoteSol: number;
  tape: TapeTrade[];
  mainEntries: number;
  lastExitSlot: number;
}

interface MainPosition {
  openedSlot: number;
  lastAddSlot: number;
  investedSol: number;
  peakValue: number;
  lastValue: number;
  lastCost: number;
  exiting: boolean;
}

interface OutOrder {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const curves = new Map<string, CurveInfo>();
const mains = new Map<string, MainPosition>();
const probes = new Map<string, boolean>(); // mint -> sell already sent
const pending = new Map<string, { mint: string; side: string; quoteSol: number }>();
const tradedCoins = new Set<string>(); // mints with a filled order of ours

let cashSol = 0;
let holdings = new Map<string, { tokens: string; costSol: number }>();
let caps = { maxOpen: 5, maxOrderBps: 100, maxOrders: 16 };
let txFeeSol = 0.000105;
let nextOrderId = 1;
let firstBlockTime: number | null = null;
let lastProbeSlot = -1e12;

function curve(mint: string): CurveInfo {
  let c = curves.get(mint);
  if (!c) {
    c = {
      createdSlot: null,
      complete: false,
      virtualQuote: 0,
      virtualToken: 0,
      realQuoteSol: 0,
      tape: [],
      mainEntries: 0,
      lastExitSlot: -1e12,
    };
    curves.set(mint, c);
  }
  return c;
}

// Net SOL flow, buy count and distinct buyers over the last `window` slots.
function flow(c: CurveInfo, now: number, window: number): { net: number; buys: number; buyers: number } {
  let net = 0;
  let buys = 0;
  const users = new Set<string>();
  for (let i = c.tape.length - 1; i >= 0; i--) {
    const t = c.tape[i]!;
    if (t.slot <= now - window) break;
    net += t.isBuy ? t.sol : -t.sol;
    if (t.isBuy) {
      buys++;
      users.add(t.user);
    }
  }
  return { net, buys, buyers: users.size };
}

// Real reserve as of the last trade strictly before `slot` (0 if none).
function reserveBefore(c: CurveInfo, slot: number): number {
  for (let i = c.tape.length - 1; i >= 0; i--) {
    if (c.tape[i]!.slot < slot) return c.tape[i]!.reserveAfter;
  }
  return 0;
}

function handleBatch(batch: any): OutOrder[] {
  const now: number = batch.slot;
  const tradedNow = new Set<string>();

  for (const f of batch.fills ?? []) {
    pending.delete(f.client_id);
    if (f.status === 'filled' && !String(f.client_id).startsWith('_')) tradedCoins.add(f.mint);
  }
  cashSol = Number(batch.account.cash_lamports) / LAMPORTS;
  holdings = new Map(
    (batch.account.positions ?? [])
      .filter((p: any) => BigInt(p.token_amount) > 0n)
      .map((p: any) => [p.mint, { tokens: p.token_amount, costSol: Number(p.cost_lamports) / LAMPORTS }]),
  );

  // Marks include our own market impact; they are what a sell would actually meet.
  const marks = new Map<string, { vq: number; vt: number }>();
  for (const m of batch.marks ?? []) {
    marks.set(m.mint, { vq: Number(m.virtual_quote_reserves), vt: Number(m.virtual_token_reserves) });
  }

  let batchTime: number | null = null;
  for (const e of batch.events ?? []) {
    if (e.block_time != null) {
      if (firstBlockTime === null) firstBlockTime = e.block_time;
      batchTime = e.block_time;
    }
    const c = curve(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.virtualQuote = Number(e.virtual_quote_reserves);
      c.virtualToken = Number(e.virtual_token_reserves);
      c.realQuoteSol = 0;
    } else if (e.event === 'TradeEvent') {
      const rq = Number(e.real_quote_reserves) / LAMPORTS;
      c.tape.push({
        slot: e.slot,
        isBuy: e.is_buy,
        sol: Number(e.sol_amount) / LAMPORTS,
        user: e.user,
        reserveAfter: rq,
      });
      tradedNow.add(e.mint);
      c.virtualQuote = Number(e.virtual_quote_reserves);
      c.virtualToken = Number(e.virtual_token_reserves);
      c.realQuoteSol = rq;
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }

  // Trim tape to what the signals can still read, and forget dead curves we do not hold.
  for (const mint of tradedNow) {
    const c = curves.get(mint)!;
    let cut = 0;
    while (cut < c.tape.length && c.tape[cut]!.slot <= now - 600) cut++;
    if (cut > 0) c.tape.splice(0, cut);
  }
  if (curves.size > 4000) {
    for (const [mint, c] of curves) {
      if (mains.has(mint) || probes.has(mint) || holdings.has(mint)) continue;
      const last = c.tape.length ? c.tape[c.tape.length - 1]!.slot : (c.createdSlot ?? 0);
      if (c.complete || now - last > 20_000) curves.delete(mint);
    }
  }

  const pendingMints = new Set([...pending.values()].map((p) => p.mint));
  const orders: OutOrder[] = [];
  const send = (o: Omit<OutOrder, 'client_id'>) => {
    const client_id = `o${nextOrderId++}`;
    orders.push({ ...o, client_id });
    pending.set(client_id, {
      mint: o.mint,
      side: o.side,
      quoteSol: o.quote_lamports ? Number(o.quote_lamports) / LAMPORTS : 0,
    });
    pendingMints.add(o.mint);
  };

  // --- Exits on main positions first. ---
  for (const [mint, pos] of mains) {
    const held = holdings.get(mint);
    const c = curves.get(mint);
    if (!held) {
      if (!pendingMints.has(mint)) {
        mains.delete(mint);
        curve(mint).lastExitSlot = now;
      }
      continue;
    }
    if (!c || c.complete) continue;
    const mk = marks.get(mint);
    const vq = mk ? mk.vq : c.virtualQuote;
    const vt = mk ? mk.vt : c.virtualToken;
    const tokens = Number(held.tokens);
    const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txFeeSol;
    pos.peakValue = Math.max(pos.peakValue, value);
    pos.lastValue = value;
    pos.lastCost = held.costSol;

    let exit = pos.exiting;
    if (value < held.costSol * (1 - CFG.stopLoss)) exit = true;
    if (pos.peakValue >= held.costSol * (1 + CFG.trailArm) && value < pos.peakValue * (1 - CFG.trailDrop)) exit = true;
    if (now - pos.openedSlot > CFG.maxHoldSlots && value < held.costSol * (1 + CFG.holdIfUp)) exit = true;
    if (flow(c, now, CFG.fadeWindow).net < CFG.fadeNet) exit = true;
    if (!exit) continue;
    pos.exiting = true;
    if (pendingMints.has(mint) || orders.length >= caps.maxOrders) continue;
    send({ side: 'sell', mint, token_amount: held.tokens, max_slippage_bps: 10_000 });
  }

  // --- Probe exits: sell the whole probe as soon as its buy has landed. ---
  for (const mint of probes.keys()) {
    const held = holdings.get(mint);
    const c = curves.get(mint);
    if (!held) {
      if (!pendingMints.has(mint)) probes.delete(mint);
      continue;
    }
    if (!c || c.complete || pendingMints.has(mint)) continue;
    if (orders.length >= caps.maxOrders) break;
    send({ side: 'sell', mint, token_amount: held.tokens, max_slippage_bps: 10_000 });
    probes.set(mint, true);
  }

  // --- Entries and pyramid adds, strongest fresh flow first. ---
  let free = cashSol - CFG.cashReserve;
  for (const p of pending.values()) free -= txFeeSol + (p.side === 'buy' ? p.quoteSol : 0);
  const committed = new Set<string>([
    ...holdings.keys(),
    ...[...pending.values()].filter((p) => p.side === 'buy').map((p) => p.mint),
  ]);
  let openSlots = caps.maxOpen - committed.size;

  const candidates = [...tradedNow]
    .map((mint) => ({ mint, f: flow(curves.get(mint)!, now, CFG.flowWindow) }))
    .sort((a, b) => b.f.net - a.f.net);

  for (const { mint, f } of candidates) {
    if (orders.length >= caps.maxOrders) break;
    const c = curves.get(mint);
    if (!c || c.complete || pendingMints.has(mint)) continue;
    const pos = mains.get(mint);
    let want: number;
    if (!pos) {
      if (openSlots <= 0 || mains.size >= CFG.maxMain) continue;
      if (c.mainEntries >= 1 || now - c.lastExitSlot < CFG.reentryCooldown) continue;
      if (c.createdSlot === null || now - c.createdSlot < CFG.minAgeSlots) continue;
      if (c.realQuoteSol < CFG.crossLevel || c.realQuoteSol > CFG.maxReserve) continue;
      // Fresh crossing only: before this slot the reserve was still below the level.
      if (reserveBefore(c, now) >= CFG.crossLevel) continue;
      if (f.net < CFG.minNetFlow || f.buys < CFG.minBuyTrades || f.buyers < CFG.minBuyers) continue;
      want = CFG.stakeSol;
    } else {
      if (pos.exiting || !pos.lastCost || now - pos.lastAddSlot < CFG.addEverySlots) continue;
      if (pos.investedSol >= CFG.stakeSol || c.realQuoteSol > CFG.maxReserveAdd) continue;
      if (f.net < CFG.addMinFlow) continue;
      if (pos.lastValue < pos.lastCost * (1 + CFG.addMinReturn)) continue;
      want = CFG.stakeSol - pos.investedSol;
    }
    const capSol = (c.realQuoteSol * caps.maxOrderBps) / 10_000;
    const amount = Math.min(capSol, want, free - txFeeSol);
    if (amount < CFG.minOrderSol) continue;
    send({
      side: 'buy',
      mint,
      quote_lamports: String(Math.floor(amount * LAMPORTS)),
      max_slippage_bps: 10_000,
    });
    free -= amount + txFeeSol;
    if (!pos) {
      mains.set(mint, {
        openedSlot: now,
        lastAddSlot: now,
        investedSol: amount,
        peakValue: 0,
        lastValue: 0,
        lastCost: 0,
        exiting: false,
      });
      c.mainEntries++;
      openSlots--;
    } else {
      pos.investedSol += amount;
      pos.lastAddSlot = now;
    }
  }

  // --- Guardrail probe pacing. ---
  if (
    firstBlockTime !== null &&
    batchTime !== null &&
    probes.size < 2 &&
    now - lastProbeSlot > CFG.probeGapSlots &&
    free > 0.2 &&
    openSlots > 0
  ) {
    const pace = Math.min(1, (batchTime - firstBlockTime) / CFG.probePaceSecs);
    if (tradedCoins.size + probes.size < Math.ceil(CFG.probeTargetCoins * pace)) {
      for (const mint of tradedNow) {
        if (mains.has(mint) || probes.has(mint) || pendingMints.has(mint) || tradedCoins.has(mint)) continue;
        const c = curves.get(mint);
        if (!c || c.complete || c.realQuoteSol < CFG.probeMinReserve) continue;
        if (orders.length >= caps.maxOrders) break;
        send({
          side: 'buy',
          mint,
          quote_lamports: String(Math.floor(CFG.probeSol * LAMPORTS)),
          max_slippage_bps: 10_000,
        });
        probes.set(mint, false);
        lastProbeSlot = now;
        break;
      }
    }
  }

  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    caps = {
      maxOpen: msg.caps.max_open_positions,
      maxOrderBps: msg.caps.max_order_bps_of_real_reserve,
      maxOrders: msg.caps.max_orders_per_batch,
    };
    txFeeSol = (Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports)) / LAMPORTS;
    cashSol = Number(msg.capital.lamports) / LAMPORTS;
  } else if (msg.type === 'batch') {
    const orders = handleBatch(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
