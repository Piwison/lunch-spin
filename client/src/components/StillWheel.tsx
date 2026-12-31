import type { CSSProperties, ReactNode } from "react";
import {
  normalizeDeg,
  paneCenterDeg,
  panes,
  WHEEL_REF_FRAME_PX,
} from "@shared/wheelGeometry";

const POINTER_DEG = 270;

/**
 * The wheel standing still, without names: the same disc, in the same place and
 * at the same size as SpinWheel's, for the two moments that are not a wheel you
 * can spin — before it is ready, and once it has decided.
 *
 * That the three match is the point. They follow one another on the same tab,
 * and when each drew its own disc (a 72px loader, then a 340px wheel, then a
 * 318px arc) every step moved everything on the screen.
 */
export default function StillWheel({
  places,
  won = false,
  children,
  className,
  style,
}: {
  /** How many panes. Clamped to what still reads as a wheel. */
  places: number;
  /** Light the pane under the pointer. */
  won?: boolean;
  /** What stands in the hub's place. */
  children?: ReactNode;
  className?: string;
  style?: CSSProperties;
}) {
  const count = Math.min(Math.max(places, 3), 24);
  const sweep = 360 / count;
  const turn = normalizeDeg(POINTER_DEG - paneCenterDeg(0, count));
  const fill = panes(count)
    .map(
      p =>
        `var(${p.heavy ? "--pane-heavy" : "--pane-light"}) ${p.startDeg}deg ${p.endDeg}deg`
    )
    .join(", ");
  const layers = [
    `repeating-conic-gradient(from 90deg, var(--pane-gap) 0deg 1.1deg, transparent 1.1deg ${sweep}deg)`,
    `conic-gradient(from 90deg, ${fill})`,
  ];
  return (
    <div
      className={className}
      style={{ maxWidth: WHEEL_REF_FRAME_PX, ...style }}
    >
      {/* 92% of the column: SpinWheel's DISC_TO_FRAME. */}
      <div className="relative mx-auto aspect-square w-[92%]">
        <div
          aria-hidden="true"
          className="absolute inset-0 rounded-full"
          style={{ boxShadow: "var(--wheel-shadow)" }}
        />
        <div
          aria-hidden="true"
          className="absolute inset-0 rounded-full"
          style={{
            transform: `rotate(${turn}deg)`,
            backgroundImage: layers.join(", "),
            boxShadow: "inset 0 0 0 1px var(--glass-card-border)",
          }}
        />
        <div
          aria-hidden="true"
          className="absolute inset-0 rounded-full"
          style={{ backgroundImage: "var(--wheel-highlight)" }}
        />
        {won && (
          /* SpinWheel's winning pane, standing where that one stopped. */
          <div
            aria-hidden="true"
            className="absolute inset-0 rounded-full"
            style={{
              transform: `translateY(-6px) rotate(${turn}deg)`,
              backgroundImage: `conic-gradient(from 90deg, transparent 0.1deg, var(--brand) 0.5deg, var(--brand-2) ${sweep - 0.5}deg, transparent ${sweep - 0.1}deg)`,
            }}
          />
        )}
        {children}
        <svg
          aria-hidden="true"
          className="absolute left-1/2 -top-1.5 -translate-x-1/2"
          width={32}
          height={30}
          viewBox="0 0 32 30"
          fill="none"
        >
          <path
            d="M16 29L3 3L29 3Z"
            fill={won ? "var(--on-accent)" : "var(--brand)"}
            stroke={won ? "var(--brand)" : "var(--paper)"}
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
        </svg>
      </div>
    </div>
  );
}

/** The hub while the wheel is getting ready: a persimmon arc going round it. */
export function WaitingHub() {
  return (
    <div
      aria-hidden="true"
      className="absolute left-1/2 top-1/2 size-[28%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-paper"
      style={{ boxShadow: "0 2px 12px rgb(84 58 38 / 0.07)" }}
    >
      <svg
        viewBox="0 0 48 48"
        className="absolute inset-[27%] animate-orb-spin"
        fill="none"
        strokeWidth={4.5}
      >
        <circle cx={24} cy={24} r={20} stroke="var(--muted)" />
        <path
          d="M24 4a20 20 0 0 1 20 20"
          stroke="var(--brand-solid)"
          strokeLinecap="round"
        />
      </svg>
    </div>
  );
}
