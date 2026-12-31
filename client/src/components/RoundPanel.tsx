import { ChartPie, RotateCcw } from "lucide-react";
import { Fragment, useState, type RefObject } from "react";
import { roundOdds, type PlaceWeight } from "@shared/odds";
import { roundOrder, voteCounts, type SessionState } from "@shared/session";
import type { SkippedPlace } from "@shared/spinBlock";
import { useLang } from "@/i18n";
import { tagLabel } from "@/lib/tagLabel";
import { timeLeftLabel } from "@/lib/timeLabels";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";

interface RoundRestaurant {
  id: number;
  name: string;
  tags: { id: number }[];
  excludedUntil: Date | string | null;
}

interface RoundTag {
  id: number;
  name: string;
  category?: string | null;
}

interface RoundPerson {
  userId: number;
  name: string | null;
  email: string | null;
}

interface RoundPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The button that opens it, for focus to go back to. */
  entry: RefObject<HTMLButtonElement | null>;
  wheelId: number;
  /** Every place on the wheel; `rows` and `skipped` say what became of each. */
  restaurants: RoundRestaurant[];
  /** Places the viewer can have a say about, vetoed ones included. */
  rows: number[];
  skipped: SkippedPlace[];
  /** How many the viewer's own filter hides. */
  filtered: number;
  tags: RoundTag[];
  session: SessionState;
  currentUserId: number;
  people: RoundPerson[];
  /** A team wheel whose owner has voting on. */
  voting: boolean;
  /** `on` is what the tap asks for, not a toggle: the panel may be ahead of the
   *  server. */
  onVote: (restaurantId: number, on: boolean) => void;
  onVeto: (restaurantId: number, on: boolean) => void;
  /** Clears today's votes and vetoes — never anyone's "I don't eat". */
  onClear: () => void;
  /** The viewer's own standing "I don't eat" tags (user_dietary). */
  myDietary: number[];
  onToggleDietary: (tagId: number) => void;
  /** Where "tag places with a cuisine" goes — the Places tab. */
  onAddCuisines: () => void;
  onPutBack: (restaurantId: number) => void;
  puttingBack: boolean;
  spinLabel: string;
  spinDisabled: boolean;
  onSpin: () => void;
}

const percent = (share: number) => {
  const p = share * 100;
  return `${p > 0 && p < 10 ? p.toFixed(1) : Math.round(p)}%`;
};

const sectionStyle = { color: "var(--ink-warm)" };
const metaStyle = { color: "var(--body)" };

/**
 * "This round": what the next spin will do and what you can do about it, in one
 * sheet. Each place says how likely it is and why, and moves as people vote; the
 * places sitting out say why, and the ones only waiting out "eaten recently" can
 * be put back. It took over from two lists beside the wheel, a votes panel that
 * never said what a vote was worth and a skipped list that named one reason of
 * four. The percentages stay in here: the wheel's panes are equal on purpose.
 */
export default function RoundPanel(props: RoundPanelProps) {
  const { t } = useLang();
  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange}>
      <SheetContent
        side="bottom"
        aria-describedby={undefined}
        /* Paper, not glass: this one is read line by line, and what is behind
           it is the wheel and a persimmon button. */
        className="gap-0 max-h-[88dvh] bg-paper after:hidden md:max-w-xl md:mx-auto"
        // Opened by a controlled button, which Radix does not know to go back to.
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          props.entry.current?.focus({ preventScroll: true });
        }}
      >
        <SheetHeader className="shrink-0 pt-2 pl-5 pr-4">
          <SheetTitle className="text-xl font-bold whitespace-nowrap" style={sectionStyle}>
            {t("wheel.round.title")}
          </SheetTitle>
          {props.voting && (props.session.votes.length > 0 || props.session.vetoes.length > 0) && (
            <Button variant="ghost" size="md" className="ml-auto" onClick={props.onClear}>
              <RotateCcw size={14} /> {t("wheel.round.clear")}
            </Button>
          )}
        </SheetHeader>
        <RoundBody {...props} />
      </SheetContent>
    </Sheet>
  );
}

