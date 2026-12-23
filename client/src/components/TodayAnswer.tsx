import { Footprints, MapPin, Navigation, Send, Star } from "lucide-react";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { taipeiClock } from "@shared/lunch";
import type { TodayDecision, TodaysAnswer } from "@shared/todaysAnswer";
import { normalizeDeg, paneCenterDeg, panes } from "@shared/wheelGeometry";
import DisplayName from "@/components/DisplayName";
import { Button } from "@/components/ui/button";
import { useLang } from "@/i18n";
import { arrivingName, type NameFlight } from "@/lib/nameFlight";
import { cn } from "@/lib/utils";
import { walkLabel } from "@/lib/timeLabels";

export interface TodayEntry extends TodayDecision {
  restaurantId: number;
  name: string;
  spunByName: string | null;
  walkSeconds: number | null;
  openStatus: string;
  closesAt: string | null;
  mapUrl: string | null;
}

interface TodayAnswerProps {
  answer: TodaysAnswer<TodayEntry>;
  currentUserId: number;
  /** One person's wheel: "you decided" would be telling them what they know. */
  isShared: boolean;
  /** Walk times only mean something when the wheel has an origin. */
  showWalk: boolean;
  /** The team's average stars per place; absent = never rated. */
  ratings: ReadonlyMap<number, number>;
  /** How many places are on the wheel, for the disc it stopped on. */
  placesInPlay: number;
  onDirections: (entry: TodayEntry) => void;
  onShare: (entry: TodayEntry) => void;
  sharing: boolean;
  /** The group has been told: the button says so, and still sends again. */
  sent: boolean;
  /** Back to the wheel, to spin again. Changes nothing by itself. */
  onAnother: () => void;
  /** Yesterday's "how was it?", quiet, under everything else. */
  children?: ReactNode;
}

/** The disc's width, and how much of it shows above the answer. */
const DISC_PX = 318;
const DISC_SHOWN_PX = 132;
const POINTER_DEG = 270;

/**
 * The wheel where it stopped: the winning pane under the pointer, the rest
 * dissolving into the page. A picture of the result, not a wheel — it does not
 * turn and names nobody, because the answer is written right under it.
 */
function StoppedDisc({ places }: { places: number }) {
  // The winner has left the wheel by now (deciding on it is what excludes it).
  const count = Math.min(Math.max(places + 1, 3), 24);
  const disc = panes(count);
  const turn = normalizeDeg(POINTER_DEG - paneCenterDeg(0, count));
  const fill = disc
    .map(
      p =>
        `var(${p.heavy ? "--pane-heavy" : "--pane-light"}) ${p.startDeg}deg ${p.endDeg}deg`
    )
    .join(", ");
  const sweep = 360 / count;
  return (
    <div
      aria-hidden="true"
      className="relative -mx-4 overflow-hidden flex-shrink-0"
      style={{
        height: DISC_SHOWN_PX,
        maskImage: "linear-gradient(to bottom, #000 45%, transparent)",
      }}
    >
      <div
        className="absolute rounded-full"
        style={{
          width: DISC_PX,
          height: DISC_PX,
          top: 12,
          left: "50%",
          marginLeft: -DISC_PX / 2,
          transform: `rotate(${turn}deg)`,
          backgroundImage: [
            `conic-gradient(from 90deg, var(--pane-win-edge) 0deg 0.4deg, var(--pane-win) 0.8deg ${sweep - 0.8}deg, var(--pane-win-edge) ${sweep - 0.4}deg ${sweep}deg, transparent ${sweep}deg)`,
            `repeating-conic-gradient(from 90deg, var(--pane-gap) 0deg 1.2deg, transparent 1.2deg ${sweep}deg)`,
            `conic-gradient(from 90deg, ${fill})`,
          ].join(", "),
          boxShadow:
            "0 1px 10px rgb(20 22 28 / 0.08), inset 0 0 0 1px var(--glass-card-border)",
        }}
      />
      <svg
        className="absolute left-1/2 top-0 -translate-x-1/2"
        width={32}
        height={30}
        viewBox="0 0 32 30"
        fill="none"
      >
        <path
          d="M16 29L3 3L29 3Z"
          fill="var(--brand)"
          stroke="var(--paper)"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
      </svg>
    </div>
  );
}

