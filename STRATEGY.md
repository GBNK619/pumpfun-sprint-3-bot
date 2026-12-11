# Strategy: launch sniper, fast exits

## The bet

On Pump.fun, a fresh bonding curve does most of its moving in its first few
slots, and most launches go nowhere or get dumped by their own creator. This
bot does not try to pick winners by name or theme. It buys the *shape* of a
clean launch, in small fixed size, and leaves quickly whichever way it goes.
Over a six-hour replay that means many small round trips instead of a few
large convictions, which also fits the guardrails (at least 20 coins traded,
drawdown capped) without forcing trades.

## Entry filters (all must pass)

- **Age**: at most 3 slots since the coin's CreateEvent. Later than that,
  the early move this strategy is buying is already gone.
- **Real SOL reserves** between 0.3 and 30 SOL: some SOL has actually been
  paid into the curve, but it has not already been pumped by earlier buyers.
- **Creator's first buy** at most 2.5 SOL: a creator who loads up heavily at
  launch holds a large share to dump on everyone after them.
- **At most 3 non-creator buyers** so far: the coin is not already crowded,
  so the entry price is still close to the launch price.
- The creator has not sold, and we have not already bought this mint.

Why real reserves and not virtual ones: a fresh Pump.fun curve's virtual
quote reserves start at exactly 30 SOL by construction and only grow as
people buy, so a filter band on virtual reserves cannot express "still
early" — an earlier version of this bot filtered on virtual reserves
between 0.3 and 30 SOL, which only passed before any buy had happened,
exactly when the harness's per-mint buy cap (a share of real reserves) was
near zero and every stake fell below the 0.01 SOL floor, so it never traded
at all in local grading. Real reserves start at zero and track the SOL
actually paid in, so the 0.3 to 30 SOL band on real reserves is the filter
that means what it says.

## Sizing and harness caps

- Fixed stake of **0.10 SOL** per coin, clamped down to the harness's
  per-mint buy cap (a share of the mint's real SOL reserve) when that cap is
  smaller, and skipped entirely if the cap falls below the 0.01 SOL
  round-trip guardrail floor.
- Never more open-plus-pending positions than `caps.max_open_positions`,
  never more orders per batch than `caps.max_orders_per_batch`, and never a
  buy that free cash (after pending orders and transaction fees) cannot cover.

## Exits (checked every batch, before entries)

- **Creator sells**: exit immediately, whatever the price. The one actor who
  knows the launch is over just told us.
- **Take profit** at +15% over cost, valued at the curve's latest reserves.
- **Stop loss** at -12% under cost, same valuation.
- **Max hold** of 10 slots: a launch that has not moved in 10 slots is not
  the trade this bot signed up for, so the slot and the capital go to the
  next launch instead.

Sells use a wide slippage tolerance because exit certainty matters more than
the last few basis points on a curve that may be collapsing; buys use a
tighter one so a fill far from the decision price is refused.

## Determinism

The harness runs every entry twice and requires identical action logs. The
bot reads no clock, no environment and no randomness; every decision derives
from the hello, batch events, marks, fills and account the harness sends.
Constants are validated at startup so a parameter edit that drifts from the
intended values fails loudly instead of trading quietly on wrong numbers.

## Validation

grade-local (process driver): net PnL -0.326905533 SOL on dev data, 387 fills over 196 coins, win rate 14.3%, max drawdown 0.0468, guardrails met. Below hold-cash on dev data; submitted as-is.
