// Pump15: a small, patient paper-trading bot for the pump.fun 6h replay.
//
// What the dev window taught me (batch-level, fills two slots after the
// decision, ~1.25% curve fees each way):
//   * Chasing a coin the moment it crosses a reserve milestone is badly
//     negative: the slot that crosses is usually a bundled pump, and by
//     the time a fill lands the move is over. Median trade loses.
//   * The least-bad entries were (a) a pullback after a real run, while
//     most of the SOL raised is still in the curve, and (b) late-stage
//     coins with 45+ SOL raised that are still trading, where graduation
//     drift can carry price a further ~40%.
//   * Almost every rule is negative after fees, so the design goal is
//     bounded downside with live upside: many tiny probes to clear the
//     20-coin round-trip guardrail, a few larger late-stage bets, hard
//     stops, a trailing exit so a genuine runner is not capped early,
//     and a total budget so a bad tape cannot bleed the 10 SOL.
//
// Protocol: agent-fun/replay/v2. The harness sends a hello line, then one
// batch per slot; this bot answers every batch with exactly one reply
// line echoing the batch seq, holding at most a handful of orders.
// Everything is deterministic: no clock, no randomness, ties broken by
// mint string. Same input bytes in, same orders out.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- tuning

const LAMPORTS = 1_000_000_000;

// Probe sleeve: qualify + lottery tickets.
const PROBE_SOL = 0.03;
const PROBE_MAX_COUNT = 26;
const PROBE_MIN_REAL_SOL = 10; // curve must have raised this much
const PROBE_MAX_AGE_SLOTS = 2500; // ~17 minutes from creation
const PROBE_MIN_DIP = 0.08; // pullback from peak price, unless already big
const PROBE_BIG_REAL_SOL = 25; // at/above this, no dip required
const PROBE_TAKE_PROFIT = 0.45;
const PROBE_STOP_LOSS = 0.22;

// Conviction sleeve: late-stage, still trading, graduation drift. The
// first local replay showed the 45-SOL trigger firing on coins that then
// stalled, while the 55-SOL bucket was the one with positive drift, so
// the trigger sits at 50 and the size is trimmed to 0.3 SOL.
const CONV_SOL = 0.3;
const CONV_MAX_COUNT = 6;
const CONV_MIN_REAL_SOL = 50;
const CONV_MAX_AGE_SLOTS = 4000;
const CONV_TAKE_PROFIT = 0.4;
const CONV_STOP_LOSS = 0.25;

// Shared exits.
const TRAIL_ARM = 0.35; // trailing exit arms after +35%
const TRAIL_GIVEBACK = 0.25; // ...and exits 25 points below the peak
const MAX_HOLD_SLOTS = 1200; // ~8 minutes, then free the slot
const MAX_OPEN = 5; // harness cap is also 5; never ask for a sixth
const EQUITY_FLOOR_SOL = 9.65; // below this, no new conviction bets
const BUY_SLIPPAGE_BPS = 1500; // fast tape: a rejected fill earns nothing
const SELL_SLIPPAGE_BPS = 2000;

// Qualification fallback: if the tape is quiet and round trips are short,
// relax to small active coins late in the window.
const FALLBACK_AFTER_SLOTS = 30_000;
const FALLBACK_MIN_REAL_SOL = 3;
const FALLBACK_SOL = 0.02;
const ROUND_TRIP_TARGET = 22;

// ------------------------------------------------------------------ types

type Json = Record<string, unknown>;

interface CoinTrack {
  createdSlot: number;
  peakPrice: number;
  peakRealSol: number;
  lastPrice: number;
  lastRealSol: number;
  lastSlot: number;
  complete: boolean;
}

interface HeldTrack {
  kind: 'probe' | 'conv' | 'fallback';
  entrySlot: number;
  peakPrice: number;
}

interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

// ------------------------------------------------------------------ state

const coins = new Map<string, CoinTrack>();
const held = new Map<string, HeldTrack>();
const attempted = new Set<string>(); // one entry attempt per coin, ever
const pendingBuys = new Set<string>();
const pendingSells = new Set<string>();
const boughtEnough = new Set<string>(); // filled buy >= 0.01 SOL
const roundTripped = new Set<string>();

let firstSlot = -1;
let orderCounter = 0;
let probeCount = 0;
let convCount = 0;
let cashSol = 10;

function num(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : (value as number);
  return Number.isFinite(n) ? n : 0;
}

function priceOf(virtualQuote: unknown, virtualToken: unknown): number {
  const vt = num(virtualToken);
  if (vt <= 0) return 0;
  return num(virtualQuote) / vt; // lamports per raw token; ratios are what matter
}

function trackFor(mint: string, slot: number): CoinTrack {
  let track = coins.get(mint);
  if (!track) {
    track = {
      createdSlot: slot,
      peakPrice: 0,
      peakRealSol: 0,
      lastPrice: 0,
      lastRealSol: 0,
      lastSlot: slot,
      complete: false,
    };
    coins.set(mint, track);
  }
  return track;
}

