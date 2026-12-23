/**
 * The winner's name, moving from the result sheet to today's answer.
 *
 * Closing the result used to swap one screen for another in a single frame: the
 * name jumped 111px up and shrank from 68px to 50px at once, which reads as a
 * different thing having appeared. It is the same decision, so it travels.
 *
 * The two surfaces never exist together — the sheet leaves in the commit the
 * answer arrives in — so the sheet writes down where the name was as it goes,
 * and the answer picks that up as it comes. React runs the layout-effect
 * clean-ups of what is leaving before it takes it out of the page and before the
 * layout effects of what is arriving, which makes every way out of the result
 * (sent, closed, dragged away, Escape) a take-off without any of them knowing.
 */
export interface NameFlight {
  left: number;
  top: number;
  fontPx: number;
}

let last: (NameFlight & { restaurantId: number; at: number }) | null = null;

/** Long enough for one slow commit, far too short to reach the next visit. */
const SAME_MOMENT_MS = 150;
const FLIGHT_MS = 420;

const fontPxOf = (el: Element) => parseFloat(getComputedStyle(el).fontSize);

export function leaveName(restaurantId: number, el: Element) {
  const { left, top } = el.getBoundingClientRect();
  last = {
    restaurantId,
    left,
    top,
    fontPx: fontPxOf(el),
    at: performance.now(),
  };
}

/** Where this place's name stood a moment ago, if it did and motion is wanted. */
export function arrivingName(restaurantId: number): NameFlight | null {
  if (!last || last.restaurantId !== restaurantId) return null;
  if (performance.now() - last.at > SAME_MOMENT_MS) return null;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches)
    return null;
  return last;
}

/** Play `el` in from where the name stood. Transform only, from the text's own
 *  top left — the answer is centred, so that is not the box's. */
export function landName(el: HTMLElement, from: NameFlight) {
  const to = el.getBoundingClientRect();
  const text = document.createRange();
  text.selectNodeContents(el);
  // A name that took two lines at 68px may take one at 50px. Blown back up to
  // 68 that line would start wider than the screen, so it starts at the width
  // it has room for.
  const { left, width } = text.getBoundingClientRect();
  const room = to.width / Math.max(1, width);
  const scale = Math.min(from.fontPx / fontPxOf(el), Math.max(1, room));
  const transformOrigin = `${left - to.left}px 0`;
  el.animate(
    [
      {
        transformOrigin,
        transform: `translate(${from.left - left}px, ${from.top - to.top}px) scale(${scale})`,
      },
      { transformOrigin, transform: "none" },
    ],
    {
      duration: FLIGHT_MS,
      easing:
        getComputedStyle(el).getPropertyValue("--ease-standard").trim() ||
        "ease-out",
    }
  );
}
