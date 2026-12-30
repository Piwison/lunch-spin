import { describe, expect, it } from "vitest";
import { pickWinner, rememberPick, stillInPlay } from "./pick";

describe("pickWinner", () => {
  it("throws when there are no candidates", () => {
    expect(() => pickWinner([])).toThrow();
  });

  it("returns the only candidate", () => {
    expect(pickWinner([42], () => 0.99)).toBe(42);
  });

  it("maps rng=0 to the first candidate and rng→1 to the last", () => {
    const ids = [10, 20, 30, 40];
    expect(pickWinner(ids, () => 0)).toBe(10);
    expect(pickWinner(ids, () => 0.999999)).toBe(40);
  });

  it("selects the candidate for a mid-range rng", () => {
    const ids = [10, 20, 30, 40];
    expect(pickWinner(ids, () => 0.5)).toBe(30);
  });

  it("only ever returns a value from the candidate list", () => {
    const ids = [1, 2, 3];
    for (let i = 0; i < 50; i++) {
      expect(ids).toContain(pickWinner(ids));
    }
  });
});

describe("a visitor's spins never repeat a place until they reload", () => {
  it("leaves out what has been picked, in the wheel's own order", () => {
    expect(stillInPlay([1, 2, 3, 4], [3, 1])).toEqual([2, 4]);
    expect(stillInPlay([1, 2, 3], [])).toEqual([1, 2, 3]);
  });

  it("goes through every place once before any comes round again", () => {
    const ids = [1, 2, 3, 4, 5];
    let picked: number[] = [];
    const seen: number[] = [];
    for (let i = 0; i < ids.length; i++) {
      const won = pickWinner(stillInPlay(ids, picked));
      seen.push(won);
      picked = rememberPick(ids, picked, won);
    }
    expect([...seen].sort()).toEqual(ids);
  });

  it("starts over once everything has been picked, still without the one just shown", () => {
    expect(rememberPick([1, 2, 3], [1, 2], 3)).toEqual([3]);
    expect(stillInPlay([1, 2, 3], [3])).toEqual([1, 2]);
  });

  it("never strands the wheel: one place alone, or only picked ones left after a removal", () => {
    expect(rememberPick([7], [], 7)).toEqual([]);
    expect(stillInPlay([1, 2], [1, 2, 3])).toEqual([1, 2]);
    expect(stillInPlay([], [1])).toEqual([]);
  });

  it("remembers a place once", () => {
    expect(rememberPick([1, 2, 3], [1], 1)).toEqual([1]);
  });
});
