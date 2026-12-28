import { RotateCcw, Salad, ChevronDown, Vote } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { excludedDietaryTagIds, leadingPlaces, roundOrder, voteCounts, type SessionState } from "@shared/session";
import { useLang } from "@/i18n";
import { tagLabel } from "@/lib/tagLabel";
import { initials } from "@/lib/initials";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";

interface RoundRestaurant {
  id: number;
  name: string;
  /** The place's tags — which cuisines are on the wheel at all. */
  tagIds: number[];
}

interface RoundTag {
  id: number;
  name: string;
  color: string;
  category?: string | null;
}

interface RoundPerson {
  userId: number;
  name: string | null;
  email: string | null;
}

interface RoundPanelProps {
  // Tag-filtered, open restaurants for today (including vetoed ones so they can
  // be un-vetoed, and ones a cuisine avoid has taken off, so it can be undone).
  restaurants: RoundRestaurant[];
  tags: RoundTag[];
  session: SessionState;
  currentUserId: number;
  /** Everyone on the wheel, owner included — to put initials on a vote. */
  people: RoundPerson[];
  /** The viewer's own standing "I don't eat" tags (user_dietary). */
  myDietary: number[];
  /** `on` is what the tap asks for, not a toggle: the panel may be ahead of the
   *  server. */
  onVote: (restaurantId: number, on: boolean) => void;
  onVeto: (restaurantId: number, on: boolean) => void;
  /** Add or remove a tag from the viewer's own "I don't eat". */
  onToggleDietary: (tagId: number) => void;
  /** Clears today's votes and vetoes — never anyone's "I don't eat". */
  onClear: () => void;
  /** Where "tag places with a cuisine" goes — the Places tab. */
  onAddCuisines?: () => void;
  /** When true, the body collapses behind its header (collapsed by default). */
  collapsible?: boolean;
}

/** One person's initials on a place. Pops in when the mark lands while you are
 *  looking — yours or a teammate's — and is simply there when the panel opens. */
function Monogram({ letters, arriving }: { letters: string; arriving: boolean }) {
  const [pop] = useState(arriving);
  return (
    <span
      className={`inline-flex items-center justify-center rounded-full ${pop ? "mark-pop" : ""}`}
      style={{
        minWidth: 22,
        height: 22,
        padding: "0 6px",
        background: "oklch(from var(--ink-warm) l c h / 0.08)",
        color: "var(--ink-warm)",
        fontSize: 11,
        fontWeight: 600,
        letterSpacing: "0.02em",
      }}
    >
      {letters}
    </span>
  );
}

/**
 * Today's votes: "want it" and "not today" per place, which last until the end
 * of the Taipei day, and each person's standing "I don't eat", which lasts until
 * they change it and shapes the wheel only on the days they are here
 * (shared/session `dietaryForPresent`). Votes and vetoes are text buttons at the
 * 44px control height — the old thumb and ban glyphs were 24px pills whose
 * meaning you had to hover for. Only tags some place on the wheel carries are
 * offered: the full 31-tag catalogue offered "Korean" on wheels with no Korean
 * place, where tapping it did nothing.
 */
