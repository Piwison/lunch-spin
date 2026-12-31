import { Check, Clock3, MapPin, RotateCw } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import DisplayName from "@/components/DisplayName";
import { useLang } from "@/i18n";
import { Button } from "@/components/ui/button";

interface WinnerSurfaceProps {
  /** The winning restaurant's name. */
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
 * The result: a card under the wheel that has just stopped.
 *
 * No modal and no scrim. The disc stands clear above this with the winning pane
 * lit, so pointer, pane and name read down one line, and the card names what the
 * wheel shows. It is paper: it was glass over a blurred disc, which left the
 * name on a pale smudge and the pane that won impossible to make out.
 *
 * Shared by the app, the guest wheel and the landing demo.
 */
/** How far the panel has to travel before letting go dismisses it. */
const DISMISS_AFTER_PX = 90;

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
      <div
        className="bg-paper rounded-sheet px-6 flex flex-col items-center gap-5 w-full max-w-lg mx-auto text-center animate-unroll"
        style={{
          paddingTop: 12,
          // A card, round on all four corners, not a drawer squared off against
          // the floor: in iOS 26 the floor is not the bottom of the screen —
          // page still shows behind the floating toolbar, and nothing fixed
          // reaches it — so the squared edge stood in mid-air.
          paddingBottom: "max(1.25rem, env(safe-area-inset-bottom))",
          boxShadow: "var(--glass-card-shadow)",
        }}
      >
        {/* Grabber. Says "this can be pushed down" without a label, and gives
            the gesture a visible home even though it works anywhere. */}
        <div
          aria-hidden="true"
          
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
          <p className="type-eyebrow mb-2" style={{ color: "var(--ink-warm)" }}>
            {eyebrow ?? t("wheel.result.today")}
          </p>
          <DisplayName name={name} maxPx={60} leavesAs={restaurantId} />
          {meta && (
            <div className="type-meta mt-3 flex justify-center" style={{ color: "var(--body)" }}>
              {meta}
            </div>
          )}
        </div>

        {isClosingSoon && (
          <div
            className="flex items-center justify-center gap-2"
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
              <Button variant="outline" className="flex-1" onClick={onRespin} disabled={respinDisabled}>
                <RotateCw size={16} /> {t("wheel.result.respin")}
              </Button>
            )}
            <Button variant="outline" className="flex-1" autoFocus={readOnly} onClick={onDirections}>
              <MapPin size={16} /> {t("wheel.result.directions")}
            </Button>
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
