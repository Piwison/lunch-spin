import { Check, Clock3, MapPin, RotateCw } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import DisplayName from "@/components/DisplayName";
import { useLang } from "@/i18n";
import { Button } from "@/components/ui/button";

interface WinnerSurfaceProps {
  /** The winning restaurant's name. Set full bleed, with no card around it. */
  name: string;
  /** Which place, when closing this hands its name on to today's answer. */
  restaurantId?: number;
  /** "Closing in ~N min — hurry!" when the winner is open but not for long. */
  closingSoonMinutes?: number | null;
  isClosingSoon?: boolean;
  /** Walk time and similar. Sits under the name, quiet. */
  meta?: ReactNode;
  /** Page-specific extras: the rating capture and exclusion tip on the app, the
   *  sign-up prompt on the guest wheel. */
  children?: ReactNode;
  onAccept: () => void;
  acceptLabel?: string;
  /** Default is a tick; the app's team wheel sends the answer out instead. */
  acceptIcon?: ReactNode;
  /** The accept is still in flight (a share sheet is open). */
  acceptPending?: boolean;
  /** A replay of someone else's spin: the result is theirs, so there is
   *  nothing to accept or respin — directions only. */
  readOnly?: boolean;
  /** Replaces "Today's lunch" above the name (a replay names whose pick it is). */
  eyebrow?: string;
  onRespin: () => void;
  respinDisabled?: boolean;
  onDirections: () => void;
  /** The quiet way out. Distinct from Respin: the spin already stands as
   *  today's lunch (shared/lunch.ts), so dismissing just closes the result.
   *  Bound to a downward drag, a tap on the ground, and Esc. */
  onDismiss: () => void;
}

/**
 * The result.
 *
 * No card frame and no modal: the camera is still holding its zoom on the wheel
 * behind this, the disc has dropped back and blurred, and the winning pane
 * unrolls in place into display type. A card here would put a border around the
 * one moment the whole app exists for.
 *
 * Shared by WheelApp and GuestWheel. They previously carried two near-identical
 * copies of this overlay, which is why the guest wheel kept drifting a release
 * behind — the vote-once and read-only rules differ between them, but none of
 * the presentation does.
 */
/** How far the panel has to travel before letting go dismisses it. */
const DISMISS_AFTER_PX = 90;

/**
 * Secondary actions ON the sheet.
 *
 * Deliberately not `glass-chip`. Stacking glass on glass gives you two flat
 * panels — the chip's blur has only the sheet's own uniform fill behind it, so
 * it cannot refract anything and reads as a lighter rectangle. On a glass
 * surface the sheet IS the material; the controls on it are drawn with a
 * highlight and a hairline instead.
 */
const GHOST_ON_GLASS: CSSProperties = {
  minHeight: 56,
  borderRadius: "var(--radius-control)",
  color: "var(--ink-warm)",
  fontSize: 15,
  background: "rgb(255 255 255 / 0.34)",
  boxShadow: "inset 0 0 0 1px var(--glass-sheet-border), inset 0 1px 0 var(--glass-inner-top)",
  transitionDuration: "var(--dur-tap)",
};

