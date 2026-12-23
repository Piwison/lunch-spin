import { Footprints, MapPin, Send, Star } from "lucide-react";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { taipeiClock } from "@shared/lunch";
import type { TodayDecision, TodaysAnswer } from "@shared/todaysAnswer";
import DisplayName from "@/components/DisplayName";
import StillWheel from "@/components/StillWheel";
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
    /* One axis: the pointer, the pane it stopped on, the name, what to do about
       it. On a phone the column fills the screen — the disc takes what room
       there is, and the actions stand where Spin stood, under the thumb. */
    <div
      className={cn(
        "w-full max-w-md mx-auto px-4 pt-4 md:pb-8 grow md:grow-0 flex flex-col",
        !from && "tab-enter"
      )}
    >
      {/* The wheel where it stopped, going into the page below the hub. A picture
          of the result: it does not turn and names nobody, because the answer is
          written right under it. The negative margins are the pointer's tip and
          the shadow, which the mask would otherwise cut. */}
      <div
        aria-hidden="true"
        className={cn(
          "-mx-4 -mt-4 px-4 pt-4 overflow-hidden basis-32 grow-[999] max-h-[min(62vw,16rem)] md:grow-0 md:basis-52",
          from && "fade-in"
        )}
        style={{
          maskImage: "linear-gradient(to bottom, #000 42%, transparent 97%)",
        }}
      >
        {/* The winner has left the wheel by now: deciding on it excludes it. */}
        <StillWheel places={placesInPlay + 1} won className="mx-auto" />
      </div>

      <section
        aria-label={t("wheel.result.today")}
        className="grow flex flex-col text-center"
      >
        <p
          className={cn("type-eyebrow mt-3 mb-2", late)}
          style={{ color: "var(--ink-warm)" }}
        >
          {t("wheel.result.today")}
        </p>
        <DisplayName name={main.name} maxPx={52} from={from} />
        <div className={cn("grow flex flex-col", late)}>
          {(mainWalk || mainHours || rating != null) && (
            <ul
              className="mt-2.5 flex flex-wrap items-center justify-center gap-x-3.5 gap-y-1 type-meta"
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
          )}
          <p className="type-meta mt-1.5" style={{ color: "var(--body-warm)" }}>
            {decided(main)}
          </p>

          {/* A pair, so they are set as one: same width, same type. The filled
              one is the louder by its fill alone. */}
          <div className="mt-auto pt-5 md:mt-0 md:pt-7 flex gap-2.5">
            <Button
              className="flex-1 min-w-0 px-3 text-(length:--control-label-md) tracking-normal font-semibold"
              onClick={() => onDirections(main)}
            >
              <MapPin size={17} /> {t("wheel.result.directions")}
            </Button>
            <Button
              variant={sent ? "positive" : "secondary"}
              className="flex-1 min-w-0 px-3 font-semibold"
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
            className="mt-1 self-center"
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