export default function RoundPanel({
  restaurants,
  tags,
  session,
  currentUserId,
  people,
  myDietary,
  onVote,
  onVeto,
  onToggleDietary,
  onClear,
  onAddCuisines,
  collapsible = false,
}: RoundPanelProps) {
  const { t } = useLang();
  const [open, setOpen] = useState(false);
  const showBody = !collapsible || open;
  /** The order on screen, kept for as long as the list is (roundOrder). */
  const [held, setHeld] = useState<number[]>([]);
  const settled = useRef(false);
  useEffect(() => {
    settled.current = showBody;
  }, [showBody]);
  if (restaurants.length === 0) return null;

  const who = new Map(people.map((p) => [p.userId, p]));
  const monogram = (userId: number) => {
    const p = who.get(userId);
    return initials(p?.name ?? null, p?.email ?? null);
  };
  const fullName = (userId: number) => {
    if (userId === currentUserId) return t("wheel.members.you");
    const p = who.get(userId);
    return p?.name?.trim() || p?.email?.split("@")[0] || t("app.teammate");
  };

  const counts = voteCounts(session);
  const avoidedTags = new Set(excludedDietaryTagIds(session));
  const avoidersOf = new Map<number, number[]>();
  for (const m of session.dietary) for (const id of m.tagIds) avoidersOf.set(id, [...(avoidersOf.get(id) ?? []), m.userId]);
  const votersOf = new Map(session.votes.filter((m) => m.userIds.length > 0).map((m) => [m.restaurantId, m.userIds]));
  const vetoersOf = new Map(session.vetoes.filter((m) => m.userIds.length > 0).map((m) => [m.restaurantId, m.userIds]));
  // Only what Clear can clear: a standing "I don't eat" is not today's mark.
  const hasMarks = counts.size > 0 || vetoersOf.size > 0;

  // Tags on the wheel today, plus the viewer's own "I don't eat" tags (their
  // places have left the wheel, and the chip has to stay to be undone).
  const mine = new Set(myDietary);
  const onWheel = new Set(restaurants.flatMap((r) => r.tagIds));
  const cuisineTags = tags.filter((tag) => onWheel.has(tag.id) || mine.has(tag.id));
  // Teammates here today whose "I don't eat" is shaping the wheel, and by how
  // much — so a missing Korean place is explained by a name, not a mystery.
  const tagName = (id: number) => {
    const tag = tags.find((x) => x.id === id);
    return tag ? tagLabel(tag.name, t, tag.category) : null;
  };
  const teammates = session.dietary
    .filter((m) => m.userId !== currentUserId && m.tagIds.length > 0)
    .map((m) => ({
      userId: m.userId,
      names: m.tagIds.map(tagName).filter((n): n is string => !!n),
      fewer: restaurants.filter((r) => r.tagIds.some((id) => m.tagIds.includes(id))).length,
    }))
    .filter((m) => m.names.length > 0);

  // Most-voted first when the panel opens, and then left alone. It used to
  // re-sort on every vote, so tapping "want it" low in the list threw that row
  // up the page and put a different place under the finger. Who is ahead is said
  // in words above the list instead.
  const order = roundOrder(restaurants, counts, held);
  if (showBody && (order.length !== held.length || order.some((id, i) => id !== held[i]))) setHeld(order);
  const byId = new Map(restaurants.map((r) => [r.id, r]));
  const ordered = order.map((id) => byId.get(id)!);

  const inPlay = restaurants.filter((r) => !vetoersOf.has(r.id) && !r.tagIds.some((id) => avoidedTags.has(id)));
  const lead = leadingPlaces(counts, inPlay.map((r) => r.id));

  const marksBy = (userIds: number[], label: "wheel.round.wantBy" | "wheel.round.vetoBy") => {
    const names = userIds.map(fullName).join(t("wheel.round.listSep"));
    return (
      <span className="inline-flex items-center gap-1 flex-wrap" title={names}>
        <span className="sr-only">{t(label, { names })}</span>
        <span aria-hidden="true">{t(label, { names: "" }).trim()}</span>
        {userIds.map((id) => (
          <span key={id} aria-hidden="true" className="inline-flex">
            <Monogram letters={monogram(id)} arriving={settled.current} />
          </span>
        ))}
      </span>
    );
  };

  return (
    <div className="w-full max-w-2xl flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => {
            if (!collapsible) return;
            setOpen((o) => !o);
            setHeld([]);
          }}
          aria-expanded={collapsible ? open : undefined}
          className={`flex-1 flex items-center justify-between gap-2 min-h-11 ${collapsible ? "cursor-pointer" : "cursor-default"}`}
        >
          <span className="type-eyebrow flex items-center gap-2" style={{ color: "var(--ink-warm)" }}>
            <Vote size={12} /> {t("wheel.round.title")}
            {hasMarks && (
              <span className="w-1.5 h-1.5 rounded-full" style={{ background: "var(--ok)" }} title={t("wheel.round.marks")} />
            )}
          </span>
          {collapsible && (
            <ChevronDown
              size={14}
              className="text-muted-foreground transition-transform duration-200"
              style={{ transform: open ? "rotate(180deg)" : "none" }}
            />
          )}
        </button>
        {hasMarks && showBody && (
          <Button variant="ghost" size="md" onClick={onClear}>
            <RotateCcw size={14} /> {t("wheel.round.clear")}
          </Button>
        )}
      </div>

      {/* My standing "I don't eat" — a personal setting, not today's mark. */}
      {showBody &&
        (cuisineTags.length > 0 ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="type-meta text-muted-foreground flex items-center gap-1">
                <Salad size={13} /> {t("wheel.round.avoid")}
              </span>
              {cuisineTags.map((tag) => {
                const on = mine.has(tag.id);
                return (
                  <Chip
                    key={tag.id}
                    pressed={on}
                    onClick={() => onToggleDietary(tag.id)}
                    title={on ? t("wheel.round.allow") : t("wheel.round.avoidTitle")}
                  >
                    {tagLabel(tag.name, t, tag.category)}
                  </Chip>
                );
              })}
            </div>
            {teammates.map((m) => (
              <p key={m.userId} className="type-meta" style={{ color: "var(--body)" }}>
                {t("wheel.round.theyAvoid", { name: fullName(m.userId), tags: m.names.join(t("wheel.round.listSep")) })}
                {m.fewer > 0 && ` → ${t(m.fewer === 1 ? "wheel.round.fewer.one" : "wheel.round.fewer.other", { n: m.fewer })}`}
              </p>
            ))}
          </div>
        ) : (
          onAddCuisines && (
            <Button variant="link" size="md" className="self-start px-0" onClick={onAddCuisines}>
              <Salad size={14} /> {t("wheel.round.addCuisines")}
            </Button>
          )
        ))}

      {showBody && (
        <div className="flex flex-col gap-1.5">
          {/* Always one line, votes or none, so the first vote does not push the
              list down under the finger that cast it. */}
          <p className="type-meta flex items-baseline justify-between gap-3" style={{ color: "var(--body)" }}>
            {lead ? (
              <>
                <span className="truncate">
                  {lead.ids.length === 1
                    ? t("wheel.round.lead", { name: byId.get(lead.ids[0]!)!.name })
                    : t("wheel.round.tied", { n: lead.ids.length })}
                </span>
                <span key={lead.votes} className="onb-roll flex-shrink-0 tabular-nums font-semibold" style={{ color: "var(--ink-warm)" }}>
                  {t(lead.votes === 1 ? "wheel.round.votes.one" : "wheel.round.votes.other", { n: lead.votes })}
                </span>
              </>
            ) : (
              t("wheel.round.noVotes")
            )}
          </p>
          {ordered.map((r) => {
            const voters = votersOf.get(r.id) ?? [];
            const vetoers = vetoersOf.get(r.id) ?? [];
            const isVetoed = vetoers.length > 0;
            const iVetoed = vetoers.includes(currentUserId);
            const iVoted = voters.includes(currentUserId);
            // Off the wheel because someone here doesn't eat what it serves —
            // say who and what, or the row looks spinnable while the wheel
            // lacks it.
            const skippedCuisine = tags.find((tag) => avoidedTags.has(tag.id) && r.tagIds.includes(tag.id));
            const skippedBy = skippedCuisine ? (avoidersOf.get(skippedCuisine.id) ?? []) : [];
            const isOff = isVetoed || !!skippedCuisine;
            return (
              <div
                key={r.id}
                className="flex items-center gap-2 px-3 py-2"
                style={{
                  borderRadius: "var(--radius-card)",
                  background: "var(--paper)",
                  border: "1px solid var(--border)",
                }}
              >
                <div className="flex-1 min-w-0" style={{ opacity: isOff ? 0.55 : 1 }}>
                  <p className={`text-sm font-medium break-words ${isOff ? "line-through" : ""}`} style={{ color: "var(--ink-warm)" }}>
                    {r.name}
                  </p>
                  {skippedCuisine && (
                    <p className="type-meta" style={{ color: "var(--body)" }}>
                      {t("wheel.round.offByDiet", {
                        who: skippedBy.map(fullName).join(t("wheel.round.listSep")),
                        name: tagLabel(skippedCuisine.name, t, skippedCuisine.category),
                      })}
                    </p>
                  )}
                  {(voters.length > 0 || vetoers.length > 0) && (
                    <p className="type-meta flex items-center gap-x-3 gap-y-1 flex-wrap" style={{ color: "var(--body)" }}>
                      {voters.length > 0 && marksBy(voters, "wheel.round.wantBy")}
                      {vetoers.length > 0 && marksBy(vetoers, "wheel.round.vetoBy")}
                    </p>
                  )}
                </div>
                <Chip
                  pressed={iVoted}
                  disabled={isOff}
                  onClick={() => onVote(r.id, !iVoted)}
                  aria-label={t(iVoted ? "wheel.round.removeVote" : "wheel.round.vote", { name: r.name })}
                >
                  {t("wheel.round.want")}
                </Chip>
                <Chip
                  pressed={iVetoed}
                  onClick={() => onVeto(r.id, !iVetoed)}
                  aria-label={t(iVetoed ? "wheel.round.undoVeto" : "wheel.round.veto", { name: r.name })}
                >
                  {t("wheel.round.notToday")}
                </Chip>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
