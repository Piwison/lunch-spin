import { useLayoutEffect, useRef, useState } from "react";
import { DISPLAY_MAX_LINES, fitDisplayName } from "@shared/displayFit";
import { landName, leaveName, type NameFlight } from "@/lib/nameFlight";

/**
 * A restaurant's name at display size — the result sheet and today's answer.
 *
 * The size is FITTED rather than fixed. `.type-display` is a flat 68px with
 * `word-break: keep-all`, which is right for "Sushi Spot" and wrong for
 * "千壽司旗艦店": six full-width characters is 408px against a 342px phone, and
 * keep-all leaves nowhere to break, so the name ran off the side of the screen.
 * `fitDisplayName` wraps to a second line first and only shrinks when two lines
 * at full size still will not fit — shrinking first would make short names small
 * for no reason, and the display size is most of what makes the result read as
 * an announcement.
 *
 * Full bleed, no frame. --accent-ink is the accent tuned for text on light
 * glass; in dark it resolves to the accent itself.
 */
export default function DisplayName({
  name,
  maxPx,
  leavesAs,
  from,
}: {
  name: string;
  maxPx?: number;
  /** The place's id, when another surface may carry this name on from here. */
  leavesAs?: number;
  /** Where the name stood on the surface before this one: it moves in from there. */
  from?: NameFlight | null;
}) {
  /* The name's own box decides how much room it has — not the viewport, because
     both surfaces stop growing long before a tablet does. Measured, so a
     rotation or a split view re-fits rather than keeping a size chosen for the
     old width. */
  const ref = useRef<HTMLHeadingElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const fit = fitDisplayName(name, width, maxPx);

  useLayoutEffect(() => {
    const el = ref.current;
    if (leavesAs == null || !el) return;
    return () => leaveName(leavesAs, el);
  }, [leavesAs]);
  // Runs in the commit that also carries the fitted size, so what it measures is
  // the name as it will stand.
  useLayoutEffect(() => {
    if (from && ref.current) landName(ref.current, from);
  }, [from]);

  return (
    <h2
      ref={ref}
      className="type-display w-full"
      style={{
        color: "var(--accent-ink)",
        fontSize: fit.fontPx,
        // keep-all only when the name's own spaces are enough to break it at
        // (八方雲集／內湖店); otherwise it is what stopped a CJK name wrapping at
        // all. `strict` keeps the break off closing punctuation either way.
        wordBreak: fit.keepWords ? "keep-all" : "normal",
        lineBreak: "strict",
        // Balanced, so a six-character name breaks 3+3 rather than 5+1. The
        // honest wrap leaves a one-glyph widow on the second line, which at 68px
        // is the most conspicuous thing on the screen.
        textWrap: "balance",
        display: "-webkit-box",
        WebkitBoxOrient: "vertical",
        WebkitLineClamp: DISPLAY_MAX_LINES,
        overflow: "hidden",
      }}
    >
      {name}
    </h2>
  );
}
