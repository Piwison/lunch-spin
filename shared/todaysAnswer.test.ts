import { describe, expect, it } from "vitest";
import {
  replacesMine,
  todaysAnswer,
  withOwnSpin,
  type TodayDecision,
} from "./todaysAnswer";

const AMY = 1;
const BEN = 2;
const CAL = 3;

/** `hhmm` on the Taipei day of 2026-09-24 (UTC+8). */
const at = (hhmm: string, day = "2026-09-24") =>
  new Date(`${day}T${hhmm}:00+08:00`);
const NOW = at("12:30");
const d = (
  spinId: number,
  spunBy: number,
  hhmm: string,
  accepted = false,
  day?: string
): TodayDecision => ({
  spinId,
  spunBy,
  spunAt: at(hhmm, day),
  accepted,
});
const pick = (
  rows: TodayDecision[],
  viewer: number,
  held: number | null = null
) => {
  const a = todaysAnswer(rows, viewer, NOW, held);
  return a && { main: a.main.spinId, others: a.others.map(o => o.spinId) };
};

describe("todaysAnswer — which decision the Wheel tab turns into", () => {
  it("is null while nobody has decided", () => {
    expect(todaysAnswer([], AMY, NOW)).toBeNull();
  });

  it("is the team's one decision, for the spinner and for everyone else", () => {
    const rows = [d(1, AMY, "12:05")];
    expect(pick(rows, AMY)).toEqual({ main: 1, others: [] });
    expect(pick(rows, BEN)).toEqual({ main: 1, others: [] });
  });

  it("puts your own spin first over one a teammate made but never sent out", () => {
    const rows = [d(1, AMY, "12:05"), d(2, BEN, "12:10")];
    expect(pick(rows, AMY)).toEqual({ main: 1, others: [2] });
    expect(pick(rows, BEN)).toEqual({ main: 2, others: [1] });
  });

  it("follows the newest announcement, so the whole team sees the same place", () => {
    const rows = [d(1, BEN, "11:30"), d(2, AMY, "12:05", true)];
    expect(pick(rows, BEN)).toEqual({ main: 2, others: [1] });
    expect(pick(rows, CAL)).toEqual({ main: 2, others: [1] });
  });

  it("shows your own spin when you made it after the announcement", () => {
    const rows = [d(1, AMY, "12:05", true), d(2, BEN, "12:10")];
    expect(pick(rows, BEN)).toEqual({ main: 2, others: [1] });
  });

  it("does not let a teammate's idle spin push an announcement aside", () => {
    const rows = [d(1, AMY, "12:05", true), d(2, BEN, "12:10")];
    expect(pick(rows, CAL)).toEqual({ main: 1, others: [2] });
  });

  it("with nothing of yours and nothing announced, takes the newest", () => {
    const rows = [d(1, AMY, "12:05"), d(2, BEN, "12:10")];
    expect(pick(rows, CAL)).toEqual({ main: 2, others: [1] });
  });

  it("lists the other decisions newest first, whatever order they arrive in", () => {
    const rows = [d(3, CAL, "12:20"), d(1, AMY, "12:05"), d(2, BEN, "12:10")];
    expect(pick(rows, AMY)).toEqual({ main: 1, others: [3, 2] });
  });

  it("drops yesterday's rows — a cached payload or a tab left open overnight", () => {
    expect(
      todaysAnswer([d(1, AMY, "12:05", true, "2026-09-23")], AMY, NOW)
    ).toBeNull();
  });

  it("leaves out a teammate's spin whose replay is still on offer", () => {
    const rows = [d(1, AMY, "12:05"), d(2, BEN, "12:10")];
    expect(pick([d(2, BEN, "12:10")], AMY, 2)).toBeNull();
    expect(pick(rows, CAL, 2)).toEqual({ main: 1, others: [] });
  });
});

describe("withOwnSpin — the answer before the server's list catches up", () => {
  it("adds the spin and retires my earlier one, as the server will", () => {
    const rows = [d(1, AMY, "11:50"), d(2, BEN, "12:00")];
    expect(
      withOwnSpin(rows, d(3, AMY, "12:05"), null).map(r => r.spinId)
    ).toEqual([2, 3]);
  });

  it("keeps an announced spin of mine unless this spin replaced it", () => {
    const rows = [d(1, AMY, "11:50", true)];
    expect(
      withOwnSpin(rows, d(3, AMY, "12:05"), null).map(r => r.spinId)
    ).toEqual([1, 3]);
    expect(withOwnSpin(rows, d(3, AMY, "12:05"), 1).map(r => r.spinId)).toEqual(
      [3]
    );
  });

  it("steps aside once the server's list has it", () => {
    const listed = [d(3, AMY, "12:05", true)];
    expect(withOwnSpin(listed, d(3, AMY, "12:05"), null)).toBe(listed);
  });

  it("is the list itself when I have not spun", () => {
    const rows = [d(1, AMY, "11:50")];
    expect(withOwnSpin(rows, null, null)).toBe(rows);
  });
});

describe("replacesMine — which announced decision a new spin retires", () => {
  it("is my announced spin of today", () => {
    expect(replacesMine([d(1, AMY, "12:05", true)], AMY, NOW)).toBe(1);
  });

  it("is nothing when mine was never announced: the rule already replaces it", () => {
    expect(replacesMine([d(1, AMY, "12:05")], AMY, NOW)).toBeNull();
  });

  it("is never a teammate's decision, and never yesterday's", () => {
    expect(replacesMine([d(1, BEN, "12:05", true)], AMY, NOW)).toBeNull();
    expect(
      replacesMine([d(1, AMY, "12:05", true, "2026-09-23")], AMY, NOW)
    ).toBeNull();
  });
});
