// Pump.fun launch sniper for the agent-fun/replay/v2 harness.
//
// Idea: most of a fresh bonding curve's move happens in its first slots, and
// most launches are junk. So this bot only buys brand-new coins whose launch
// shape looks clean (small creator buy, almost nobody else in yet, real
// reserves still small), stakes a fixed 0.10 SOL, and gets out fast:
// +15% take profit, -12% stop loss, 10 slots at most, and immediately if the
// creator sells. Deterministic: no clock, no randomness, no environment reads.

import { runBot, LAMPORTS_PER_SOL, BPS } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- strategy constants (validated at the bottom of this file) ----
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 10n; // 0.10 SOL per coin
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL guardrail floor
const MAX_ENTRY_AGE_SLOTS = 3; // enter at most 3 slots after launch
// Real reserves, not virtual: a fresh curve's virtual_quote_reserves starts
// at exactly 30 SOL by construction and only grows, so a virtual band can
// never describe "still early". Real reserves start at zero and track the
// SOL actually paid in, which is the early-ness this filter wants.
const MIN_REAL_SOL = (3n * LAMPORTS_PER_SOL) / 10n; // 0.3 SOL of real reserves
const MAX_REAL_SOL = 30n * LAMPORTS_PER_SOL; // 30 SOL of real reserves
const MAX_CREATOR_BUY = (25n * LAMPORTS_PER_SOL) / 10n; // 2.5 SOL
const MAX_NON_CREATOR_BUYERS = 3;
const TAKE_PROFIT_BPS = 1500n; // +15% over cost
const STOP_LOSS_BPS = 1200n; // -12% under cost
const MAX_HOLD_SLOTS = 10;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 3000; // exits value certainty over price

interface CoinWatch {
  createdSlot: number;
  creator: string;
  creatorBuyLamports: bigint; // creator's first buy; 0n until seen
  nonCreatorBuyers: Set<string>;
  creatorSold: boolean;
  entered: boolean; // we already sent a buy for this mint
}

const watch = new Map<string, CoinWatch>();
const entrySlot = new Map<string, number>(); // mint -> slot we decided to buy
const exitSent = new Set<string>(); // mints with a sell already in flight

/** Gross SOL a full sell would return at the curve's latest reserves. */
function sellValueLamports(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens === 0n) return 0n;
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  if (vq === 0n || vt === 0n) return 0n;
  // Constant-product out amount for selling `tokens` into the curve.
  return (vq * tokens) / (vt + tokens);
}

function shouldExit(state: BotState, batch: Batch, mint: string): boolean {
  const holding = state.positions.get(mint);
  if (holding === undefined) return false;
  const w = watch.get(mint);
  if (w !== undefined && w.creatorSold) return true; // creator dumping: leave now
  const since = entrySlot.get(mint);
  if (since !== undefined && batch.slot - since >= MAX_HOLD_SLOTS) return true;
  const value = sellValueLamports(state, mint, holding.token_amount);
  if (value === 0n || holding.cost_lamports === 0n) return false;
  if (value * BPS >= holding.cost_lamports * (BPS + TAKE_PROFIT_BPS)) return true;
  if (value * BPS <= holding.cost_lamports * (BPS - STOP_LOSS_BPS)) return true;
  return false;
}

