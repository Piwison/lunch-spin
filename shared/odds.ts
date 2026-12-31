/**
 * How likely each place is, and why. The server picks with these weights
 * (`spins.create`) and the "This round" panel shows them, so what a person reads
 * there is the pick itself and not a description of it.
 */
import { applyStarWeights } from "./restaurantRating";
import { applyVoteWeights } from "./session";
import { applyCuisineRotation, computeWeights, type Weighted } from "./weight";

export interface PlaceWeightInput {
  ids: readonly number[];
  /** The wheel's fairness mode and cuisine rotation. */
  fairness: boolean;
  rotate: boolean;
  /** When the team last had lunch at each place; absent = never. */
  lastLunchAt: ReadonlyMap<number, Date>;
  /** Each place's cuisine tag, for every place on the wheel, in play or not. */
  cuisineOf: ReadonlyMap<number, number | null>;
  /** The team's average stars; absent = nobody has rated it. */
  averages: ReadonlyMap<number, number>;
  now: Date;
}

export interface PlaceWeight extends Weighted {
  /** Fairness only: whole days since the last lunch there, null = never been. */
  days: number | null | undefined;
  /** Rotation only: held back because the team had this cuisine lately. */
  cuisineLately: boolean;
  average: number | undefined;
}

/** Everything that weighs on a place before today's votes. */
export function placeWeights(input: PlaceWeightInput): PlaceWeight[] {
  const { ids, fairness, rotate, lastLunchAt, cuisineOf, averages, now } = input;
  const fair: Weighted[] = fairness
    ? computeWeights(ids.map((id) => ({ restaurantId: id, lastPickedAt: lastLunchAt.get(id) ?? null })), { now })
    : ids.map((id) => ({ restaurantId: id, weight: 1 }));

  let rotated = fair;
  if (rotate) {
    const cuisineLast = new Map<number, Date>();
    lastLunchAt.forEach((at, id) => {
      const cuisine = cuisineOf.get(id);
      if (cuisine == null) return;
      const known = cuisineLast.get(cuisine);
      if (!known || at > known) cuisineLast.set(cuisine, at);
    });
    rotated = applyCuisineRotation(
      fair,
      ids.map((id) => ({ restaurantId: id, cuisineId: cuisineOf.get(id) ?? null })),
      cuisineLast,
      { now },
    );
  }

  return applyStarWeights(rotated, new Map(averages)).map((w, i) => {
    const last = lastLunchAt.get(w.restaurantId);
    return {
      ...w,
      days: fairness ? (last ? Math.max(0, Math.floor((now.getTime() - last.getTime()) / 86400000)) : null) : undefined,
      cuisineLately: rotated[i]!.weight < fair[i]!.weight,
      average: averages.get(w.restaurantId),
    };
  });
}

/** Each place's share of the wheel right now, votes included; they add up to 1. */
export function roundOdds(
  inPlay: readonly number[],
  weights: readonly Weighted[],
  votes: Map<number, number>,
): Map<number, number> {
  const known = new Map(weights.map((w) => [w.restaurantId, w.weight]));
  const final = applyVoteWeights(
    inPlay.map((id) => ({ restaurantId: id, weight: known.get(id) ?? 1 })),
    votes,
  );
  const total = final.reduce((sum, w) => sum + w.weight, 0);
  return new Map(final.map((w) => [w.restaurantId, w.weight / total]));
}
