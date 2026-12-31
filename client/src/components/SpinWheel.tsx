import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { breaksAtSpaces } from "@shared/displayFit";
import {
  EASE_DECAY,
  EASE_EXIT,
  EASE_STANDARD,
  FREE_SPIN_SPEED,
  SPIN_TIMELINE,
  landingRotationDeg,
  planLanding,
  planLateLanding,
  normalizeDeg,
  paneCenterDeg,
  panes,
  labelRay,
  restingWheelMetrics,
  wedgeClipPolygon,
  visibleLabels,
  WHEEL_REF_FRAME_PX,
} from "@shared/wheelGeometry";
import { useReducedMotion } from "@/hooks/useReducedMotion";
import { useLang } from "@/i18n";

export interface WheelSegment {
  id: number;
  label: string;
  /** The restaurant's tag colour. The Ember wheel is colourless glass and does
   *  not use it, but it still drives the Places-tab dots and the result, so it
   *  stays on the type rather than being threaded separately. */
  color: string;
}

interface SpinWheelProps {
  segments: WheelSegment[];
  onSpinEnd: (segment: WheelSegment) => void;
  isSpinning: boolean;
  /**
   * What to say when nothing is in play. Defaults to "add restaurants", which is
   * only true on a genuinely empty wheel — a wheel whose places are all excluded
   * or filtered out needs different advice, and the caller is the one that knows
   * which case this is.
   */
  emptyHint?: ReactNode;
  onSpinStart: () => void;
  targetId?: number | null;
  /**
   * Whether the camera is pushed into the wheel.
   *
   * Owned by the parent, not inferred here: the zoom starts on spin and HOLDS
   * through the landed result until Lock it in or Respin, so it spans two states
   * the wheel does not know about. One owner, one fact — AGENTS.md failure mode
   * 14 is what happens when two effects each decide this for themselves.
   */
  zoomed?: boolean;
  /** The pane that won, once the wheel has landed. Takes the persimmon wash. */
  winnerId?: number | null;
  /** The result is up: the camera pulls out and the disc stands clear of it. */
  receded?: boolean;
  /**
   * No camera: the wheel turns where it stands, at the size it stands.
   *
   * For the pages a visitor sees before signing in. There the push-in took a
   * page they had been reading for ten seconds and filled the phone with one
   * pale disc ("too big, oppressive"), and the result covered the hub it had
   * been centred on. In place, nothing moves until there is a result; then
   * `receded` lifts the disc just clear of the sheet, so the whole wheel and
   * the pane that won stay in view above it.
   */
  inPlace?: boolean;
  /**
   * Fires when a DIFFERENT pane arrives at the pointer — not every frame.
   *
   * The readout has to name whatever is under the pointer, including mid-spin,
   * but a state update per frame would cost the whole frame budget. A pane
   * change happens a few dozen times in a spin, not sixty times a second.
   */
  onPointerIndexChange?: (index: number) => void;
}

/**
 * The pointer sits on the TOP rim, pointing down into the disc. 0° is 3
 * o'clock, so top is 270°.
 *
 * It used to sit on the left (180°) and the zoom camera rotated the whole disc
 * 90° to bring it to top centre. That rotation was the reason the wheel looked
 * like a different object once the spin started — the thing you were reading
 * physically turned a quarter turn under you. With the pointer already at the
 * top, the camera has nothing to rotate: it only scales, and the pane under the
 * pointer is a fixed point that never moves.
 */
const POINTER_DEG = 270;

/**
 * The resting disc sits fully on-screen: 92% of the frame width, centred.
 *
 * The circle breaking an edge is still the signature motif, but §4 now scopes it
 * to the ZOOMED spin, the Places map and the History ring. A labelled disc is
 * the exception: a circle that breaks an edge cannot carry readable labels on
 * the part that is off-screen, and the labels are the point of the resting
 * state. The zoom is where it genuinely breaks both edges.
 */
const DISC_TO_FRAME = 0.92;
const DISC_CENTER_X = 0.5;

/** Degrees the disc counter-rotates on the wind-up, before it releases. */
const WINDUP_DEG = 14;

/* FREE_SPIN_SPEED, the fixed decay and planLanding live in shared/wheelGeometry:
   they bound how long a landing can take, which is what SPIN_REVEAL_DELAY_MS —
   how long teammates wait before they are told — is derived from. */

/** Zoomed disc diameter, as a multiple of the frame width (spec §4). */
const ZOOM_DISC_TO_FRAME = 1.9;

/**
 * The scale the label type was drawn for, and the floor the camera never goes
 * under. `ZOOM_DISC_TO_FRAME / DISC_TO_FRAME` is what the old fixed camera
 * resolved to (2.07) — the zoom is measured now, but this is still the size at
 * which the tier's font sizes were chosen, so it is what the type is held at.
 */
const ZOOM_BASE_SCALE = ZOOM_DISC_TO_FRAME / DISC_TO_FRAME;

/**
 * Ceiling on the measured zoom. A tall desktop viewport with no dock would
 * otherwise drive the disc to five or six times the frame, which puts the rim
 * so far outside the column that the neighbouring panes leave the screen and
 * the wheel stops reading as a wheel.
 */
const ZOOM_MAX_SCALE = 3.4;

/**
 * Breathing room between the disc's centre and the dock, in px.
 *
 * The centre lands just ABOVE the dock rather than exactly on it: the hub is a
 * disc of its own, and parking its middle on the dock's top edge puts half of
 * it behind the bar.
 */
const ZOOM_CENTRE_INSET = 12;


/** Where the pointer sits once the camera has pushed in — top centre. */
const ZOOM_POINTER_Y = 44;

/**
 * How far the hub shrinks once the camera is in.
 *
 * Not zero. The wedges have to converge on something or the centre reads as a
 * puncture, and the axle is also what the innermost end of every label stops
 * against. Small enough that at the zoom's magnification it is a detail rather
 * than the subject.
 */
const HUB_ZOOM_SCALE = 0.26;

