import { useMemo, useRef, useState } from "react";
import type { RoundOp } from "@shared/session";
import { trpc } from "@/lib/trpc";
import type { ErrorLike } from "@/lib/userError";

type Pending = { wheelId: number; op: RoundOp };

/** One queue for all three, so the server hears two taps in the order they were
 *  made. Sent side by side, "want it" and "take it back" could land reversed. */
const IN_ORDER = { scope: { id: "round-marks" } };

/**
 * The viewer's votes, vetoes and "clear", shown before the server answers.
 *
 * Each used to wait for its own request and then for the round to be read again
 * — two round trips, 0.7s on an office network — before the button changed
 * colour, so people pressed twice. Now a tap is held in `ops`, which the caller
 * lays over the server's round (shared/session `applyRoundOps`), and let go once
 * the round has been read again with it in. A tap that fails is let go at once
 * and reported.
 */
export function useRoundMarks(
  wheelId: number | null,
  onFailed: (e: ErrorLike) => void
) {
  const utils = trpc.useUtils();
  const [pending, setPending] = useState<readonly Pending[]>([]);
  const inFlight = useRef(new Set<Promise<unknown>>());
  const vote = trpc.session.vote.useMutation(IN_ORDER);
  const veto = trpc.session.veto.useMutation(IN_ORDER);
  const clear = trpc.session.clear.useMutation(IN_ORDER);

  const run = async (
    op: RoundOp,
    send: (wheelId: number) => Promise<unknown>
  ) => {
    if (wheelId == null) return;
    const entry: Pending = { wheelId, op };
    const letGo = () => setPending(p => p.filter(x => x !== entry));
    setPending(p => [...p, entry]);
    const request = send(wheelId);
    inFlight.current.add(request);
    try {
      await request;
    } catch (e) {
      letGo();
      onFailed(e as ErrorLike);
    } finally {
      inFlight.current.delete(request);
    }
    // Cancels a poll already on its way, which may have left before the write.
    await utils.wheels.realtime.invalidate({ wheelId });
    letGo();
  };

  const mark = (kind: "vote" | "veto") => (restaurantId: number, on: boolean) =>
    void run({ type: "mark", kind, restaurantId, on }, id =>
      (kind === "vote" ? vote : veto).mutateAsync({
        wheelId: id,
        restaurantId,
        on,
      })
    );

  // Held steady between taps: the wheel's own list is derived from it.
  const ops = useMemo(
    () => pending.filter(p => p.wheelId === wheelId).map(p => p.op),
    [pending, wheelId]
  );

  return {
    ops,
    vote: mark("vote"),
    veto: mark("veto"),
    clear: () =>
      void run({ type: "clear" }, id => clear.mutateAsync({ wheelId: id })),
    /** Resolves once the server has heard everything tapped so far. Never rejects. */
    heard: () => Promise.allSettled(inFlight.current),
  };
}