/** The tick on a sent answer, drawn in when it has only just been sent. */
function SentCheck({ drawn }: { drawn: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className={drawn ? "check-draw" : undefined}
      width={17}
      height={17}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.4}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path pathLength={1} d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

/**
 * What the Wheel tab becomes once lunch is decided.
 *
 * It used to go on asking everyone to spin: the decision lived under the bell,
 * so a teammate opening the app at 12:10 saw an undecided wheel. The tab now
 * says one thing at a time — a wheel until there is an answer, then the answer —
 * and offers the two things anyone does next: go there, and tell the others.
 * Changing it is still one tap away, just no longer the loudest thing here.
 */
export default function TodayAnswer({
  answer,
  currentUserId,
  isShared,
  showWalk,
  ratings,
  placesInPlay,
  onDirections,
  onShare,
  sharing,
  sent,
  onAnother,
  children,
}: TodayAnswerProps) {
  const { t } = useLang();
  const { main, others } = answer;

  // Straight from the result: the name carries on from where it stood there and
  // the page forms around it, instead of the page rising as one. A transform on
  // the page would also drag the name off its course.
  const [from, setFrom] = useState<NameFlight | null>(null);
  useLayoutEffect(() => {
    setFrom(arrivingName(main.restaurantId));
    // Only on arrival. A different decision taking over later is not a flight.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const late = from ? "land-late" : undefined;
  /** Already sent when the page opened: the tick is there, not drawn again. */
  const [sentBefore] = useState(sent);

  const who = (e: TodayEntry) =>
    e.spunBy === currentUserId
      ? t("wheel.members.you")
      : e.spunByName?.trim() || t("app.teammate");
  const decided = (e: TodayEntry) => {
    const time = taipeiClock(new Date(e.spunAt));
    return isShared
      ? t("wheel.today.decidedBy", { name: who(e), time })
      : t("wheel.today.decidedAt", { time });
  };
  const hours = (e: TodayEntry) =>
    e.openStatus === "closed"
      ? t("wheel.today.closed")
      : e.closesAt
        ? t("wheel.today.openTill", { time: e.closesAt })
        : null;
  const walk = (e: TodayEntry) =>
    showWalk && e.walkSeconds != null ? walkLabel(t, e.walkSeconds / 60) : null;

  const rating = ratings.get(main.restaurantId);
  const mainWalk = walk(main);
  const mainHours = hours(main);

  return (
    <div
      className={cn(
        "w-full max-w-md mx-auto px-4 pt-3 pb-8 flex flex-col",
        !from && "tab-enter"
      )}
    >
      <div className={from ? "fade-in" : undefined}>
        <StoppedDisc places={placesInPlay} />
      </div>

      <section
        aria-label={t("wheel.result.today")}
        className="flex flex-col -mt-3"
      >
        <p
          className={cn("type-eyebrow mb-2.5", late)}
          style={{ color: "var(--ink-warm)" }}
        >
          {t("wheel.result.today")}
        </p>
        <DisplayName name={main.name} maxPx={50} from={from} />
        <div className={cn("flex flex-col", late)}>
          <ul
            className="mt-3 flex flex-wrap items-center gap-x-3.5 gap-y-1 type-meta"
            style={{ color: "var(--body)" }}
          >
            {mainWalk && (
              <li className="flex items-center gap-1.5">
                <Footprints size={14} className="flex-shrink-0" /> {mainWalk}
              </li>
            )}
            {mainHours && <li>{mainHours}</li>}
            {rating != null && (
              <li
                className="flex items-center gap-1"
                aria-label={t("wheel.today.rating", { n: rating.toFixed(1) })}
              >
                <Star
                  size={14}
                  className="flex-shrink-0"
                  style={{ fill: "var(--star)", color: "var(--star-edge)" }}
                />
                {rating.toFixed(1)}
              </li>
            )}
          </ul>
          <p className="type-meta mt-1" style={{ color: "var(--body-warm)" }}>
            {decided(main)}
          </p>

          <div className="mt-5 flex gap-2.5">
            <Button
              className="flex-[1.2] min-w-0 px-3"
              onClick={() => onDirections(main)}
            >
              <Navigation size={17} /> {t("wheel.result.directions")}
            </Button>
            <Button
              variant={sent ? "positive" : "secondary"}
              className="flex-1 min-w-0 px-3"
              onClick={() => onShare(main)}
              disabled={sharing}
              aria-label={sent ? t("wheel.share.sendAgain") : undefined}
            >
              {sent ? (
                <>
                  <SentCheck drawn={!!from || !sentBefore} />{" "}
                  {t("wheel.share.sent")}
                </>
              ) : (
                <>
                  <Send size={16} /> {t("wheel.share.toGroup")}
                </>
              )}
            </Button>
          </div>
          <Button
            variant="ghost"
            size="md"
            className="mt-1.5 self-center"
            onClick={onAnother}
          >
            {t(
              main.spunBy === currentUserId
                ? "wheel.today.another"
                : "wheel.today.spinMine"
            )}
          </Button>
        </div>
      </section>

      {others.length > 0 && (
        <section
          className={cn("mt-4 flex flex-col", late)}
          aria-label={t("wheel.today.others")}
        >
          <p className="type-eyebrow mb-1" style={{ color: "var(--ink-warm)" }}>
            {t("wheel.today.others")}
          </p>
          <ul className="flex flex-col">
            {others.map(e => (
              <li
                key={e.spinId}
                className="flex items-center gap-2 py-2 border-b last:border-b-0"
                style={{ borderColor: "var(--border)" }}
              >
                <div className="flex-1 min-w-0">
                  <p
                    className="truncate font-semibold"
                    style={{
                      color: "var(--ink-warm)",
                      fontSize: 16,
                      lineHeight: 1.3,
                    }}
                  >
                    {e.name}
                  </p>
                  <p className="type-meta" style={{ color: "var(--body)" }}>
                    {[decided(e), walk(e), hours(e)]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  size="icon"
                  onClick={() => onDirections(e)}
                  aria-label={t("wheel.today.directionsTo", { name: e.name })}
                  title={t("wheel.result.directions")}
                >
                  <MapPin />
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className={late}>{children}</div>
    </div>
  );
}
