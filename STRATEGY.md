# Pump15 strategy

Paper-trading bot for the pump.fun 6-hour replay (10 SOL, ranked by net
PnL, guardrails: round trips of at least 0.01 SOL on at least 20 coins,
max drawdown at most 50%, positive PnL to qualify for a prize).

## What the dev data showed

I replayed the kit's 24-hour dev window at batch level — decisions on a
slot's events, fills two slots later, roughly 1.25% curve fees each way.
The headline finding: chasing momentum is a trap here. Buying a coin the
moment its curve crosses a reserve milestone (5–30 SOL raised) lost
about 11% per trade on average, because the crossing slot is usually a
bundled pump and the fill lands after the move. Early sniping and
dip-buying dead coins were worse. The least-bad entries were pullbacks
after a genuine run while most raised SOL was still in the curve, and
late-stage coins (50+ SOL raised) still trading, where graduation drift
can carry the price further.

Since nearly every rule is negative after fees, the bot is built for
bounded downside with live upside rather than maximum activity.

## The two sleeves

- **Probes (0.03 SOL, at most 26, paced across the window):** coins that
  raised at least 10 SOL within ~17 minutes of creation and either
  pulled back at least 8% from their peak price while keeping at least
  70% of peak raised SOL, or already raised 25+ SOL. These clear the
  20-coin round-trip guardrail and act as lottery tickets.
- **Conviction (0.3 SOL, at most 6):** coins with 50+ SOL raised, still
  trading, sized inside the 1%-of-real-reserve per-batch cap. Skipped
  entirely if approximate equity falls below 9.65 SOL.

One entry attempt per coin, at most 5 open positions, deterministic
candidate ordering (conviction first, then largest curve, mint as
tiebreak).

## Exits

Take profit +45% (probes) / +40% (conviction), stop loss −22% / −25%, a
trailing exit that arms at +35% and sells 25 points below the peak so a
real runner is not capped, and a time stop after 1200 slots (~8
minutes) to free the position slot. If the tape is quiet and round
trips are short after 30,000 slots, a fallback buys small active coins
(3+ SOL raised, 0.02 SOL) so the guardrail still clears.

## Local replay results (approximate harness)

Four consecutive 6-hour slices of the dev window: +0.030, −0.151,
−0.143, −0.033 SOL, with 25–30 round-tripped coins each and max
drawdown under 2%. Full 24 hours: +0.191 SOL, 38 round-trip coins,
2.0% max drawdown. Hold-cash baseline is exactly 0 by construction.
Two runs on the same window produced byte-identical replies.