/** Mounted with the sheet, so the order it holds starts over each time it opens. */
function RoundBody({
  wheelId,
  restaurants,
  rows,
  skipped,
  filtered,
  tags,
  session,
  currentUserId,
  people,
  voting,
  onVote,
  onVeto,
  myDietary,
  onToggleDietary,
  onAddCuisines,
  onPutBack,
  puttingBack,
  spinLabel,
  spinDisabled,
  onSpin,
}: RoundPanelProps) {
  const { t } = useLang();
  // Already here when the sheet opens: the Wheel tab reads it ahead and again
  // after anything that changes it. Opening checks once more behind the numbers.
  const weights = trpc.spins.weights.useQuery({ wheelId }, { staleTime: 0, refetchOnMount: "always" });
  const [held, setHeld] = useState<number[]>([]);

  const byId = new Map(restaurants.map((r) => [r.id, r]));
  const who = new Map(people.map((p) => [p.userId, p]));
  const fullName = (userId: number) => {
    if (userId === currentUserId) return t("wheel.members.you");
    const p = who.get(userId);
    return p?.name?.trim() || p?.email?.split("@")[0] || t("app.teammate");
  };
  const names = (ids: number[]) => ids.map(fullName).join(t("wheel.round.listSep"));

  const counts = voteCounts(session);
  const votersOf = new Map(session.votes.map((m) => [m.restaurantId, m.userIds]));
  const vetoersOf = new Map(session.vetoes.map((m) => [m.restaurantId, m.userIds]));
  const vetoed = (id: number) => (vetoersOf.get(id)?.length ?? 0) > 0;

  // Decided when the sheet opens and then left alone, so a vote never moves the
  // row out from under the finger that cast it.
  const order = roundOrder(rows.map((id) => byId.get(id)!), counts, held);
  if (order.length !== held.length || order.some((id, i) => id !== held[i])) setHeld(order);

  const weightOf = new Map((weights.data ?? []).map((w) => [w.restaurantId, w]));
  const odds = weights.data
    ? roundOdds(rows.filter((id) => !vetoed(id)), weights.data, counts)
    : null;

  /** What moves this place up or down, today's votes first. */
  const why = (id: number, w: PlaceWeight | undefined) => {
    const voters = votersOf.get(id) ?? [];
    const parts = [voters.length > 0 && t("wheel.round.wantedBy", { names: names(voters) })];
    if (w?.days === null) parts.push(t("wheel.round.never"));
    else if (w?.days != null) parts.push(t(w.days === 1 ? "wheel.round.days.one" : "wheel.round.days.other", { n: w.days }));
    if (w?.cuisineLately) parts.push(t("wheel.round.cuisineLately"));
    if (w?.average != null) parts.push(`★ ${w.average.toFixed(1)}`);
    // Breaks between facts, never inside one.
    return parts.filter((p) => !!p).map((p, i) => (
      <Fragment key={i}>
        {i > 0 && " · "}
        <span className="inline-block">{p}</span>
      </Fragment>
    ));
  };

  const avoidersOf = (tagId: number) => session.dietary.filter((m) => m.tagIds.includes(tagId)).map((m) => m.userId);
  const whySkipped = (r: RoundRestaurant, reason: SkippedPlace["why"]) => {
    if (reason === "closed") return t("wheel.round.closed");
    if (reason === "closingSoon") return t("wheel.round.closingSoon");
    if (reason === "diet") {
      const tag = tags.find((x) => r.tags.some((y) => y.id === x.id) && avoidersOf(x.id).length > 0);
      return tag
        ? t("wheel.round.offByDiet", { who: names(avoidersOf(tag.id)), name: tagLabel(tag.name, t, tag.category) })
        : "";
    }
    const left = r.excludedUntil ? timeLeftLabel(t, new Date(r.excludedUntil)) : null;
    return t("wheel.round.eaten", { time: left ?? t("common.left.none") });
  };

  // Tags some place on the wheel carries, plus the viewer's own (the chip has to
  // stay to be undone).
  const mine = new Set(myDietary);
  const onWheel = new Set(restaurants.flatMap((r) => r.tags.map((x) => x.id)));
  const dietTags = tags.filter((tag) => onWheel.has(tag.id) || mine.has(tag.id));

  return (
    <>
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 pb-5">
        <ul className="flex flex-col">
          {order.map((id) => {
            const r = byId.get(id)!;
            const off = vetoed(id);
            const share = odds?.get(id) ?? 0;
            const iVoted = votersOf.get(id)?.includes(currentUserId) ?? false;
            const iVetoed = vetoersOf.get(id)?.includes(currentUserId) ?? false;
            return (
              <li key={id} className="pt-3">
                <div className="flex items-baseline justify-between gap-3">
                  <span
                    className={`text-[17px] leading-snug font-semibold break-words min-w-0 ${off ? "line-through" : ""}`}
                    style={{ color: off ? "var(--body)" : "var(--ink-warm)" }}
                  >
                    {r.name}
                  </span>
                  {off ? (
                    <span className="type-meta flex-shrink-0" style={metaStyle}>{t("wheel.round.off")}</span>
                  ) : (
                    !weights.isError && (
                      <span className="text-xl font-bold tabular-nums flex-shrink-0" style={sectionStyle}>
                        {odds ? percent(share) : <span aria-hidden="true" className="inline-block h-4 w-10 rounded-full bg-muted animate-pulse" />}
                      </span>
                    )
                  )}
                </div>
                <div className={`flex items-center justify-between gap-3 ${voting ? "min-h-11" : ""}`}>
                  <span className="type-meta min-w-0" style={metaStyle}>
                    {off ? t("wheel.round.vetoedBy", { names: names(vetoersOf.get(id)!) }) : why(id, weightOf.get(id))}
                  </span>
                  {voting && (
                    <span className="flex gap-1.5 flex-shrink-0">
                      <Chip
                        className="px-3"
                        pressed={iVoted}
                        disabled={off}
                        onClick={() => onVote(id, !iVoted)}
                        aria-label={t(iVoted ? "wheel.round.removeVote" : "wheel.round.vote", { name: r.name })}
                      >
                        {t("wheel.round.want")}
                      </Chip>
                      <Chip
                        className="px-3"
                        pressed={iVetoed}
                        onClick={() => onVeto(id, !iVetoed)}
                        aria-label={t(iVetoed ? "wheel.round.undoVeto" : "wheel.round.veto", { name: r.name })}
                      >
                        {t("wheel.round.notToday")}
                      </Chip>
                    </span>
                  )}
                </div>
                <div aria-hidden="true" className="h-1 mt-2 rounded-full overflow-hidden bg-muted">
                  <div
                    className="h-full w-full origin-left rounded-full bg-(image:--brand-grad) transition-transform duration-(--dur-recede) ease-(--ease-standard) motion-reduce:transition-none"
                    style={{ transform: `scaleX(${share})` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
        {weights.isError && (
          <p className="type-meta pt-3" style={metaStyle}>{t("wheel.round.noOdds")}</p>
        )}

        {skipped.length > 0 && (
          <section className="pt-7">
            <h3 className="type-eyebrow" style={sectionStyle}>{t("wheel.round.skipped")}</h3>
            <ul>
              {skipped.map(({ id, why: reason }) => {
                const r = byId.get(id)!;
                return (
                  <li key={id} className="flex items-center justify-between gap-3 min-h-14 py-1.5 border-b">
                    <span className="min-w-0">
                      <span className="block text-sm font-medium break-words" style={sectionStyle}>{r.name}</span>
                      <span className="type-meta" style={metaStyle}>{whySkipped(r, reason)}</span>
                    </span>
                    {reason === "excluded" && (
                      <Button
                        variant="positive"
                        size="md"
                        disabled={puttingBack}
                        onClick={() => onPutBack(id)}
                        aria-label={t("app.excluded.restoreAria", { name: r.name })}
                      >
                        {t("app.excluded.now")}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        )}
        {filtered > 0 && (
          <p className="type-meta pt-3" style={metaStyle}>
            {t(filtered === 1 ? "wheel.round.filtered.one" : "wheel.round.filtered.other", { n: filtered })}
          </p>
        )}

        <section className="pt-7">
          <h3 className="type-eyebrow" style={sectionStyle}>{t("wheel.round.avoid")}</h3>
          {dietTags.length > 0 ? (
            <>
              <p className="type-meta pt-1 pb-2.5" style={metaStyle}>{t("wheel.round.avoidHelp")}</p>
              <div className="flex flex-wrap gap-2">
                {dietTags.map((tag) => (
                  <Chip key={tag.id} pressed={mine.has(tag.id)} onClick={() => onToggleDietary(tag.id)}>
                    {tagLabel(tag.name, t, tag.category)}
                  </Chip>
                ))}
              </div>
            </>
          ) : (
            <Button variant="link" size="md" className="px-0" onClick={onAddCuisines}>
              {t("wheel.round.addCuisines")}
            </Button>
          )}
        </section>
      </div>
      <div className="px-5 pt-3 border-t" style={{ paddingBottom: "calc(env(safe-area-inset-bottom) + 1rem)" }}>
        <Button
          className={`w-full ${spinDisabled ? "bg-none bg-muted text-muted-foreground" : ""}`}
          disabled={spinDisabled}
          onClick={onSpin}
        >
          {spinLabel}
        </Button>
      </div>
    </>
  );
}

/**
 * The way in: a small button in the corner the disc leaves free, so it takes no
 * room from the wheel. The odds are something you look up, not something you have
 * to pass on the way to Spin. The number on it is today's votes.
 */
export function RoundEntry({
  ref,
  votes,
  onOpen,
}: {
  ref: RefObject<HTMLButtonElement | null>;
  votes: number;
  onOpen: () => void;
}) {
  const { t } = useLang();
  const label = [
    t("wheel.round.see"),
    votes > 0 && t(votes === 1 ? "wheel.round.votes.one" : "wheel.round.votes.other", { n: votes }),
  ].filter(Boolean).join(", ");
  return (
    <Button ref={ref} variant="secondary" size="icon" onClick={onOpen} aria-haspopup="dialog" aria-label={label} title={label}>
      <ChartPie className="size-5" />
      {votes > 0 && (
        <span
          aria-hidden="true"
          className="absolute -top-1 -right-1 min-w-5 h-5 px-1 rounded-full bg-ink-warm text-paper text-xs font-semibold leading-5 tabular-nums"
        >
          {votes}
        </span>
      )}
    </Button>
  );
}
