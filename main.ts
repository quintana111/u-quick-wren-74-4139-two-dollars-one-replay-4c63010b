// Two Dollars, One Replay — "Tight Sniper" v2.
//
// Same strategy as v1, rewritten from the spec: snipe a fresh coin only while it is
// at most three batches old, only when the tape shows no dev dump, few early buyers,
// no outsized crowd sell and no dip below its launch price; then ride it for +15%
// or cut it at -12%, at most ten batches, and dump immediately if the dev sells
// after we entered. All money math is bigint lamports; every price comparison is
// cross-multiplied so no division ever decides a trade.
import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---- sizing and exit constants (exact) ------------------------------------
const STAKE = LAMPORTS_PER_SOL / 10n; // 0.10 SOL per snipe
const MIN_BUY = LAMPORTS_PER_SOL / 200n; // 0.005 SOL smallest ticket
const SCALE = 1_000_000_000n; // price is scaled by 1e9 lamports per token
const BPS_DEN = 10_000n;
const TAKE_PROFIT_BPS = 11_500n; // exit at +15%
const STOP_LOSS_BPS = 8_800n; // exit at -12%
const MAX_AGE = 3; // batches after creation during which a buy is allowed
const MAX_HOLD = 10; // batches after entry before a forced exit
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 5000;
const MIN_REAL = 300_000_000n; // 0.3 SOL of real reserves
const MAX_REAL = 30_000_000_000n; // 30 SOL of real reserves
const MAX_DEV_BUY = 2_500_000_000n; // 2.5 SOL the dev may buy in the create batch
const MAX_BUYERS = 3; // at most three non-maker buyers before we enter
const MAX_SELL_BPS = 10_000n; // worst single crowd sell, in bps of reserves

// ---- per-coin tape ---------------------------------------------------------
interface CoinNote {
  birthPrice: bigint; // scaled launch price (virtual reserves at creation)
  birthSeq: number; // batch.seq of the CreateEvent
  birthSlot: number; // slot of the CreateEvent
  maker: string; // creator address
  makerSpent: bigint; // SOL the maker bought in the create batch
  trades: number; // TradeEvents seen on the coin
  backers: Set<string>; // distinct non-maker buyers
  boughtByCrowd: bigint; // SOL bought by non-makers
  soldByCrowd: bigint; // SOL sold by non-makers
  worstSellBps: bigint; // largest single crowd sell, bps of reserves before it
  makerDumped: boolean; // the maker sold at any point
  settled: boolean; // one-shot buy decision already taken
  heldSince: number; // batch.seq the position first appeared, -1 when not held
  makerDumpedAtEntry: boolean; // makerDumped snapshot taken when the position opened
}

function freshNote(ev: {
  mint: string;
  slot: number;
  creator: string;
  virtual_quote_reserves: string;
  virtual_token_reserves: string;
}, seq: number): CoinNote {
  return {
    birthPrice: scaledPrice(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)),
    birthSeq: seq,
    birthSlot: ev.slot,
    maker: ev.creator,
    makerSpent: 0n,
    trades: 0,
    backers: new Set<string>(),
    boughtByCrowd: 0n,
    soldByCrowd: 0n,
    worstSellBps: 0n,
    makerDumped: false,
    settled: false,
    heldSince: -1,
    makerDumpedAtEntry: false,
  };
}

// Scaled price from virtual reserves; 0 when the curve holds no tokens.
function scaledPrice(vq: bigint, vt: bigint): bigint {
  if (vt === 0n) return 0n;
  return (vq * SCALE) / vt;
}

// Fold one trade into its coin's tape. Runs for every TradeEvent, in order.
function noteTrade(note: CoinNote, ev: {
  slot: number;
  user: string;
  is_buy: boolean;
  sol_amount: string;
  real_quote_reserves: string;
}): void {
  const sol = BigInt(ev.sol_amount);
  note.trades += 1;
  if (ev.user === note.maker && ev.slot === note.birthSlot) {
    note.makerSpent += sol;
  } else if (ev.is_buy && ev.user !== note.maker) {
    note.backers.add(ev.user);
    note.boughtByCrowd += sol;
  } else if (!ev.is_buy && ev.user === note.maker) {
    note.makerDumped = true;
  } else if (!ev.is_buy && ev.user !== note.maker) {
    note.soldByCrowd += sol;
    const before = BigInt(ev.real_quote_reserves) + sol;
    const bps = before === 0n ? 0n : (sol * BPS_DEN) / before;
    if (bps > note.worstSellBps) note.worstSellBps = bps;
  }
}

