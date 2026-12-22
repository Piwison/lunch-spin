/**
 * Which of today's decisions the Wheel tab turns into.
 *
 * Several people can each decide (shared/lunch.ts: the unit is the person), but
 * the tab has room to say one thing, so one of them leads and the rest are
 * listed under it. The rule: the newest among YOUR spin and the ones someone
 * announced to the team; if there is neither, the newest of all.
 *
 * Announced decisions lead because that is the one the whole team was told, and
 * the team opening the app should all see the same place. Your own leads over an
 * unannounced one because you just made it. A teammate's unannounced spin never
 * displaces either: it may only have been someone trying the wheel.
 */
import { taipeiDayIndex } from "./lunch";

export interface TodayDecision {
  spinId: number;
  spunBy: number;
  spunAt: Date;
  /** Announced to the team (spins.accept). */
  accepted: boolean;
}

export interface TodaysAnswer<T> {
  main: T;
  /** Everything else decided today, newest first. */
  others: T[];
}

const newestFirst = (a: TodayDecision, b: TodayDecision) =>
  b.spunAt.getTime() - a.spunAt.getTime() || b.spinId - a.spinId;

/** Rows can outlive their day: the entry payload is cached in the browser, and a
 *  tab can sit open past midnight. */
const isToday = (row: TodayDecision, now: Date) =>
  taipeiDayIndex(row.spunAt) === taipeiDayIndex(now);

/**
 * `heldSpinId` is a teammate's spin that has just landed and is being offered as
 * a replay — it stays out until the viewer has had the chance to watch it.
 */
export function todaysAnswer<T extends TodayDecision>(
  rows: readonly T[],
  viewerId: number,
  now: Date,
  heldSpinId: number | null = null
): TodaysAnswer<T> | null {
  const today = rows
    .filter(r => isToday(r, now) && r.spinId !== heldSpinId)
    .sort(newestFirst);
  const main = today.find(r => r.accepted || r.spunBy === viewerId) ?? today[0];
  if (!main) return null;
  return { main, others: today.filter(r => r !== main) };
}

/**
 * Today's decisions with the viewer's just-landed spin already in them.
 *
 * The server's list only catches up a round trip after the result closes, and
 * until then the tab would fall back to a wheel asking to be spun again. Retires
 * the viewer's earlier decision exactly as the server is about to: an
 * unannounced one always, an announced one only when this spin replaced it.
 */
export function withOwnSpin<T extends TodayDecision>(
  rows: readonly T[],
  own: T | null,
  replacedSpinId: number | null
): readonly T[] {
  if (!own || rows.some(r => r.spinId === own.spinId)) return rows;
  return [
    ...rows.filter(
      r =>
        r.spunBy !== own.spunBy || (r.accepted && r.spinId !== replacedSpinId)
    ),
    own,
  ];
}

/**
 * The announced decision of the viewer's that a new spin takes the place of.
 *
 * Announcing pins a spin so that playing with the wheel afterwards cannot undo
 * what the team was told. Choosing "pick another" is not playing — the place was
 * full, or shut — so the new spin names the one it replaces and the server lets
 * go of it. An unannounced spin needs nothing: the last spin of the day wins.
 */
export function replacesMine(
  rows: readonly TodayDecision[],
  viewerId: number,
  now: Date
): number | null {
  const mine = rows
    .filter(r => r.spunBy === viewerId && r.accepted && isToday(r, now))
    .sort(newestFirst);
  return mine[0]?.spinId ?? null;
}