function passesLaunchFilters(state: BotState, batch: Batch, mint: string, w: CoinWatch): boolean {
  if (w.entered || w.creatorSold) return false;
  if (batch.slot - w.createdSlot > MAX_ENTRY_AGE_SLOTS) return false;
  if (w.creatorBuyLamports > MAX_CREATOR_BUY) return false;
  if (w.nonCreatorBuyers.size > MAX_NON_CREATOR_BUYERS) return false;
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return false;
  const rq = curve.real_quote_reserves;
  if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) return false;
  return true;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  // 1) Learn from this slot's events: launches, creator behaviour, early buyers.
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!watch.has(e.mint)) {
        watch.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          creatorBuyLamports: 0n,
          nonCreatorBuyers: new Set<string>(),
          creatorSold: false,
          entered: false,
        });
      }
    } else if (e.event === 'TradeEvent') {
      const w = watch.get(e.mint);
      if (w === undefined) continue;
      if (e.user === w.creator) {
        if (e.is_buy && w.creatorBuyLamports === 0n) {
          w.creatorBuyLamports = BigInt(e.sol_amount);
        }
        if (!e.is_buy) w.creatorSold = true;
      } else if (e.is_buy) {
        w.nonCreatorBuyers.add(e.user);
      }
    }
  }

  // Forget exit markers for positions that are fully closed.
  for (const mint of [...exitSent]) {
    if (!state.positions.has(mint)) exitSent.delete(mint);
  }

  const orders: OrderInput[] = [];
  const orderCap = state.hello.caps.max_orders_per_batch;

  // 2) Exits first: a slot spent deciding is a slot the curve moves against us.
  for (const mint of state.positions.keys()) {
    if (orders.length >= orderCap) break;
    if (exitSent.has(mint)) continue;
    if (!shouldExit(state, batch, mint)) continue;
    const holding = state.positions.get(mint);
    if (holding === undefined || holding.token_amount === 0n) continue;
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    exitSent.add(mint);
  }

  // 3) Entries: fresh, clean launches only, respecting every harness cap.
  let committed = state.committedPositionCount();
  const positionCap = state.hello.caps.max_open_positions;
  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();

  for (const [mint, w] of watch) {
    if (orders.length >= orderCap) break;
    if (committed >= positionCap) break;
    if (state.positions.has(mint)) continue;
    if (!passesLaunchFilters(state, batch, mint, w)) continue;

    // The harness caps one reply's buys on a mint at a share of its real SOL
    // reserve; stake the fixed 0.10 SOL or whatever the cap allows, but
    // never below the 0.01 SOL round-trip guardrail floor.
    const cap = state.maxBuyLamports(mint);
    const stake = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
    if (stake < MIN_BUY_LAMPORTS) continue;
    if (freeCash < stake + txFee) continue;

    orders.push({
      side: 'buy',
      mint,
      quote_lamports: stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    w.entered = true;
    entrySlot.set(mint, batch.slot);
    committed += 1;
    freeCash -= stake + txFee;
  }

  // 4) Prune watches that can never be entered again, keeping held coins.
  for (const [mint, w] of watch) {
    const stale = batch.slot - w.createdSlot > MAX_ENTRY_AGE_SLOTS;
    if (stale && !state.positions.has(mint) && !w.entered) watch.delete(mint);
  }

  return orders;
}

// ---- read-back validation of the constants above ----
// If any parameter drifts from the intended strategy, fail loudly on stderr
// before the first batch instead of trading on wrong numbers.
function validateConstants(): void {
  const checks: Array<[string, boolean]> = [
    ['stake is 0.10 SOL', STAKE_LAMPORTS === 100_000_000n],
    ['min buy is 0.01 SOL', MIN_BUY_LAMPORTS === 10_000_000n],
    ['entry age cap is 3 slots', MAX_ENTRY_AGE_SLOTS === 3],
    ['real SOL floor is 0.3 SOL', MIN_REAL_SOL === 300_000_000n],
    ['real SOL ceiling is 30 SOL', MAX_REAL_SOL === 30_000_000_000n],
    ['creator buy cap is 2.5 SOL', MAX_CREATOR_BUY === 2_500_000_000n],
    ['non-creator buyer cap is 3', MAX_NON_CREATOR_BUYERS === 3],
    ['take profit is +15%', TAKE_PROFIT_BPS === 1500n],
    ['stop loss is -12%', STOP_LOSS_BPS === 1200n],
    ['max hold is 10 slots', MAX_HOLD_SLOTS === 10],
    ['stake above guardrail floor', STAKE_LAMPORTS > MIN_BUY_LAMPORTS],
    ['real reserve band is ordered', MIN_REAL_SOL < MAX_REAL_SOL],
  ];
  for (const [name, ok] of checks) {
    if (!ok) throw new Error(`constant validation failed: ${name}`);
  }
}

validateConstants();

await runBot({ onBatch });
