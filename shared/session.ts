/**
 * Pure logic for a shared wheel's day of decisions: vetoes ("not today") and
 * votes ("want it"), which count only on the Taipei day they were made
 * (shared/realtimeState `isActiveMark`, rows in `round_marks`), and each
 * person's standing "I don't eat" (`user_dietary`), which applies on the days
 * that person is actually here (`dietaryForPresent`).
 */

import type { Weighted } from "./weight";

export interface SessionMarks {
  restaurantId: number;
  userIds: number[];
}

export interface DietaryMarks {
  userId: number;
  tagIds: number[];
}

export interface SessionState {
  vetoes: SessionMarks[];
  votes: SessionMarks[];
  // The "I don't eat" settings of everyone here today (dietaryForPresent). The
  // group respects the union: a restaurant carrying anyone's tag is out.
  dietary: DietaryMarks[];
}

/** One row of someone's standing "I don't eat" setting. */
export interface DietaryPref {
  userId: number;
  tagId: number;
}

/**
 * Whose "I don't eat" shapes the wheel: everyone who has opened it today, plus
 * the person spinning. A teammate who is not at lunch today does not shrink
 * everyone else's wheel — that was the trouble with a setting that lasts — and
 * the spinner always counts, present row or not, since they are here by
 * definition.
 */
export function dietaryForPresent(
  prefs: readonly DietaryPref[],
  presentUserIds: Iterable<number>,
  spinnerId: number | null,
): DietaryMarks[] {
  const here = new Set(presentUserIds);
  if (spinnerId != null) here.add(spinnerId);
  const byUser = new Map<number, number[]>();
  for (const p of prefs) {
    if (!here.has(p.userId)) continue;
    const list = byUser.get(p.userId);
    if (list) list.push(p.tagId);
    else byUser.set(p.userId, [p.tagId]);
  }
  return Array.from(byUser, ([userId, tagIds]) => ({ userId, tagIds })).sort((a, b) => a.userId - b.userId);
}

export const EMPTY_SESSION: SessionState = { vetoes: [], votes: [], dietary: [] };

/** Restaurant ids vetoed by at least one person. */
export function vetoedIds(state: SessionState): number[] {
  return state.vetoes.filter((m) => m.userIds.length > 0).map((m) => m.restaurantId);
}

/** restaurantId -> number of votes. */
export function voteCounts(state: SessionState): Map<number, number> {
  return new Map(state.votes.filter((m) => m.userIds.length > 0).map((m) => [m.restaurantId, m.userIds.length]));
}

/** Something the viewer did to the round that the server has not answered yet. */
export type RoundOp =
  | { type: "mark"; kind: "vote" | "veto"; restaurantId: number; on: boolean }
  | { type: "clear" };

function withMark(marks: SessionMarks[], restaurantId: number, userId: number, on: boolean): SessionMarks[] {
  const current = marks.find((m) => m.restaurantId === restaurantId);
  if ((current?.userIds.includes(userId) ?? false) === on) return marks;
  if (!current) return [...marks, { restaurantId, userIds: [userId] }];
  const userIds = on ? [...current.userIds, userId] : current.userIds.filter((id) => id !== userId);
  return marks.map((m) => (m === current ? { restaurantId, userIds } : m));
}

/**
 * The round as the viewer has left it: the server's state with their unanswered
 * taps laid over it, in the order they were made. An overlay rather than a write
 * into the cached state, because the round is polled — a poll that left before
 * the tap and lands after it would put the old state back under their finger.
 * Laying an op over a state that already has it changes nothing, so it does not
 * matter which of the two arrives first.
 */
export function applyRoundOps(state: SessionState, userId: number, ops: readonly RoundOp[]): SessionState {
  let next = state;
  for (const op of ops) {
    if (op.type === "clear") next = { ...next, votes: [], vetoes: [] };
    else if (op.kind === "vote") next = { ...next, votes: withMark(next.votes, op.restaurantId, userId, op.on) };
    else next = { ...next, vetoes: withMark(next.vetoes, op.restaurantId, userId, op.on) };
  }
  return next;
}

/**
 * The order the round lists places in: most votes first, then by name — decided
 * once, when a place first appears. `previous` is the order already on screen
 * and it is kept, so a vote never moves the row out from under the finger that
 * cast it, and a teammate's vote never moves the one you are about to tap.
 */
export function roundOrder(
  places: readonly { id: number; name: string }[],
  votes: ReadonlyMap<number, number>,
  previous: readonly number[],
): number[] {
  const here = new Set(places.map((p) => p.id));
  const kept = previous.filter((id) => here.has(id));
  const known = new Set(kept);
  const added = places
    .filter((p) => !known.has(p.id))
    .sort((a, b) => (votes.get(b.id) ?? 0) - (votes.get(a.id) ?? 0) || a.name.localeCompare(b.name));
  return [...kept, ...added.map((p) => p.id)];
}

/** Who is ahead among the places still on the wheel, ties included. Null until
 *  one of them has a vote. */
export function leadingPlaces(
  votes: ReadonlyMap<number, number>,
  inPlay: readonly number[],
): { ids: number[]; votes: number } | null {
  const most = Math.max(0, ...inPlay.map((id) => votes.get(id) ?? 0));
  if (most === 0) return null;
  return { ids: inPlay.filter((id) => votes.get(id) === most), votes: most };
}

/** Drop vetoed restaurants from a candidate list. */
export function applyVetoes(candidateIds: number[], vetoed: Iterable<number>): number[] {
  const set = new Set(vetoed);
  return candidateIds.filter((id) => !set.has(id));
}

/** Union of every member's avoided tags for the round. */
export function excludedDietaryTagIds(state: SessionState): number[] {
  const set = new Set<number>();
  for (const m of state.dietary) for (const t of m.tagIds) set.add(t);
  return Array.from(set);
}

export interface DietaryFilterable {
  tags: { id: number }[];
}

/** Drop restaurants that carry any avoided (dietary) tag. */
export function applyDietary<T extends DietaryFilterable>(restaurants: T[], excludedTagIds: Iterable<number>): T[] {
  const set = new Set(excludedTagIds);
  if (set.size === 0) return restaurants;
  return restaurants.filter((r) => !r.tags.some((t) => set.has(t.id)));
}

// How much each vote adds to a restaurant's spin weight.
export const VOTE_WEIGHT = 3;

/**
 * Fold votes into base spin weights (uniform or fairness-derived): each vote
 * adds `voteWeight` to that restaurant's slice, so a popular pick is favoured
 * without guaranteeing it.
 */
export function applyVoteWeights(base: Weighted[], votes: Map<number, number>, voteWeight = VOTE_WEIGHT): Weighted[] {
  return base.map((w) => ({
    restaurantId: w.restaurantId,
    weight: w.weight + (votes.get(w.restaurantId) ?? 0) * voteWeight,
  }));
}