/**
 * Where the wheel goes when its result is up: directly above the sheet
 * when there is room, and never higher than the page's own header.
 *
 * The sheet is not measured. It mounts in the same commit this moves in, and a
 * name on two lines only makes it cover a little more of the bottom of the
 * disc, which is the half that has nothing to say once the wheel has stopped.
 */
const RESULT_SHEET_PX = 392;
const RESULT_TOP_PX = 72;

/**
 * The Ember wheel.
 *
 * Rendered as DOM rather than canvas. The disc is a conic-gradient, the labels
 * are elements, and the whole thing turns on a single `--rot` custom property:
 * one style write per frame drives the disc, the label ring and every label's
 * counter-rotation together, and the browser composites it on the GPU instead of
 * repainting a canvas. That is also what makes per-label blur affordable in the
 * zoom (item 7) — it is one CSS filter per element rather than a `ctx.filter`
 * repaint per label per frame.
 *
 * Labels stay horizontal here. Rotation is scoped to the zoomed state only.
 */
export default function SpinWheel({
  segments: liveSegments,
  onSpinEnd,
  isSpinning,
  emptyHint,
  targetId,
  zoomed = false,
  winnerId = null,
  receded = false,
  inPlace = false,
  onPointerIndexChange,
}: SpinWheelProps) {
  const { t } = useLang();
  const frameRef = useRef<HTMLDivElement>(null);
  const rotRef = useRef<HTMLDivElement>(null);
  const [frameW, setFrameW] = useState(0);
  const angleRef = useRef(0);
  const rafRef = useRef(0);
  const lastRef = useRef(0);
  const zoomedRef = useRef(zoomed);
  const labelRefs = useRef<(HTMLDivElement | null)[]>([]);
  const pointerIndexRef = useRef(-1);
  /** Last written display/opacity per label, so identical writes are skipped. */
  const labelStateRef = useRef<{ shown: boolean; opacity: number }[]>([]);
  const pointerSvgRef = useRef<SVGSVGElement>(null);
  const tickRef = useRef<Animation | null>(null);
  /** The pane it stopped on, lit from the instant it stops: the parent only
   *  hears about it a beat later. */
  const [landedId, setLandedId] = useState<WheelSegment["id"] | null>(null);
  const [restRotation, setRestRotation] = useState(0);
  const onPointerIndexChangeRef = useRef(onPointerIndexChange);
  onPointerIndexChangeRef.current = onPointerIndexChange;
  const reducedMotion = useReducedMotion();
  const isSpinningRef = useRef(isSpinning);
  isSpinningRef.current = isSpinning;

  /**
   * The list this wheel is spinning, held still for the length of the spin.
   *
   * A spin is an animation OVER a list, so the list cannot change underneath it
   * — and on this app it always did. Spinning excludes the winner, so the list
   * arrives one shorter within a round trip of the landing, every single time,
   * with the result still on screen. Three separate faults came out of that one
   * fact, and each was fixed as its own thing before the shape was obvious:
   *
   *   · the disc re-seated to the new pane 0 — a measured 1713° snap backwards,
   *     behind the winner banner;
   *   · the winner's persimmon wash disappeared off the disc, because the pane
   *     it washes is found by looking the winner up in `segments` and the winner
   *     had just been taken out of them;
   *   · the pane count, the labels and the hairlines all re-drew mid-result.
   *
   * `zoomed` is the parent's single fact for "a spin is running or its result is
   * up" (see the prop's own note), which is exactly the window the list has to
   * hold for. It also covers the frame between Respin clearing the result and
   * the next spin starting, where the camera never actually leaves.
   */
  const frozenRef = useRef<WheelSegment[] | null>(null);
  const holding = isSpinning || zoomed;
  if (holding && !frozenRef.current) frozenRef.current = liveSegments;
  if (!holding && frozenRef.current) frozenRef.current = null;
  const segments = frozenRef.current ?? liveSegments;

  // Latest props mirrored into refs so the spin loop can read them without
  // listing them as effect dependencies — otherwise every unrelated re-render
  // (shared-wheel polling) would restart the spin and it would never stop.
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  const onSpinEndRef = useRef(onSpinEnd);
  onSpinEndRef.current = onSpinEnd;
  const targetIdRef = useRef(targetId);
  targetIdRef.current = targetId;

  /**
   * Seat pane 0 on the pointer — ONCE per set of places, never again.
   *
   * At rotation 0 the pointer lands exactly on a pane BOUNDARY whenever the
   * count divides 180 evenly: at eight places it sits precisely between panes 3
   * and 4, so the wheel opens pointing at nothing and the readout has to guess.
   *
   * The guard is the important half. The rAF loop owns the disc's rotation once
   * a spin starts, so an effect that re-seats whenever `isSpinning` changes
   * snaps the disc back to pane 0 the instant the spin ends — silently undoing
   * the landing while the winner banner says otherwise. Seeding is an INITIAL
   * VALUE, not a state the effect keeps restoring.
   */
  const seatedForRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const n = segments.length;
    // frameW is in the deps because the disc does not exist until the frame has
    // been measured — writing --rot before then lands on nothing.
    // `zoomed`, not just `isSpinning`: the rAF loop owns the disc from the first
    // frame of a spin until the camera pulls back out, and the result is on
    // screen for the whole second half of that (see the prop's own note). The
    // pane layout changes inside that window as a matter of course — the winner
    // is excluded the instant it is spun, and on a shared wheel a teammate can
    // add a place — so an effect keyed on the count fires exactly there, and
    // re-lays the wheel out under a banner still naming a pane it just moved.
    if (isSpinning || zoomed || n === 0 || frameW === 0) return;
    if (seatedForRef.current === n) return;
    seatedForRef.current = n;
    const seat = normalizeDeg(POINTER_DEG - paneCenterDeg(0, n));
    applyRotation(seat);
    setRestRotation(seat);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [segments.length, isSpinning, zoomed, frameW]);

  /**
   * How much vertical room the zoom has: from the pointer's reading line down to
   * the top of the dock.
   *
   * The camera used to scale by a constant, which meant the disc's centre landed
   * wherever that constant put it — on a 390x844 phone, 126px short of the dock,
   * with the label bands correspondingly short and long names truncated. The run
   * is a property of the VIEWPORT, not a number anyone can pick: it depends on
   * how much chrome sits above the wheel and how tall the dock is, and the dock
   * itself ends in `env(safe-area-inset-bottom)`.
   *
   * The dock's height is read by measuring a throwaway element sized to
   * `--dock-height` — the token is a `calc()` over `env()`, so `getPropertyValue`
   * hands back the unresolved expression and only layout can resolve it. Above
   * md the token is 0 because there is no dock (see index.css).
   */
  const [zoomRun, setZoomRun] = useState(0);
  /** From the frame's top to the bottom of the page: where the zoomed disc ends. */
  const [toPageEnd, setToPageEnd] = useState(0);
  /** The frame's top in the viewport, for the lift when a result is up. */
  const [frameTop, setFrameTop] = useState(0);
  /** The highest the lift may go: inside whatever scrolls the page, which cuts
   *  off anything above it (on a desktop that starts under the tabs). */
  const [ceiling, setCeiling] = useState(RESULT_TOP_PX);

  useLayoutEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const measure = () => {
      setFrameW(el.clientWidth);
      const probe = document.createElement("div");
      probe.style.cssText =
        "position:absolute;top:0;left:0;visibility:hidden;pointer-events:none;width:0;height:var(--dock-height)";
      document.body.appendChild(probe);
      const dockPx = probe.offsetHeight;
      probe.remove();
      const { top } = el.getBoundingClientRect();
      setZoomRun(window.innerHeight - dockPx - ZOOM_CENTRE_INSET - (top + ZOOM_POINTER_Y));
      setToPageEnd(window.innerHeight - top);
      setFrameTop(top);
      let box = el.parentElement;
      while (box && !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
      setCeiling(Math.max(RESULT_TOP_PX, box ? box.getBoundingClientRect().top + 14 : 0));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
    // `zoomed` re-measures because the frame's own offset in the page changes
    // when the CTA column below it fades out; `receded` because the page can be
    // scrolled between the tap and the landing.
  }, [zoomed, receded]);

  /**
   * The single write that turns the wheel.
   *
   * One custom property drives the disc, the label ring and every label's
   * counter-rotation. In the zoomed state it also repaints each label's opacity —
   * but only for the handful of labels within ±60° of the pointer, because
   * everything else is not in the DOM's way at all.
   */
  const applyRotation = (deg: number) => {
    angleRef.current = deg;
    rotRef.current?.style.setProperty("--rot", `${deg}deg`);
    if (zoomedRef.current) paintLabels(deg);
    reportPointerIndex(deg);
  };

  /**
   * Hand the disc back to rest, on the angle the spin actually landed on.
   *
   * The landing has to publish three things together or the two owners of the
   * disc's rotation — this rAF loop and the seat effect below — end up holding
   * different opinions about one fact (AGENTS.md failure mode 14), and BOTH ways
   * of disagreeing shipped:
   *
   *   · `restRotation` is what `labelRay` flips each label against, so leaving it
   *     on the pre-spin seat laid every label out for an orientation the disc is
   *     no longer in. Measured at 8 panes: 3 of 8 labels upside down after a
   *     landing, every one of them 270° out. Only the reduced-motion path used to
   *     set it, so the full-motion path — i.e. everyone — got the stale one.
   *   · `seatedForRef` is how the seat effect knows the disc is already placed.
   *     Not marking it left the effect free to re-seat, which it then did on the
   *     very next render, because excluding the winner is what a spin DOES and
   *     the effect keyed on the segment count.
   *   · the angle is normalised. `targetAngle` carries the spin's whole travel
   *     (the minimum turns plus the landing arc — 1957° for a 390px phone at 8 panes
   *     when the minimum was four),
   *     and any later re-seat to an absolute seat angle then reads as the disc
   *     unwinding every one of those turns. Measured: a 1713° snap backwards, on
   *     a disc sitting at 0.72 opacity behind the winner. Rotation is periodic
   *     and `--rot` is an unregistered custom property, so it cannot transition —
   *     normalising is invisible in the frame it happens and costs the re-seat
   *     4.75 turns.
   */
  const settleAt = (deg: number) => {
    const landed = normalizeDeg(deg);
    applyRotation(landed);
    setRestRotation(landed);
    seatedForRef.current = segmentsRef.current.length;
  };

  /** Which pane is at the pointer now — reported only when it changes. */
  const reportPointerIndex = (deg: number) => {
    const n = segmentsRef.current.length;
    if (!n) return;
    const sweep = 360 / n;
    const idx = Math.floor(normalizeDeg(POINTER_DEG - deg) / sweep) % n;
    if (idx === pointerIndexRef.current) return;
    pointerIndexRef.current = idx;
    tick();
    onPointerIndexChangeRef.current?.(idx);
  };

  /**
   * The pointer is knocked aside by every pane edge that passes it. At speed the
   * knocks run together and it leans; as the wheel slows they come apart, and
   * the last few are what says it is about to stop.
   */
  const tick = () => {
    if (!isSpinningRef.current || reducedMotion) return;
    tickRef.current?.cancel();
    tickRef.current =
      pointerSvgRef.current?.animate(
        [{ transform: "rotate(-20deg)" }, { transform: "rotate(0deg)" }],
        { duration: 170, easing: "cubic-bezier(0.3, 0, 0.3, 1)" },
      ) ?? null;
  };

  /**
   * Which labels are drawn in the zoom, and how strongly: full under the
   * pointer, quieter the further round they are. Written straight to the DOM
   * rather than through state, because this runs every frame.
   */
  const paintLabels = (deg: number) => {
    const count = segmentsRef.current.length;
    if (!count) return;
    const shown = new Map(
      visibleLabels(count, deg, POINTER_DEG).map((l) => [l.index, l])
    );
    for (let i = 0; i < count; i++) {
      const el = labelRefs.current[i];
      if (!el) continue;
      const l = shown.get(i);
      // Writing the same value again still invalidates style and layout, and
      // this runs 60 times a second across every label. Only write on change.
      const prev = labelStateRef.current[i];
      const opacity = l ? Math.round(l.opacity * 20) / 20 : 0;
      if (prev && prev.shown === !!l && prev.opacity === opacity) continue;
      labelStateRef.current[i] = { shown: !!l, opacity };
      if (!l) {
        // `display` rather than `visibility`: a hidden-but-displayed label still
        // takes part in layout and compositing, and each one of these is a
        // full-disc wrapper. At 24 places that was 20 wrappers being composited
        // every frame to show nothing. §4 says anything past the arc is not
        // rendered — this is what "not rendered" has to mean.
        el.style.display = "none";
        continue;
      }
      el.style.display = "contents";
      const inner = el.firstElementChild as HTMLElement | null;
      if (inner) inner.style.opacity = String(opacity);
    }
  };

  useEffect(() => {
    if (!isSpinning || segmentsRef.current.length === 0) return;
    setLandedId(null);

    const startedAt = performance.now();
    const startAngle = angleRef.current;
    const freeFloorAt = startedAt + SPIN_TIMELINE.windupMs + SPIN_TIMELINE.travelMs;

    // Resolved once the server names a winner. Until then the wheel free-spins:
    // the client never picks, it only keeps turning.
    let decayFrom = 0;
    let decayStartAngle = 0;
    let targetAngle = 0;
    let decayMs: number = SPIN_TIMELINE.decayMs;
    let planned = false;
    // When this frame loop first saw the server's answer. On time = in by the
    // moment the stop may begin; otherwise the stop begins the moment it lands.
    let answeredAt: number | null = null;
    let landSegment: WheelSegment | null = null;
    let phase: "windup" | "free" | "decay" = "windup";

    /** Which pane, and where it lands. The server named it; this only finds it. */
    const resolveTarget = () => {
      const segs = segmentsRef.current;
      const tId = targetIdRef.current;
      const idx = tId == null ? -1 : segs.findIndex((s) => s.id === tId);
      const targetIndex = idx >= 0 ? idx : Math.floor(Math.random() * segs.length);
      landSegment = segs[targetIndex] ?? null;
      return { targetIndex, count: segs.length };
    };

    /** Stop, light the pane, and let that be seen before the result covers it. */
    let beat = 0;
    const land = () => {
      settleAt(targetAngle);
      const landed = landSegment;
      if (!landed) return;
      setLandedId(landed.id);
      beat = window.setTimeout(
        () => onSpinEndRef.current(landed),
        reducedMotion ? 0 : SPIN_TIMELINE.beatMs,
      );
    };

    /** Decay position at `elapsed` ms into the fixed stop. */
    const decayAt = (elapsed: number) => {
      const p = Math.min(elapsed / decayMs, 1);
      return { p, angle: decayStartAngle + (targetAngle - decayStartAngle) * EASE_DECAY(p) };
    };

    const frame = (now: number) => {
      const elapsed = now - startedAt;

      if (phase === "windup") {
        // The disc loads up backwards before it releases.
        const p = Math.min(elapsed / SPIN_TIMELINE.windupMs, 1);
        applyRotation(startAngle - WINDUP_DEG * EASE_EXIT(p));
        if (p >= 1) {
          phase = "free";
          // The free phase integrates FREE_SPIN_SPEED over `now - lastRef`, so
          // it has to start its clock HERE. Left at `startedAt` it charged the
          // whole wind-up to the first free frame and the disc jumped ~285
          // degrees in one frame, at the exact moment of the release.
          lastRef.current = now;
        }
        rafRef.current = requestAnimationFrame(frame);
        return;
      }

      if (phase === "free") {
        const next = angleRef.current + FREE_SPIN_SPEED * (now - lastRef.current);
        lastRef.current = now;
        if (answeredAt == null && targetIdRef.current != null) answeredAt = now;
        // The spin is counted from the TAP (SPIN_TARGET_MS), not from the reply.
        // On time: keep turning at this speed until exactly one decay-arc short
        // of the winning seat, then the fixed stop — landing by SPIN_TARGET_MS.
        // Late: start slowing right now, sized to land as near that as it can.
        if (!planned && answeredAt != null && now >= freeFloorAt) {
          const { targetIndex, count } = resolveTarget();
          if (answeredAt <= freeFloorAt) {
            const plan = planLanding({ fromDeg: angleRef.current, targetIndex, count, pointerDeg: POINTER_DEG });
            decayStartAngle = plan.decayStartDeg;
            targetAngle = plan.targetDeg;
            decayMs = SPIN_TIMELINE.decayMs;
          } else {
            const plan = planLateLanding({
              fromDeg: next,
              targetIndex,
              count,
              pointerDeg: POINTER_DEG,
              elapsedMs: now - startedAt,
            });
            decayStartAngle = plan.decayStartDeg;
            targetAngle = plan.targetDeg;
            decayMs = plan.decayMs;
          }
          planned = true;
          // The names turn the right way up for where the disc will STOP, now,
          // while it is at full speed and nobody can read them. Left to the
          // landing, they were laid out for wherever the LAST spin had stopped:
          // measured over the final 0.4s, anything from none of the frames to
          // all of them had a name upside down, which then snapped over.
          setRestRotation(normalizeDeg(targetAngle));
        }
        if (planned && next >= decayStartAngle) {
          // Hand over mid-frame: the time spent past the start belongs to the
          // decay, so the disc never pauses or jumps at the handover.
          decayFrom = now - (next - decayStartAngle) / FREE_SPIN_SPEED;
          phase = "decay";
        } else {
          applyRotation(next);
          rafRef.current = requestAnimationFrame(frame);
          return;
        }
      }

      // Decay: one fixed curve from the free spin's own speed down to rest.
      // It opens at exactly FREE_SPIN_SPEED and only slows after that, so the
      // stop is the curve — there is no settle bounce to set the disc moving
      // again once it has come to rest.
      const { p, angle } = decayAt(now - decayFrom);
      lastRef.current = now;
      applyRotation(angle);
      if (p < 1) {
        rafRef.current = requestAnimationFrame(frame);
      } else {
        land();
      }
    };

    // Reduced motion: no wind-up, no free spin, no theatre. The shortest
    // forward turn onto the pane in 400ms — and it still waits for the server.
    const reducedFrame = (now: number) => {
      if (targetIdRef.current == null && landSegment == null) {
        rafRef.current = requestAnimationFrame(reducedFrame);
        return;
      }
      if (landSegment == null) {
        const { targetIndex, count } = resolveTarget();
        decayStartAngle = angleRef.current;
        targetAngle = landingRotationDeg({ fromDeg: decayStartAngle, targetIndex, count, pointerDeg: POINTER_DEG, minTurns: 0 });
        decayFrom = now;
        setRestRotation(normalizeDeg(targetAngle));
      }
      const p = Math.min((now - decayFrom) / SPIN_TIMELINE.reducedMs, 1);
      applyRotation(decayStartAngle + (targetAngle - decayStartAngle) * EASE_STANDARD(p));
      if (p < 1) {
        rafRef.current = requestAnimationFrame(reducedFrame);
      } else {
        land();
      }
    };

    lastRef.current = startedAt;
    rafRef.current = requestAnimationFrame(reducedMotion ? reducedFrame : frame);
    return () => {
      cancelAnimationFrame(rafRef.current);
      window.clearTimeout(beat);
    };
  }, [isSpinning, reducedMotion]);

  const count = segments.length;
  const discPx = Math.max(frameW * DISC_TO_FRAME, 1);
  const centerX = frameW * DISC_CENTER_X;
  // The whole resting geometry — disc, hub, band, tier, and the band-start fit
  // check — comes from one place, so the component never re-derives it.
  const metrics = restingWheelMetrics(frameW || 1, Math.max(count, 1));
  // Spec sets the resting label at 15px. Narrower wedges get a smaller size so a
  // name keeps a few more characters before the ellipsis — at 12 places the
  // wedge simply is not wide enough for a full name, and the zoom is where the
  // names become legible (headline-sized, one at a time).


  /**
   * The camera.
   *
   * On spin the wheel stops being an object on screen and becomes something the
   * camera pushes into. Rather than re-deriving every position for a second
   * layout, the whole disc takes one transform whose origin is the pointer
   * contact — the rim point the pane is read at, which is exactly the point that
   * must not move.
   *
   * The 90° rotation is what puts the pointer at top centre without touching the
   * geometry: POINTER_DEG stays 180 everywhere, and the camera turns the frame
   * so that the disc's left becomes the screen's top. The disc centre lands
   * directly below the pointer, which is what makes the hub read as the count
   * sinking below the fold.
   *
   * Scale is against the FRAME width, not the viewport, so a tablet's wheel
   * column zooms against its own column (item 14) rather than the whole screen.
   */
  /**
   * Scale so the disc's centre lands just above the dock.
   *
   * Clamped at the bottom by the scale the old fixed camera used: on a viewport
   * too short to fit the centre above the dock, sinking the centre BEHIND it is
   * the better failure — the label bands stay long and the hub is the only thing
   * lost — where zooming out would shorten every name to buy back a hub nobody
   * is reading mid-spin.
   */
  const zoomScale =
    discPx > 0
      ? Math.min(ZOOM_MAX_SCALE, Math.max(ZOOM_BASE_SCALE, zoomRun / (discPx / 2)))
      : 1;
  // The pointer contact: top centre of the disc, which is the one point on
  // screen that must not move when the camera pushes in.
  /**
   * The type is HELD at the size it renders today, rather than scaling with the
   * disc.
   *
   * This is the whole point of the bigger camera, and it is counter-intuitive:
   * magnifying the wheel on its own buys no extra characters, because the label
   * band and the font grow by the same factor and their ratio — which is what
   * decides how much of a name fits — never moves. Measured at 17 places, 6.7
   * characters before and 6.7 after. Dividing the type back down by the same
   * factor the camera multiplies by is what converts the extra radius into
   * extra name: 6.7 characters becomes 9.2.
   *
   * Capped at 1 so a viewport too short to reach the baseline scale cannot
   * inflate the type past its resting size.
   */
  const typeHold = zoomScale > 0 ? Math.min(1, ZOOM_BASE_SCALE / zoomScale) : 1;

  const contactX = centerX;
  const contactY = 0;
  const discLeft = centerX - discPx / 2;
  /** The camera is in for the spin only. With the result it pulls back out, so
   *  the whole wheel and the pane that won stand above the sheet. It used to
   *  stay in and blur the disc away behind glass: at the one moment that says
   *  WHICH pane won, there was a pale smudge where the pane had been. */
  const active = zoomed && !receded && !reducedMotion && !inPlace;
  const lift =
    receded && !reducedMotion
      ? Math.max(ceiling, Math.min(frameTop, window.innerHeight - RESULT_SHEET_PX - discPx)) - frameTop
      : 0;
  // One transform: park the contact point at (frame centre, ZOOM_POINTER_Y) and
  // scale about it. No rotation — see POINTER_DEG.
  const camera = active
    ? `translate(${frameW / 2 - contactX}px, ${ZOOM_POINTER_Y - contactY}px) scale(${zoomScale})`
    : lift
      ? `translateY(${lift}px)`
      : "none";

  /**
   * Whether the wheel is moving, and therefore whether its layers are worth
   * promoting.
   *
   * The disc's fill is a conic-gradient, and a conic is expensive to rasterise —
   * especially the hairline separator pass, which at twelve places is a 0.35°
   * band repeated every 30°. Rotating an un-promoted element re-rasterises all
   * of that every frame. Promoting the rotating layers means the gradient is
   * rasterised once and only the layer transform moves, which measured 49.9 ->
   * 58.1 fps at 4x CPU throttle.
   *
   * Gated rather than permanent: will-change on a 740px element holds real
   * texture memory, and at rest nothing is moving to pay for it.
   */
  const moving = isSpinning || active;
  const promote = moving
    ? ({ willChange: "transform", backfaceVisibility: "hidden" } as const)
    : undefined;

  const litId = winnerId ?? (holding ? landedId : null);
  const winnerIndex = litId == null ? -1 : segments.findIndex((s) => s.id === litId);
  const winnerSweep = count ? 360 / count : 0;
  const winnerStartDeg = winnerIndex >= 0 ? winnerIndex * winnerSweep : 0;

  useEffect(() => {
    zoomedRef.current = active;
    // Leaving the zoom returns every label to full strength; entering it
    // culls immediately rather than waiting for the next animation frame.
    // Both arms clear the cache in the same breath as they touch the DOM. The
    // cache is only sound while it is the ONLY writer: an unbraced else once let
    // the bulk reset run on every render, so the DOM said "visible" while the
    // cache still said "culled" and the culling never re-engaged.
    labelStateRef.current = [];
    if (active) {
      paintLabels(angleRef.current);
    } else {
      labelRefs.current.forEach((el) => {
        if (!el) return;
        el.style.display = "";
        const inner = el.firstElementChild as HTMLElement | null;
        if (inner) inner.style.opacity = "";
      });
    }
  });

  // Alternating colourless glass panes. Two stops per pane so each is a hard
  // edge, plus a hairline of separation drawn between them.
  // `from 90deg` reconciles two different zeroes: CSS conic-gradient starts at
  // 12 o'clock, while the geometry (and every CSS rotate() here) puts 0° at 3
  // o'clock. Without it the panes sit 90° round from their own labels — which
  // hides at 4, 6, 8 and 12 places, where 90° is a whole number of panes, and
  // shows up as a winner wash landing nowhere near the pointer at every count.
  const conic = count
    ? `conic-gradient(from 90deg, ${panes(count)
        .map(
          (p) =>
            `var(${p.heavy ? "--pane-heavy" : "--pane-light"}) ${p.startDeg}deg ${p.endDeg}deg`
        )
        .join(", ")})`
    : "conic-gradient(from 90deg, var(--pane-light) 0deg 360deg)";

  // The gap that makes the panes read as separated petals rather than a pie cut
  // by hairlines. Held at a constant ARC LENGTH rather than a constant angle, so
  // a 24-place wheel does not end up mostly gap.
  const gapDeg = count ? Math.min(1.6, (3.2 / (Math.PI * discPx)) * 360) : 0;
  const separators = count
    ? `repeating-conic-gradient(from 90deg, var(--pane-gap) 0deg ${gapDeg}deg, transparent ${gapDeg}deg ${360 / count}deg)`
    : "none";

  return (
    <div
      ref={frameRef}
      className="relative w-full"
      style={{
        height: discPx || undefined,
        // The wheel is drawn at a reference frame of 390px and every number in
        // the geometry scales off that. Below 390 it shrinks with the column;
        // above 390 it holds, rather than inflating a 618px disc to fill a
        // desktop column — the spec's "held at its drawn size, not scaled up".
        maxWidth: WHEEL_REF_FRAME_PX,
        marginInline: "auto",
        // NEVER clipped. The frame is 390x329 and the zoomed disc is 741px, so
        // `overflow: clip` was clipping a circle to a rectangle — which is a
        // rectangle, and it is the hard-edged box that showed up on screen the
        // moment the camera pushed in. The disc is meant to break its edges
        // here; the only thing that should cut it is the viewport, and the page
        // column's own overflow-x-clip does that horizontally.
        overflow: "visible",
        // …except at the bottom of the page. iOS 26 shows a strip of page behind
        // its floating toolbar, and nothing fixed can cover it, so the disc ran
        // on there below the fade and stopped dead at the browser's own edge.
        clipPath:
          zoomed && !inPlace && !reducedMotion && toPageEnd > discPx
            ? `inset(-100vh -100vw ${Math.round(discPx - toPageEnd)}px)`
            : undefined,
      }}
    >
      {frameW > 0 && (
        <>
          {/* The disc. Everything that turns lives under one --rot write. */}
          <div
            ref={rotRef}
            className="absolute top-0"
            style={{
              width: discPx,
              height: discPx,
              left: discLeft,
              ["--rot" as string]: "0deg",
              transform: camera,
              // The contact point in the disc's own coordinates: top centre.
              // Scaling about it is what keeps the pane being read still.
              transformOrigin: "50% 0%",
              transition: "transform var(--dur-zoom) var(--ease-zoom)",
              willChange: active ? "transform" : undefined,
            }}
          >
            {/* The shadow has its own layer because it must not turn. On the
                disc itself its offset went round with --rot: to the right at
                rest, and straight up after a landing — a grey slab above the
                wheel, cut off by the row over it. Gone while the camera is in:
                there the disc is the page, not an object lying on it. */}
            <div
              aria-hidden="true"
              className="absolute inset-0 rounded-full"
              style={{
                boxShadow: "var(--wheel-shadow)",
                opacity: active ? 0 : 1,
                transition: "opacity var(--dur-windup) var(--ease-standard)",
              }}
            />
            <div
              aria-hidden="true"
              className="absolute inset-0 rounded-full"
              style={{
                ...promote,
                transform: "rotate(var(--rot))",
                backgroundImage: `${separators}, ${conic}`,
                boxShadow: "inset 0 0 0 1px var(--glass-card-border)",
              }}
            />

            {/* Warm highlight. A lighting effect on the frame, not on the disc,
                so it stays put while the wheel turns underneath it.

                Promoted like its siblings: it is a full-disc gradient sitting on
                top of layers that transform every frame, and an unpromoted
                overlay in that position is re-rastered on each one. */}
            <div
              aria-hidden="true"
              className="absolute inset-0 rounded-full pointer-events-none"
              style={{ ...promote, backgroundImage: "var(--wheel-highlight)" }}
            />

            {/* The winning pane fills with persimmon and steps out of the disc
                toward the pointer. Its own conic, so it rides --rot with the
                disc and needs no second source of truth for where the pane is.
                The step is applied after the turn: up, whatever the angle.
                Every stop ramps, because a hard one is drawn as a staircase. */}
            {winnerIndex >= 0 && (
              <div
                aria-hidden="true"
                className="absolute inset-0 rounded-full pointer-events-none pane-won"
              >
                <div
                  className="absolute inset-0 rounded-full"
                  style={{
                    transform: "rotate(var(--rot))",
                    backgroundImage: `conic-gradient(from ${90 + winnerStartDeg}deg, transparent 0.1deg, var(--brand) 0.5deg, var(--brand-2) ${winnerSweep - 0.5}deg, transparent ${winnerSweep - 0.1}deg)`,
                  }}
                />
              </div>
            )}

            {/* Labels.
                Radial at rest AND in the zoom — the same box, the same size, the
                same alignment, on the same ray. Nothing about a label is
                re-laid-out when the camera moves; it grows because the disc
                around it grows, which is the whole reason the zoomed wheel reads
                as the wheel you were just looking at.

                It used to add `rotate(90deg)` in the zoom, swinging every name
                round to lie across its wedge, and swap font size, weight,
                alignment and positioning scheme in the same frame. Eight
                properties changing at once is not a transition, it is a cut, and
                a name that was pointing outward suddenly lay sideways.

                Three things still differ, and only three:
                  · the wedge clip is released, so a full name can overflow the
                    pane it belongs to — at rest that clip is what stops names
                    crossing boundaries, and zoomed there are only four labels on
                    screen so there is nothing to cross into;
                  · index-only wheels relax their max-width, because the band was
                    sized for "17" and now has to hold a restaurant;
                  · index-only wheels crossfade the number out and the name in. */}
            {/* Promoted, like the other rotating layers. Dropping the promotion
                while the camera is in was measured and is WORSE (46.3 vs 49.6
                fps at 24 places) — the re-raster it avoids costs more than the
                texture it saves. */}
            <div className="absolute inset-0 fade-in" style={{ ...promote, transform: "rotate(var(--rot))" }}>
              {(metrics.drawLabels ? segments : []).map((seg, i) => {
                const ray = labelRay(i, count, restRotation);
                const { tier } = metrics;
                // Flipped labels read back toward the hub, so their box hangs off
                // the other side of the ray and is right-aligned.
                const restTransform = `rotate(${ray.flipped ? ray.deg + 180 : ray.deg}deg)`;
                // The band is the label's max width at rest. Zoomed, an
                // index-only wheel needs room for a name where a number stood —
                // capped to the frame in local units so it can never be cut.
                const bandWidth =
                  active && tier.indexOnly
                    ? Math.max(metrics.maxTextWidthPx, (frameW - 32) / zoomScale)
                    : metrics.maxTextWidthPx;
                // In disc units the zoomed type shrinks, which is what makes the
                // band hold more of a name; on screen the camera multiplies it
                // straight back to the size it has always rendered at.
                const labelScale = metrics.typeScale * (active ? typeHold : 1);
                const won = i === winnerIndex;
                const quiet = winnerIndex >= 0 && !won ? 0.45 : 1;
                /** One label span. Identical geometry for the number and the
                 *  name, so a crossfade between them cannot shift anything. */
                const labelStyle = (muted: boolean): CSSProperties => ({
                  // The band IS the max-width: a long name ellipsises before the
                  // wedge clip could ever bisect a glyph. Never rely on the clip
                  // to end a line.
                  [ray.flipped ? "right" : "left"]: metrics.bandStartPx,
                  // Centred on the TEXT, not on the band. The box used to be
                  // the band's full height with the lines set from its top, so
                  // on the two-line tier (≤ 8 places) every one-line name sat
                  // in the upper half: measured 7.9px off its pane's centre
                  // line, on every label, in both languages. The box is now the
                  // lines themselves (capped at the band), and it is the box
                  // that is centred on the ray — one line or two.
                  top: 0,
                  transform: "translateY(-50%)",
                  width: bandWidth,
                  maxWidth: bandWidth,
                  maxHeight: tier.bandHeightPx * labelScale,
                  textAlign: tier.indexOnly && !active ? "center" : ray.flipped ? "right" : "left",
                  fontSize: tier.fontPx * labelScale,
                  lineHeight: `${tier.lineHeightPx * labelScale}px`,
                  // 500, not 700. Chinese strokes are dense enough that bold at
                  // 12px closes the counters and the name turns into a blob —
                  // and these labels sit on translucent glass, the hardest
                  // contrast case in the app, where a blob is unreadable.
                  fontWeight: won ? 600 : 500,
                  // Positive tracking, not the Latin display's negative: on an
                  // arc, adjacent CJK glyphs otherwise touch and the strokes run
                  // together.
                  letterSpacing: "0.02em",
                  color: won ? "var(--on-accent)" : muted ? "var(--body-warm)" : "var(--ink-warm)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  // Size joins the transition. The type is the same on screen
                  // at both ends but not in disc units, so without this the
                  // label would re-lay-out in one frame while everything around
                  // it interpolated — a cut inside a move.
                  transition:
                    "width var(--dur-zoom) var(--ease-zoom), opacity var(--dur-zoom) var(--ease-zoom), font-size var(--dur-zoom) var(--ease-zoom), max-height var(--dur-zoom) var(--ease-zoom), line-height var(--dur-zoom) var(--ease-zoom)",
                  // Wrap first, truncate last: two lines where the wedge affords
                  // them, one where it does not.
                  //
                  // One-line tiers use nowrap rather than a 1-line clamp. CJK
                  // breaks between any two characters, and the clamp let a line
                  // break land on a punctuation mark — a name ending in a lone
                  // 《 on its own. nowrap has no break opportunities to get wrong.
                  ...(tier.lines > 1
                    ? {
                        display: "-webkit-box",
                        WebkitBoxOrient: "vertical" as const,
                        WebkitLineClamp: tier.lines,
                        textWrap: "balance" as const,
                        // At the name's own space when that is enough
                        // (八方雲集／內湖店), otherwise wherever it has to.
                        wordBreak: breaksAtSpaces(
                          seg.label,
                          Math.floor(bandWidth / (tier.fontPx * labelScale * 1.02)),
                        )
                          ? ("keep-all" as const)
                          : ("break-word" as const),
                      }
                    : { whiteSpace: "nowrap" as const }),
                });
                return (
                  <div
                    key={seg.id}
                    ref={(el) => {
                      labelRefs.current[i] = el;
                    }}
                    className={active ? undefined : "absolute inset-0"}
                    style={
                      active
                        ? // Zoomed there is no clip, so the wedge wrapper is pure
                          // overhead — and it is disc-sized, which is 935px once
                          // the camera is in. `display: contents` makes it
                          // generate no box at all, leaving the label positioned
                          // against the disc exactly as before.
                          { display: "contents" }
                        : { clipPath: wedgeClipPolygon(i, count, discPx), pointerEvents: "none" }
                    }
                  >
                    <div
                      className="absolute left-1/2 top-1/2"
                      style={{ transform: restTransform }}
                    >
                      {/* The name. On a labelled wheel this is the only span and
                          it is always visible; on an index-only wheel it fades
                          in as the camera arrives. */}
                      <span
                        className="block absolute"
                        style={{
                          ...labelStyle(tier.muted && !active),
                          opacity: tier.indexOnly && !active ? 0 : quiet,
                        }}
                      >
                        {seg.label}
                      </span>
                      {/* The index, on 25+ wheels only. Same box, so the swap is
                          a dissolve rather than a move. */}
                      {tier.indexOnly && (
                        <span
                          aria-hidden="true"
                          className="block absolute"
                          style={{ ...labelStyle(true), opacity: active ? 0 : quiet }}
                        >
                          {i + 1}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Hub — the count that is actually in play, and only while you can
                use it. Hidden entirely on an empty wheel: a hub reading "0 in
                play" is not information, and it sat exactly where the empty
                state's own copy goes, so the two printed on top of each other.
                The message owns the centre when there is nothing to count.

                At rest the hub answers a real question before you commit: how
                many places are on this wheel today, after exclusions and
                filters. The moment the camera goes in, that number is spent —
                you are reading restaurant names now — and at the zoom's 2.3×
                it was the largest, highest-contrast object on the screen,
                sitting in the middle of the four names it was competing with.
                So it recedes: the disc shrinks to an axle the wedges can
                converge on, and the count and its eyebrow leave with it.

                Scale and opacity only, both composited, both on the zoom's own
                timing — the hub travels with the camera rather than
                disappearing and coming back. */}
            {count > 0 && (
            <div
              className="absolute left-1/2 top-1/2 rounded-full flex flex-col items-center justify-center"
              style={{
                width: metrics.hubPx,
                height: metrics.hubPx,
                // Solid, not glass. The design's hub is a clean white disc with
                // no keyline and no backdrop blur — the glass chip put a bright
                // ring around it that reads as a second circle.
                background: "var(--paper)",
                boxShadow: "0 2px 12px rgb(20 22 28 / .06)",
                // A backdrop-filter inside a subtree that transforms every frame
                // re-samples its backdrop every frame. The budget's rule for a
                // cell that will not go green is that the glass on that surface
                // gets thinner, never that the timing gets shorter — so the hub
                // drops its blur while the wheel is moving and takes it back the
                // moment it stops. Worth ~1 fps and 1.2% of slow frames.

                // No counter-rotation. This used to undo the camera's 90° turn
                // so the count stayed upright while the world tipped — and the
                // camera stopped rotating when the pointer moved to the top, so
                // all this was still doing was tipping the count over by itself.
                transform: `translate(-50%, -50%) scale(${active ? HUB_ZOOM_SCALE : 1})`,
                transition: "transform var(--dur-zoom) var(--ease-zoom)",
              }}
            >
              <div
                className="flex flex-col items-center justify-center"
                style={{
                  // Gone with the result up too: how many were in play is over.
                  opacity: active || winnerIndex >= 0 ? 0 : 1,
                  // Out faster than the camera, so the number is gone before the
                  // names arrive rather than fading through them.
                  transition: `opacity ${active ? "180ms" : "var(--dur-zoom)"} var(--ease-standard)`,
                }}
              >
                <span
                  style={{ fontSize: metrics.hubPx * 0.38, fontWeight: 600, letterSpacing: "-0.04em", lineHeight: 1, color: "var(--ink-strong)" }}
                >
                  {count}
                </span>
                <span className="type-eyebrow mt-1" style={{ color: "var(--ink-warm)" }}>
                  {t("wheel.inPlay")}
                </span>
              </div>
            </div>
            )}
          </div>

          {/* The pointer. It does not turn, and it carries no visible zone behind
              it: §4's "fixed sensing zone" is where the winner is READ, not
              something drawn — the design shows bare ground there, and the
              orange wash that used to sit here appears nowhere in it. */}
          <div
            className="absolute z-20"
            style={{
              // 32x30, apex DOWN, biting into the top rim rather than floating
              // above it — that overlap is what frees the disc to use the full
              // frame width instead of reserving a gutter for the pointer. It
              // does not move between rest and zoom on the x axis at all; only
              // the y slides down to the zoomed reading line.
              left: contactX,
              top: active ? ZOOM_POINTER_Y : contactY + 9 * metrics.scale + lift,
              transform: "translate(-50%, -50%)",
              transition:
                "left var(--dur-zoom) var(--ease-zoom), top var(--dur-zoom) var(--ease-zoom)",
            }}
          >
            <svg
              ref={pointerSvgRef}
              style={{ transformOrigin: "50% 10%" }}
              width={32 * metrics.scale}
              height={30 * metrics.scale}
              viewBox="0 0 32 30"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M16 29L3 3L29 3Z"
                // On the lit pane persimmon on persimmon is no pointer at all.
                fill={winnerIndex >= 0 ? "var(--on-accent)" : "var(--brand)"}
                stroke={winnerIndex >= 0 ? "var(--brand)" : "var(--paper)"}
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
            </svg>
          </div>

          {count === 0 && (
            <div
              className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 text-center px-6"
              style={{ left: centerX }}
            >
              <p className="type-meta" style={{ color: "var(--muted-foreground)" }}>
                {emptyHint ?? (
                  t("wheel.empty").split("\n").map((line, index) => (
                    <span key={line}>{index > 0 && <br />}{line}</span>
                  ))
                )}
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}
