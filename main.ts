// Pump.fun 6h paper sprint bot: concentrated momentum with pyramiding.
//
// Structure (one coherent bet, see NOTES.md): trade few mints, size every
// order at the per-order cap on deep-reserve coins, add tranches only while
// a runner keeps confirming, and recycle capital out of anything that
// stalls. The opposite of spreading small orders over many thin coins.
//
// Protocol: agent-fun/replay/v2. stdin lines: hello, batch..., done.
// stdout: one reply per batch echoing seq, orders capped per batch.
// Deterministic: no randomness, no clock, ties broken by mint string.

const LAMPORTS = 1e9;

// ---- strategy constants (slots are ~0.4s) ----
const MIN_REAL_RESERVE_SOL = 10; // deep enough that the 1%-of-reserve order cap is real size
const FLOW_WINDOW = 60; // slots of flow used for entry confirmation
const MIN_PRICE_UP = 0.03; // momentum over the flow window, lower bound
const MAX_PRICE_UP = 0.6; // above this the move is already vertical; do not chase
const MIN_BUY_SELL_RATIO = 2.0;
const MIN_BUYS = 6;
const MIN_UNIQUE_BUYERS = 5;
const MIN_FLOW_FRAC = 0.12; // buy SOL in window / real reserve
const MIN_BUY_SOL_WINDOW = 7; // absolute whale-grade buy flow in the window
const MIN_WHALE_BUY_SOL = 1.5; // at least one single buy this large in the window
const ENTRY_TRANCHES = 1; // cap is per mint per reply: one cap-sized order, then add in later batches
const MAX_TRANCHES = 12; // total cap-sized orders per position lifetime
const PYRAMID_MIN_GAP_SLOTS = 12;
const PYRAMID_MIN_UP = 0.03; // add only above last tranche price; flow must still confirm
const MAX_POSITION_FRAC = 0.6; // of cash+positions equity, per mint
const CASH_RESERVE_FRAC = 0.04;
const STOP_LOSS = 0.92; // sell all at -8% vs average entry price; losers gap to -50% if held
const TRAIL_ARM = 1.6; // trailing exit arms only at +60% peak: do not truncate the right tail
const TRAIL_KEEP = 0.78; // exit if price falls to 78% of peak once armed
const TRAIL_KEEP_BIG = 0.72; // wider trail after a +170% peak
const TP1_GAIN = 2.5; // sell a third at +150%, keep the rest running
const TP2_GAIN = 4.0; // sell half of the rest at +300%
const STALE_SLOTS = 600; // no trades for this long: exit, capital is idle
const TIME_STOP_SLOTS = 300; // held this long and not in profit: exit, recycle the slot
const HARD_HOLD_SLOTS = 7200; // recycle even a winner after ~48 minutes
const REENTRY_COOLDOWN_SLOTS = 300;
const SLIPPAGE_BPS = 200; // tight: a rejected order costs nothing, so latency becomes a free option
const ORDER_CAP_SAFETY = 0.92; // headroom: own-impact offset can shrink the effective cap

type MintState = {
  mint: string;
  price: number; // SOL per token, from virtual reserves
  realReserveSol: number;
  lastSlot: number;
  firstSlot: number;
  completed: boolean;
  // rolling trade tape, pruned to the last ~400 slots
  tape: { slot: number; price: number; buySol: number; sellSol: number; user: string }[];
};

type PositionMeta = {
  entrySlot: number;
  peakPrice: number;
  tranches: number;
  lastTrancheSlot: number;
  lastTranchePrice: number;
  tp1Done: boolean;
  tp2Done: boolean;
  hadPosition: boolean;
};

let capitalSol = 10;
let maxOpen = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let firstBatchSlot = -1;
let orderCounter = 0;
let peakEquitySol = 0;

const mints = new Map<string, MintState>();
const meta = new Map<string, PositionMeta>();
const pendingBuy = new Map<string, number>(); // mint -> slot sent
const pendingSell = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const boughtMints = new Set<string>();