export default function WinnerSurface({
  name,
  restaurantId,
  closingSoonMinutes,
  isClosingSoon = false,
  meta,
  children,
  onAccept,
  acceptLabel,
  acceptIcon,
  acceptPending = false,
  readOnly = false,
  eyebrow,
  onRespin,
  respinDisabled = false,
  onDirections,
  onDismiss,
}: WinnerSurfaceProps) {
  const { t } = useLang();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onDismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onDismiss]);

  /**
   * Drag down to dismiss.
   *
   * This replaced a 44px [x] pinned to `top: 16px` of a full-screen overlay.
   * That put it under the status bar and the Dynamic Island on every recent
   * iPhone — it was genuinely unreachable, not just awkward — and even with the
   * safe-area inset applied, the top-right corner is the furthest point from a
   * thumb on a big phone. The panel already rises from the bottom, so the
   * gesture that matches it is pushing it back down: it works from anywhere on
   * the panel, no aiming required.
   *
   * Pointer events, not touch: the same code covers trackpad drags, and setting
   * pointer capture means a drag that leaves the element still finishes here.
   */
  const [dragY, setDragY] = useState(0);
  const dragFrom = useRef<number | null>(null);

  const onPointerDown = (e: ReactPointerEvent) => {
    // Let the actions handle their own taps; a drag starts on the panel itself.
    if ((e.target as HTMLElement).closest("button, a")) return;
    dragFrom.current = e.clientY;
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    if (dragFrom.current === null) return;
    // Downward only. Rubber-band upward pulls to nothing rather than lifting the
    // panel off the bottom of the screen.
    setDragY(Math.max(0, e.clientY - dragFrom.current));
  };
  const endDrag = () => {
    if (dragFrom.current === null) return;
    dragFrom.current = null;
    // A short flick is a mis-grab, not a dismiss.
    if (dragY > DISMISS_AFTER_PX) onDismiss();
    setDragY(0);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col justify-end"
      role="dialog"
      aria-modal="true"
      aria-label={t("wheel.result.aria", { name })}
      onClick={onDismiss}
      style={{
        // No scrim. There used to be a gradient here fading the ground up from
        // the bottom, because the result was type sitting on bare page with
        // nothing behind it — you could read the Spin button straight through
        // the copy. The result is a real glass sheet now, so it occludes what
        // it covers and the wheel above it is left alone.
        background: "transparent",
      }}
    >
      {/* Two nested boxes on purpose. `animate-unroll` animates `transform`, and
          a CSS animation beats an inline style on the same property — putting
          the drag offset on the animated element made the panel dismiss
          correctly while never visibly following the finger, which is the worst
          of both. The outer box owns the drag, the inner one owns the entrance. */}
      <div
        className="w-full px-2 pb-2 touch-none"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        style={{
          transform: dragY ? `translateY(${dragY}px)` : undefined,
          // No transition while the finger is down — the panel tracks the drag
          // 1:1 — and a spring back to zero when it lifts.
          transition: dragFrom.current === null ? "transform var(--dur-sheet-out) var(--ease-settle)" : "none",
        }}
      >
      {/* The sheet.
          This is the first glass in the app with real content behind it — the
          receded wheel — which is the only reason it reads as glass at all. A
          glass panel over the flat ground can only be a paler rectangle: blur
          a uniform colour and you get the same uniform colour back. */}
      <div
        className="glass-sheet px-6 flex flex-col items-start gap-5 w-full max-w-lg mx-auto animate-unroll"
        style={{
          paddingTop: 12,
          // A card, round on all four corners, not a drawer squared off against
          // the floor: in iOS 26 the floor is not the bottom of the screen —
          // page still shows behind the floating toolbar, and nothing fixed
          // reaches it — so the squared edge stood in mid-air.
          paddingBottom: "max(1.25rem, env(safe-area-inset-bottom))",
        }}
      >
        {/* Grabber. Says "this can be pushed down" without a label, and gives
            the gesture a visible home even though it works anywhere. */}
        <div
          aria-hidden="true"
          className="self-center"
          style={{
            width: 40,
            height: 4,
            borderRadius: 2,
            marginBottom: 4,
            background: "var(--border)",
            opacity: 0.9,
          }}
        />
        <div className="w-full">
          <p className="type-eyebrow mb-3" style={{ color: "var(--ink-warm)" }}>
            {eyebrow ?? t("wheel.result.today")}
          </p>
          <DisplayName name={name} leavesAs={restaurantId} />
          {meta && (
            <div className="type-meta mt-4" style={{ color: "var(--body)" }}>
              {meta}
            </div>
          )}
        </div>

        {isClosingSoon && (
          <div
            className="glass-chip flex items-center gap-2 px-4 py-3 w-full"
            style={{ color: "var(--destructive)" }}
          >
            <Clock3 size={15} className="flex-shrink-0" />
            <span className="type-meta font-semibold">
              {closingSoonMinutes != null
                ? t("wheel.result.closingIn", { n: closingSoonMinutes })
                : t("wheel.result.closing")}
            </span>
          </div>
        )}

        {children}

        <div className="flex flex-col gap-2.5 w-full">
          {/* The one action the whole app exists for, set a rung above every
              other primary: 17px semibold on the body rung, no tracking. */}
          {!readOnly && (
            <Button
              autoFocus
              onClick={onAccept}
              disabled={acceptPending}
              className="w-full text-[1.0625rem] font-semibold tracking-normal"
            >
              {acceptIcon ?? <Check size={18} />} {acceptLabel ?? t("wheel.result.accept")}
            </Button>
          )}
          <div className="flex gap-2.5">
            {!readOnly && (
              <button
                onClick={onRespin}
                disabled={respinDisabled}
                className="flex-1 flex items-center justify-center gap-2 font-semibold transition-transform active:scale-[var(--press-scale)] disabled:opacity-40"
                style={GHOST_ON_GLASS}
              >
                <RotateCw size={16} /> {t("wheel.result.respin")}
              </button>
            )}
            <button
              autoFocus={readOnly}
              onClick={onDirections}
              className="flex-1 flex items-center justify-center gap-2 font-semibold transition-transform active:scale-[var(--press-scale)]"
              style={GHOST_ON_GLASS}
            >
              <MapPin size={16} /> {t("wheel.result.directions")}
            </button>
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
