import { describe, expect, it } from "vitest";
import { placeWeights, roundOdds } from "./odds";

const now = new Date("2026-09-24T04:00:00Z");
const daysAgo = (n: number) => new Date(now.getTime() - n * 86400000);
const none = { fairness: false, rotate: false, lastLunchAt: new Map(), cuisineOf: new Map(), averages: new Map(), now };

describe("placeWeights", () => {
  it("weighs every place the same on a plain wheel", () => {
    expect(placeWeights({ ...none, ids: [1, 2] }).map((p) => p.weight)).toEqual([1, 1]);
  });

  it("counts the days in fairness mode, and says how many", () => {
    const [a, b] = placeWeights({ ...none, ids: [1, 2], fairness: true, lastLunchAt: new Map([[1, daysAgo(4)]]) });
    expect(a).toMatchObject({ weight: 5, days: 4 });
    expect(b).toMatchObject({ weight: 31, days: null });
  });

  it("says nothing about days or cuisine while those rules are off", () => {
    const [a] = placeWeights({ ...none, ids: [1], lastLunchAt: new Map([[1, daysAgo(4)]]), cuisineOf: new Map([[1, 7]]) });
    expect(a).toEqual({ restaurantId: 1, weight: 1, days: undefined, cuisineLately: false, average: undefined });
  });

  it("damps a cuisine eaten yesterday, wherever it was eaten", () => {
    // Place 3 is not on this wheel right now, and it is still ramen the team had.
    const [ramen, thai, plain] = placeWeights({
      ...none,
      ids: [1, 2, 4],
      rotate: true,
      lastLunchAt: new Map([[3, daysAgo(1)]]),
      cuisineOf: new Map([[1, 7], [2, 8], [3, 7]]),
    });
    expect(ramen).toMatchObject({ cuisineLately: true });
    expect(ramen!.weight).toBeCloseTo(1 / 3);
    expect(thai).toMatchObject({ weight: 3, cuisineLately: false });
    expect(plain).toMatchObject({ weight: 1, cuisineLately: false });
  });

  it("applies the team's stars", () => {
    const [low, high] = placeWeights({ ...none, ids: [1, 2], averages: new Map([[1, 1], [2, 5]]) });
    expect(low).toMatchObject({ weight: 0.15, average: 1 });
    expect(high).toMatchObject({ weight: 1.6, average: 5 });
  });
});

describe("roundOdds", () => {
  const w = [
    { restaurantId: 1, weight: 1 },
    { restaurantId: 2, weight: 1 },
    { restaurantId: 3, weight: 8 },
  ];
  it("shares out only among the places in play", () => {
    expect(roundOdds([1, 2], w, new Map())).toEqual(new Map([[1, 0.5], [2, 0.5]]));
  });
  it("moves with a vote", () => {
    expect(roundOdds([1, 2], w, new Map([[1, 1]]))).toEqual(new Map([[1, 0.8], [2, 0.2]]));
  });
  it("treats a place it has no weight for as an ordinary one", () => {
    expect(roundOdds([1, 9], w, new Map())).toEqual(new Map([[1, 0.5], [9, 0.5]]));
  });
  it("is empty with nothing in play", () => {
    expect(roundOdds([], w, new Map())).toEqual(new Map());
  });
});