function nextClientId(): string {
  orderCounter += 1;
  return `p15-${orderCounter}`;
}

// ------------------------------------------------------------- event intake

function ingestEvent(event: Json, batchSlot: number): void {
  const mint = String(event.mint ?? '');
  if (!mint) return;
  const slot = typeof event.slot === 'number' ? event.slot : batchSlot;
  const track = trackFor(mint, slot);

  if (event.event === 'CreateEvent') {
    track.createdSlot = slot;
    const p = priceOf(event.virtual_quote_reserves, event.virtual_token_reserves);
    if (p > 0) {
      track.lastPrice = p;
      track.peakPrice = Math.max(track.peakPrice, p);
    }
    return;
  }
  if (event.event === 'CompleteEvent') {
    track.complete = true;
    return;
  }
  if (event.event !== 'TradeEvent') return;

  const p = priceOf(event.virtual_quote_reserves, event.virtual_token_reserves);
  const realSol = num(event.real_quote_reserves) / LAMPORTS;
  if (p > 0) {
    track.lastPrice = p;
    track.peakPrice = Math.max(track.peakPrice, p);
  }
  track.lastRealSol = realSol;
  track.peakRealSol = Math.max(track.peakRealSol, realSol);
  track.lastSlot = slot;
}

function ingestFill(fill: Json): void {
  const mint = String(fill.mint ?? '');
  if (!mint) return;
  const side = String(fill.side ?? '');
  const status = String(fill.status ?? '');
  if (side === 'buy') pendingBuys.delete(mint);
  if (side === 'sell') pendingSells.delete(mint);
  if (status !== 'filled') return;
  if (side === 'buy' && num(fill.quote_lamports) >= 10_000_000) {
    boughtEnough.add(mint);
  }
  if (side === 'sell' && boughtEnough.has(mint)) {
    roundTripped.add(mint);
  }
}

// ---------------------------------------------------------------- decisions

interface Candidate {
  mint: string;
  kind: 'probe' | 'conv' | 'fallback';
  realSol: number;
  sol: number;
}

