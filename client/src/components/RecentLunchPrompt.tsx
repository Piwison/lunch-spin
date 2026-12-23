import { useState } from "react";
import { promptableLunch, taipeiDayIndex, type SpinFacts } from "@shared/lunch";
import { StarRating } from "@/components/StarRating";
import { Button } from "@/components/ui/button";
import { useLang } from "@/i18n";

/** The Taipei day this browser last answered on. One question a day: answering
 *  about yesterday used to bring up the day before, and then the day before that. */
const ASKED_KEY = "lw:lunchPromptDay";

function readAskedDay(): number | null {
  try {
    const raw = localStorage.getItem(ASKED_KEY);
    return raw ? Number(raw) : null;
  } catch {
    return null;
  }
}

export interface PromptSpin extends SpinFacts {
  restaurantName: string;
}

interface RecentLunchPromptProps {
  spins: PromptSpin[];
  /** Places the viewer has already starred — never asked about again. */
  ratedRestaurantIds: ReadonlySet<number>;
  currentUserId: number;
  /** A team wheel: "didn't go" can mean just you, or everyone. */
  isShared: boolean;
  onRate: (restaurantId: number, stars: number) => Promise<unknown>;
  /** The spinner's "nobody went": marks the spin skipped for everyone. */
  onSkipped: (spinId: number) => Promise<unknown>;
  busy: boolean;
}

/**
 * "How was yesterday's X? ★★★★★" — asked after the meal rather than on the
 * result card, before anyone had eaten (plan A5), and only once today is
 * settled: it sits at the foot of today's answer, never between someone and the
 * wheel.
 *
 * "Didn't go" can mean two different things, and only the person who spun can
 * mean the second. "Just me" stops asking this viewer. "Nobody went" marks the
 * spin skipped for the whole team: it stops excluding the place and drops out of
 * History's counts (shared/lunch.ts). They are asked one after the other because
 * side by side nobody could tell which was which.
 */
export default function RecentLunchPrompt({
  spins,
  ratedRestaurantIds,
  currentUserId,
  isShared,
  onRate,
  onSkipped,
  busy,
}: RecentLunchPromptProps) {
  const { t } = useLang();
  const now = new Date();
  const today = taipeiDayIndex(now);
  const [askedDay, setAskedDay] = useState(readAskedDay);
  const [thanked, setThanked] = useState(false);
  const [askingWho, setAskingWho] = useState(false);

  const done = () => {
    setAskedDay(today);
    try {
      localStorage.setItem(ASKED_KEY, String(today));
    } catch {
      /* private mode — the question just comes back on reload */
    }
  };

  if (thanked)
    return (
      <p role="status" className="mt-5 pt-4 border-t type-meta" style={{ borderColor: "var(--border)", color: "var(--body)" }}>
        {t("wheel.prompt.thanks")}
      </p>
    );
  if (askedDay === today) return null;
  const lunch = promptableLunch(spins, now, ratedRestaurantIds);
  if (!lunch) return null;

  const daysAgo = today - taipeiDayIndex(new Date(lunch.spunAt));
  const mine = lunch.spunBy === currentUserId;
  /** Failures are toasted by the caller's mutation; the question then stays. */
  const settle = (action: Promise<unknown>, thanks: boolean) =>
    action.then(
      () => {
        if (thanks) setThanked(true);
        done();
      },
      () => {},
    );

  return (
    <section className="mt-5 pt-3.5 border-t flex flex-col" style={{ borderColor: "var(--border)" }}>
      <p className="type-meta font-medium" style={{ color: "var(--ink-warm)" }}>
        {daysAgo === 1
          ? t("wheel.prompt.yesterday", { name: lunch.restaurantName })
          : t("wheel.prompt.daysAgo", { name: lunch.restaurantName, n: daysAgo })}
      </p>
      <div className="flex items-center justify-between gap-2">
        {askingWho ? (
          <div className="flex flex-wrap gap-2 pt-2">
            <Button variant="secondary" size="md" disabled={busy} onClick={done}>
              {t("wheel.prompt.notMe")}
            </Button>
            <Button variant="secondary" size="md" disabled={busy} onClick={() => void settle(onSkipped(lunch.id), false)}>
              {t("wheel.prompt.nobody")}
            </Button>
          </div>
        ) : (
          <>
            {/* Pulled out by the first star's own padding, so the glyph and not
                its tap box lines up with the text above. */}
            <div className="-ml-2.5">
              <StarRating
                value={null}
                roomy
                disabled={busy}
                onChange={(stars) => void settle(onRate(lunch.restaurantId, stars), true)}
              />
            </div>
            <Button
              variant="ghost"
              size="md"
              className="px-3"
              disabled={busy}
              onClick={() => {
                if (!mine) done();
                else if (isShared) setAskingWho(true);
                else void settle(onSkipped(lunch.id), false);
              }}
            >
              {t("wheel.prompt.notGone")}
            </Button>
          </>
        )}
      </div>
    </section>
  );
}