function mintState(mint: string, slot: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = { mint, price: 0, realReserveSol: 0, lastSlot: slot, firstSlot: slot, completed: false, tape: [] };
    mints.set(mint, s);
  }
  return s;
}

function priceFromReserves(virtualQuote: string, virtualToken: string): number {
  const q = Number(virtualQuote);
  const t = Number(virtualToken);
  if (!(q > 0) || !(t > 0)) return 0;
  return q / t;
}

function onEvent(ev: any, batchSlot: number): void {
  if (!ev || typeof ev.mint !== "string") return;
  const slot = typeof ev.slot === "number" ? ev.slot : batchSlot;
  const s = mintState(ev.mint, slot);
  if (ev.event === "CompleteEvent") {
    s.completed = true;
    s.lastSlot = slot;
    return;
  }
  if (ev.event === "CreateEvent") {
    const p = priceFromReserves(ev.virtual_quote_reserves, ev.virtual_token_reserves);
    if (p > 0) s.price = p;
    s.lastSlot = slot;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  const p = priceFromReserves(ev.virtual_quote_reserves, ev.virtual_token_reserves);
  if (p > 0) s.price = p;
  s.realReserveSol = Number(ev.real_quote_reserves || ev.real_sol_reserves || 0) / LAMPORTS;
  s.lastSlot = slot;
  const sol = Number(ev.sol_amount || 0) / LAMPORTS;
  s.tape.push({
    slot,
    price: s.price,
    buySol: ev.is_buy ? sol : 0,
    sellSol: ev.is_buy ? 0 : sol,
    user: ev.is_buy && typeof ev.user === "string" ? ev.user : "",
  });
  // prune tape older than 400 slots, but keep one anchor point for price change
  while (s.tape.length > 2 && s.tape[1].slot < slot - 400) s.tape.shift();
  if (s.tape.length > 1200) s.tape.splice(0, s.tape.length - 1200);
}

function onMark(mark: any): void {
  if (!mark || typeof mark.mint !== "string") return;
  const s = mintState(mark.mint, typeof mark.slot === "number" ? mark.slot : 0);
  const p = priceFromReserves(mark.virtual_quote_reserves, mark.virtual_token_reserves);
  if (p > 0) s.price = p;
  s.realReserveSol = Number(mark.real_quote_reserves || 0) / LAMPORTS;
}

type Flow = { buySol: number; sellSol: number; buys: number; uniqueBuyers: number; priceChange: number; maxBuySol: number };

function flowOver(s: MintState, nowSlot: number, window: number): Flow {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let maxBuySol = 0;
  const users = new Set<string>();
  let anchorPrice = 0;
  for (const t of s.tape) {
    if (t.slot < nowSlot - window) {
      if (t.price > 0) anchorPrice = t.price;
      continue;
    }
    buySol += t.buySol;
    sellSol += t.sellSol;
    if (t.buySol > 0) {
      buys++;
      if (t.buySol > maxBuySol) maxBuySol = t.buySol;
      if (t.user) users.add(t.user);
    }
  }
  if (!anchorPrice && s.tape.length > 0) anchorPrice = s.tape[0].price;
  const priceChange = anchorPrice > 0 && s.price > 0 ? s.price / anchorPrice - 1 : 0;
  return { buySol, sellSol, buys, uniqueBuyers: users.size, priceChange, maxBuySol };
}

function nextClientId(tag: string): string {
  orderCounter++;
  return tag + "-" + orderCounter;
}

function capOrderSol(s: MintState): number {
  // per-order cap: maxOrderBps of real reserve, with a safety margin
  return (s.realReserveSol * maxOrderBps * ORDER_CAP_SAFETY) / 10000;
}

function decide(batch: any): any[] {
  const slot: number = batch.slot;
  if (firstBatchSlot < 0) firstBatchSlot = slot;
  const orders: any[] = [];
  const account = batch.account || { cash_lamports: "0", positions: [] };
  let cashSol = Number(account.cash_lamports || 0) / LAMPORTS;
  const positions: any[] = Array.isArray(account.positions) ? account.positions : [];
  const held = new Map<string, any>();
  let positionsValueSol = 0;
  for (const pos of positions) {
    held.set(pos.mint, pos);
    const s = mints.get(pos.mint);
    const tokens = Number(pos.token_amount || 0);
    if (s && s.price > 0) positionsValueSol += (tokens * s.price) / LAMPORTS;
    else positionsValueSol += Number(pos.cost_lamports || 0) / LAMPORTS;
    if (!meta.has(pos.mint)) {
      meta.set(pos.mint, {
        entrySlot: slot,
        peakPrice: s ? s.price : 0,
        tranches: 0,
        lastTrancheSlot: slot,
        lastTranchePrice: s ? s.price : 0,
        tp1Done: false,
        tp2Done: false,
        hadPosition: true,
      });
    } else {
      meta.get(pos.mint)!.hadPosition = true;
    }
  }
  const equitySol = cashSol + positionsValueSol;
  if (equitySol > peakEquitySol) peakEquitySol = equitySol;
  // drawdown brake: the guardrail fails above 50% drawdown, so de-risk
  // well before it — half size under 80% of peak, no new risk under 65%
  const ddFrac = peakEquitySol > 0 ? equitySol / peakEquitySol : 1;
  const sizeScale = ddFrac < 0.8 ? 0.5 : 1;
  const riskHalted = ddFrac < 0.65;

  // fills report rejections/failures: clear those pendings at once so the
  // next batch can retry instead of waiting out the stale-pending timeout
  const fillReports: any[] = Array.isArray(batch.fills) ? batch.fills : [];
  for (const f of fillReports) {
    if (f && f.status !== "filled" && typeof f.mint === "string") {
      if (f.side === "buy") pendingBuy.delete(f.mint);
      if (f.side === "sell") pendingSell.delete(f.mint);
    }
  }
  // clear stale pendings (latency is 2 slots; 12 is generous)
  for (const [m, sent] of pendingBuy) if (slot - sent > 12) pendingBuy.delete(m);
  for (const [m, sent] of pendingSell) if (slot - sent > 12) pendingSell.delete(m);
  // a filled buy shows up as a position; a filled sell removes it
  for (const m of [...pendingBuy.keys()]) if (held.has(m)) pendingBuy.delete(m);
  for (const m of [...pendingSell.keys()]) if (!held.has(m)) pendingSell.delete(m);
  // drop meta for mints fully exited, start their cooldown
  for (const m of [...meta.keys()]) {
    if (!held.has(m) && !pendingBuy.has(m)) {
      const wasHeld = meta.get(m)!.hadPosition;
      meta.delete(m);
      // a rejected entry never held anything: no cooldown, retry is free
      if (wasHeld && !cooldownUntil.has(m)) cooldownUntil.set(m, slot + REENTRY_COOLDOWN_SLOTS);
      if (!wasHeld) boughtMints.delete(m);
    }
  }

  const room = () => orders.length < maxOrdersPerBatch;

  // ---- exits first: freeing a slot and cash beats any new entry ----
  for (const pos of positions) {
    if (!room()) break;
    const s = mints.get(pos.mint);
    const m = meta.get(pos.mint)!;
    const tokens = Number(pos.token_amount || 0);
    if (!(tokens > 0) || pendingSell.has(pos.mint)) continue;
    const costSol = Number(pos.cost_lamports || 0) / LAMPORTS;
    const avgEntry = tokens > 0 ? (costSol * LAMPORTS) / tokens : 0; // SOL per token x1e9 scale cancels with price ratio below
    const price = s ? s.price : 0;
    if (price > m.peakPrice) m.peakPrice = price;
    // gain vs average entry: value now / cost
    const valueSol = price > 0 ? (tokens * price) / LAMPORTS : 0;
    const gain = costSol > 0 && valueSol > 0 ? valueSol / costSol : 1;
    const peakGain = avgEntry > 0 && m.peakPrice > 0 ? (m.peakPrice * LAMPORTS) / avgEntry / LAMPORTS : gain;
    const heldSlots = slot - m.entrySlot;

    let sellFrac = 0;
    if (s && s.completed) sellFrac = 1;
    else if (gain <= STOP_LOSS) sellFrac = 1;
    else if (peakGain >= 2.7 && price > 0 && price <= m.peakPrice * TRAIL_KEEP_BIG) sellFrac = 1;
    else if (peakGain >= TRAIL_ARM && price > 0 && price <= m.peakPrice * TRAIL_KEEP) sellFrac = 1;
    else if (s && slot - s.lastSlot > STALE_SLOTS) sellFrac = 1;
    else if (heldSlots > HARD_HOLD_SLOTS) sellFrac = 1;
    else if (heldSlots > TIME_STOP_SLOTS && gain < 1.0) sellFrac = 1;
    else if (s && heldSlots > 40) {
      const f = flowOver(s, slot, 40);
      if (f.sellSol > f.buySol * 2.5 && f.sellSol > 2 && gain < 1.2) sellFrac = 1;
    }
    if (sellFrac === 0 && gain >= TP2_GAIN && !m.tp2Done) {
      sellFrac = 0.5;
      m.tp2Done = true;
    } else if (sellFrac === 0 && gain >= TP1_GAIN && !m.tp1Done) {
      sellFrac = 0.34;
      m.tp1Done = true;
    }
    if (sellFrac > 0) {
      const amount = sellFrac >= 1 ? tokens : Math.floor(tokens * sellFrac);
      if (amount > 0) {
        orders.push({
          side: "sell",
          client_id: nextClientId("s"),
          mint: pos.mint,
          token_amount: String(Math.floor(amount)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        pendingSell.set(pos.mint, slot);
        if (sellFrac >= 1) cooldownUntil.set(pos.mint, slot + REENTRY_COOLDOWN_SLOTS);
      }
    }
  }

  // ---- pyramid into held runners that keep confirming ----
  for (const pos of positions) {
    if (!room()) break;
    const s = mints.get(pos.mint);
    const m = meta.get(pos.mint);
    if (!s || !m || s.completed || pendingSell.has(pos.mint)) continue;
    if (m.tranches >= MAX_TRANCHES) continue;
    if (slot - m.lastTrancheSlot < PYRAMID_MIN_GAP_SLOTS) continue;
    if (!(s.price > 0) || !(m.lastTranchePrice > 0)) continue;
    if (s.price < m.lastTranchePrice * (1 + PYRAMID_MIN_UP)) continue;
    const f = flowOver(s, slot, FLOW_WINDOW);
    if (f.buySol < f.sellSol * 1.6) continue;
    const costSol = Number(pos.cost_lamports || 0) / LAMPORTS;
    if (costSol >= equitySol * MAX_POSITION_FRAC) continue;
    if (riskHalted) continue;
    const size = Math.min(capOrderSol(s) * sizeScale, cashSol - equitySol * CASH_RESERVE_FRAC);
    if (size < 0.05) continue;
    orders.push({
      side: "buy",
      client_id: nextClientId("p"),
      mint: pos.mint,
      quote_lamports: String(Math.floor(size * LAMPORTS)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    cashSol -= size;
    m.tranches++;
    m.lastTrancheSlot = slot;
    m.lastTranchePrice = s.price;
  }

  // ---- new entries: few, deep, confirmed; ranked, best first ----
  const openCount = held.size + [...pendingBuy.keys()].filter((m) => !held.has(m)).length;
  let freeSlots = maxOpen - openCount;
  if (freeSlots > 0 && room()) {
    // late-window guardrail insurance: if distinct mints traded is still
    // under the 20-coin bar deep into the window, loosen the filters
    const elapsed = slot - firstBatchSlot;
    // guardrail insurance only deep into the window and only if the
    // 20-coin bar is actually at risk; loosening earlier just churns
    const desperate = boughtMints.size < 24 && elapsed > 40000;
    if (riskHalted && !desperate) return orders.slice(0, maxOrdersPerBatch);
    const minReserve = desperate ? 8 : MIN_REAL_RESERVE_SOL;
    const minUp = desperate ? 0.02 : MIN_PRICE_UP;
    const minBuys = desperate ? 4 : MIN_BUYS;
    const minUnique = desperate ? 3 : MIN_UNIQUE_BUYERS;
    const minRatio = desperate ? 1.6 : MIN_BUY_SELL_RATIO;
    const candidates: { s: MintState; score: number }[] = [];
    for (const s of mints.values()) {
      if (s.completed || held.has(s.mint) || pendingBuy.has(s.mint)) continue;
      if (slot - s.lastSlot > 6) continue;
      if (s.realReserveSol < minReserve) continue;
      const cd = cooldownUntil.get(s.mint);
      if (cd !== undefined && slot < cd) continue;
      const f = flowOver(s, slot, FLOW_WINDOW);
      if (f.priceChange < minUp || f.priceChange > MAX_PRICE_UP) continue;
      if (f.buys < minBuys || f.uniqueBuyers < minUnique) continue;
      if (f.buySol < f.sellSol * minRatio) continue;
      if (!desperate && f.buySol < s.realReserveSol * MIN_FLOW_FRAC) continue;
      if (!desperate && f.buySol < MIN_BUY_SOL_WINDOW) continue;
      if (!desperate && f.maxBuySol < MIN_WHALE_BUY_SOL) continue;
      const score =
        f.priceChange * 3 +
        (f.buySol - f.sellSol) / Math.max(1, s.realReserveSol) +
        Math.min(0.5, f.uniqueBuyers / 40);
      candidates.push({ s, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.s.mint < b.s.mint ? -1 : 1));
    for (const cand of candidates) {
      if (freeSlots <= 0 || !room()) break;
      const s = cand.s;
      const perOrder = capOrderSol(s);
      if (perOrder < 0.05) continue;
      let sent = 0;
      for (let i = 0; i < ENTRY_TRANCHES && room(); i++) {
        const size = Math.min(perOrder * sizeScale, cashSol - equitySol * CASH_RESERVE_FRAC);
        if (size < 0.05) break;
        orders.push({
          side: "buy",
          client_id: nextClientId("b"),
          mint: s.mint,
          quote_lamports: String(Math.floor(size * LAMPORTS)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        cashSol -= size;
        sent++;
      }
      if (sent > 0) {
        pendingBuy.set(s.mint, slot);
        boughtMints.add(s.mint);
        meta.set(s.mint, {
          entrySlot: slot,
          peakPrice: s.price,
          tranches: sent,
          lastTrancheSlot: slot,
          lastTranchePrice: s.price,
          tp1Done: false,
          tp2Done: false,
          hadPosition: false,
        });
        cooldownUntil.delete(s.mint);
        freeSlots--;
      }
    }
  }

  return orders.slice(0, maxOrdersPerBatch);
}

function handle(line: string): void {
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    if (msg.capital) capitalSol = Number(msg.capital.lamports || 0) / LAMPORTS;
    if (msg.caps) {
      maxOpen = msg.caps.max_open_positions || maxOpen;
      maxOrderBps = msg.caps.max_order_bps_of_real_reserve || maxOrderBps;
      maxOrdersPerBatch = msg.caps.max_orders_per_batch || maxOrdersPerBatch;
    }
    return;
  }
  if (msg.type === "batch") {
    const events: any[] = Array.isArray(msg.events) ? msg.events : [];
    for (const ev of events) onEvent(ev, msg.slot);
    const marks: any[] = Array.isArray(msg.marks) ? msg.marks : [];
    for (const mark of marks) onMark(mark);
    let orders: any[] = [];
    try {
      orders = decide(msg);
    } catch {
      orders = [];
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    return;
  }
  // done: nothing to send
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) handle(line);
    idx = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  const line = buffer.trim();
  if (line) handle(line);
});