function collectCandidates(slot: number, touched: Set<string>): Candidate[] {
  const out: Candidate[] = [];
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  // Pace probes across the window instead of spending them in minute one.
  const probeAllowance = Math.min(
    PROBE_MAX_COUNT,
    6 + Math.floor(elapsed / 2500),
  );
  const needFallback =
    elapsed >= FALLBACK_AFTER_SLOTS &&
    roundTripped.size + held.size < ROUND_TRIP_TARGET;

  for (const mint of touched) {
    if (attempted.has(mint) || held.has(mint)) continue;
    if (pendingBuys.has(mint) || pendingSells.has(mint)) continue;
    const track = coins.get(mint);
    if (!track || track.complete || track.lastPrice <= 0) continue;
    const age = slot - track.createdSlot;
    const real = track.lastRealSol;

    if (real >= CONV_MIN_REAL_SOL && age <= CONV_MAX_AGE_SLOTS) {
      if (convCount < CONV_MAX_COUNT) {
        // Stay inside the per-batch cap: at most 1% of the real reserve.
        const sol = Math.min(CONV_SOL, 0.009 * real);
        out.push({ mint, kind: 'conv', realSol: real, sol });
      }
      continue;
    }

    const dip = track.peakPrice > 0 ? 1 - track.lastPrice / track.peakPrice : 0;
    const pullbackOk = dip >= PROBE_MIN_DIP && real >= 0.7 * track.peakRealSol;
    if (
      real >= PROBE_MIN_REAL_SOL &&
      age <= PROBE_MAX_AGE_SLOTS &&
      (pullbackOk || real >= PROBE_BIG_REAL_SOL)
    ) {
      if (probeCount < probeAllowance) {
        out.push({ mint, kind: 'probe', realSol: real, sol: PROBE_SOL });
      }
      continue;
    }

    if (needFallback && real >= FALLBACK_MIN_REAL_SOL && age <= 6000) {
      out.push({ mint, kind: 'fallback', realSol: real, sol: FALLBACK_SOL });
    }
  }

  // Conviction first, then the largest curves; mint breaks ties so the
  // order never depends on map iteration luck.
  const rank = { conv: 0, probe: 1, fallback: 2 } as const;
  out.sort(
    (a, b) =>
      rank[a.kind] - rank[b.kind] ||
      b.realSol - a.realSol ||
      (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
  );
  return out;
}

function decide(batch: Json): OrderOut[] {
  const slot = typeof batch.slot === 'number' ? batch.slot : 0;
  if (firstSlot < 0) firstSlot = slot;
  const orders: OrderOut[] = [];

  const fills = Array.isArray(batch.fills) ? (batch.fills as Json[]) : [];
  for (const fill of fills) ingestFill(fill);

  const touched = new Set<string>();
  const events = Array.isArray(batch.events) ? (batch.events as Json[]) : [];
  for (const event of events) {
    ingestEvent(event, slot);
    if (typeof event.mint === 'string') touched.add(event.mint);
  }
  const marks = Array.isArray(batch.marks) ? (batch.marks as Json[]) : [];
  for (const mark of marks) {
    const mint = String(mark.mint ?? '');
    if (!mint) continue;
    const track = trackFor(mint, slot);
    const p = priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves);
    if (p > 0) {
      track.lastPrice = p;
      track.peakPrice = Math.max(track.peakPrice, p);
    }
    track.lastRealSol = num(mark.real_quote_reserves) / LAMPORTS;
    track.lastSlot = slot;
  }

  // The account block is the truth about what we hold.
  const account = (batch.account ?? {}) as Json;
  cashSol = num(account.cash_lamports) / LAMPORTS;
  const positions = new Map<string, { tokens: string; costSol: number }>();
  const rawPositions = Array.isArray(account.positions)
    ? (account.positions as Json[])
    : [];
  for (const pos of rawPositions) {
    const mint = String(pos.mint ?? '');
    if (!mint || num(pos.token_amount) <= 0) continue;
    positions.set(mint, {
      tokens: String(pos.token_amount),
      costSol: num(pos.cost_lamports) / LAMPORTS,
    });
    if (!held.has(mint)) {
      held.set(mint, { kind: 'probe', entrySlot: slot, peakPrice: 0 });
    }
  }
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint) && !pendingBuys.has(mint)) held.delete(mint);
  }

  // Approximate equity for the drawdown brake: cash plus held tokens at
  // the last seen curve price (cost stands in when no price is known).
  let equitySol = cashSol;
  for (const [mint, pos] of positions) {
    const track = coins.get(mint);
    equitySol +=
      track && track.lastPrice > 0
        ? (num(pos.tokens) * track.lastPrice) / LAMPORTS
        : pos.costSol;
  }

  // Exits first: freeing a slot matters more than opening a new one.
  for (const [mint, pos] of positions) {
    if (pendingSells.has(mint)) continue;
    const track = coins.get(mint);
    const meta = held.get(mint);
    if (!track || !meta || track.lastPrice <= 0 || pos.costSol <= 0) continue;
    meta.peakPrice = Math.max(meta.peakPrice, track.lastPrice);
    // Return implied by cost basis vs current mark value of the tokens.
    const markSol = (num(pos.tokens) * track.lastPrice) / LAMPORTS;
    const ret = markSol / pos.costSol - 1;
    const peakRet =
      meta.peakPrice > 0 && track.lastPrice > 0
        ? ret + (meta.peakPrice / track.lastPrice - 1) * (1 + ret)
        : ret;
    const takeProfit =
      meta.kind === 'conv' ? CONV_TAKE_PROFIT : PROBE_TAKE_PROFIT;
    const stopLoss = meta.kind === 'conv' ? CONV_STOP_LOSS : PROBE_STOP_LOSS;
    const shouldExit =
      track.complete ||
      ret >= takeProfit ||
      ret <= -stopLoss ||
      (peakRet > TRAIL_ARM && ret <= peakRet - TRAIL_GIVEBACK) ||
      slot - meta.entrySlot > MAX_HOLD_SLOTS;
    if (shouldExit) {
      orders.push({
        side: 'sell',
        client_id: nextClientId(),
        mint,
        token_amount: pos.tokens,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pendingSells.add(mint);
    }
  }

  // Entries, respecting the open-position cap including pending buys.
  let openCount = positions.size + pendingBuys.size;
  for (const cand of collectCandidates(slot, touched)) {
    if (openCount >= MAX_OPEN) break;
    if (orders.length >= 12) break;
    if (cand.kind === 'conv' && equitySol < EQUITY_FLOOR_SOL) continue;
    const sol = Math.min(cand.sol, cashSol * 0.5);
    if (sol < 0.011) continue; // below the round-trip guardrail size
    orders.push({
      side: 'buy',
      client_id: nextClientId(),
      mint: cand.mint,
      quote_lamports: String(Math.floor(sol * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    attempted.add(cand.mint);
    pendingBuys.add(cand.mint);
    held.set(cand.mint, { kind: cand.kind, entrySlot: slot, peakPrice: 0 });
    if (cand.kind === 'probe') probeCount += 1;
    if (cand.kind === 'conv') convCount += 1;
    openCount += 1;
    cashSol -= sol;
  }

  return orders;
}

// --------------------------------------------------------------------- main

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  let msg: Json;
  try {
    msg = JSON.parse(trimmed) as Json;
  } catch {
    continue;
  }
  if (msg.type === 'hello') {
    const capital = (msg.capital ?? {}) as Json;
    cashSol = num(capital.lamports) / LAMPORTS || 10;
    continue;
  }
  if (msg.type === 'batch') {
    const orders = decide(msg);
    process.stdout.write(
      JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n',
    );
    continue;
  }
  if (msg.type === 'done') break;
}
