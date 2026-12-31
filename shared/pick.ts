/**
 * Pure winner selection for a spin.
 *
 * The server (not the browser) decides which restaurant wins, so a shared wheel
 * can't be tampered with from the client and every member sees the same result.
 * `rng` is injectable so the choice is deterministic under test.
 */
export function pickWinner(candidateIds: number[], rng: () => number = Math.random): number {
  if (candidateIds.length === 0) throw new Error("pickWinner requires at least one candidate");
  const idx = Math.min(candidateIds.length - 1, Math.floor(rng() * candidateIds.length));
  return candidateIds[idx]!;
}

/**
 * A visitor who is not signed in has no history, so nothing stopped the same
 * place coming up twice running. These two keep a page's own spins from
 * repeating: the page holds the list in memory, so a reload forgets it. The
 * signed-in wheel does not use them — there the server excludes, from real
 * lunches.
 *
 * What is still in play, in the wheel's order. If only picked places are left
 * (the rest were removed), they all are: an empty wheel cannot be spun.
 */
export function stillInPlay(ids: readonly number[], picked: readonly number[]): number[] {
  const left = ids.filter((id) => !picked.includes(id));
  return left.length > 0 ? left : [...ids];
}

/**
 * The list after `won` came up. Once every place has had its turn the round
 * starts over, still without the one just shown.
 */
export function rememberPick(ids: readonly number[], picked: readonly number[], won: number): number[] {
  const next = picked.includes(won) ? [...picked] : [...picked, won];
  if (ids.some((id) => !next.includes(id))) return next;
  return ids.length > 1 ? [won] : [];
}