// ---- exits -----------------------------------------------------------------
// Walk the account's own positions in order. A position that just appeared gets
// its entry batch stamped; then it is sold in full on take-profit, stop-loss,
// max hold, or a dev dump that started after entry.
function exitPositions(
  state: BotState,
  batch: Batch,
  ledger: Map<string, CoinNote>,
  orders: (BuyInput | SellInput)[],
): void {
  const cap = state.hello.caps.max_orders_per_batch;
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) return;
    const note = ledger.get(mint);
    if (note === undefined) continue;
    if (note.heldSince < 0) {
      note.heldSince = batch.seq;
      note.makerDumpedAtEntry = note.makerDumped;
    }
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const tokens = pos.token_amount;
    const entry = (pos.cost_lamports * SCALE) / tokens;
    const now = scaledPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (now === 0n) continue;
    const up = now * BPS_DEN >= entry * TAKE_PROFIT_BPS;
    const down = now * BPS_DEN <= entry * STOP_LOSS_BPS;
    const stale = batch.seq - note.heldSince >= MAX_HOLD;
    const rugged = note.makerDumped && !note.makerDumpedAtEntry;
    if (up || down || stale || rugged) {
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
}

// ---- entries ----------------------------------------------------------------
// One TradeEvent at a time, in event order. A coin gets exactly one decision:
// pass every rug filter and buy, or fail any of them and never be considered
// again. Age is judged against the batch the trade arrived in.
function enterPositions(
  state: BotState,
  batch: Batch,
  ledger: Map<string, CoinNote>,
  orders: (BuyInput | SellInput)[],
): void {
  const cap = state.hello.caps.max_orders_per_batch;
  let cashLeft = state.freeCashLamports();
  let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
  const fee = state.txFeeLamports();
  for (const ev of batch.events) {
    if (ev.event !== 'TradeEvent') continue;
    const note = ledger.get(ev.mint);
    if (note === undefined || note.settled) continue;
    const curve = state.curves.get(ev.mint);
    if (curve === undefined || curve.complete) continue;
    note.settled = true;
    if (batch.seq - note.birthSeq > MAX_AGE) continue;
    const real = curve.real_quote_reserves;
    if (real < MIN_REAL || real > MAX_REAL) continue;
    if (note.makerSpent > MAX_DEV_BUY) continue;
    if (note.backers.size > MAX_BUYERS) continue;
    if (note.makerDumped) continue;
    if (note.soldByCrowd > note.boughtByCrowd) continue;
    if (note.worstSellBps > MAX_SELL_BPS) continue;
    const now = scaledPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (now < note.birthPrice) continue;
    if (slotsLeft <= 0) continue;
    let amount = STAKE;
    const ceiling = state.maxBuyLamports(ev.mint);
    if (ceiling < amount) amount = ceiling;
    if (amount < MIN_BUY) continue;
    if (cashLeft < amount + fee) continue;
    if (orders.length >= cap) continue;
    orders.push({ side: 'buy', mint: ev.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cashLeft -= amount + fee;
    slotsLeft -= 1;
  }
}

// ---- driver -----------------------------------------------------------------
const ledger = new Map<string, CoinNote>();

await runBot({
  onBatch(state, batch) {
    // First fold the whole batch's tape in, in event order.
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        if (!ledger.has(ev.mint)) ledger.set(ev.mint, freshNote(ev, batch.seq));
      } else if (ev.event === 'TradeEvent') {
        const note = ledger.get(ev.mint);
        if (note !== undefined) noteTrade(note, ev);
      }
    }
    const orders: (BuyInput | SellInput)[] = [];
    exitPositions(state, batch, ledger, orders);
    // Coins no longer held lose their entry stamp, so a later re-entry re-arms.
    for (const [mint, note] of ledger) {
      if (note.heldSince >= 0 && !state.positions.has(mint)) {
        note.heldSince = -1;
      }
    }
    enterPositions(state, batch, ledger, orders);
    return orders;
  },
});
