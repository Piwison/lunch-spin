/**
 * Which links a restaurant may carry. "Directions" opens them, on a public wheel
 * for people who never saw who typed them, so a link has to go to a map or a
 * restaurant site we know. Checked when one is saved, and again before one is
 * opened, for the ones saved before there was a list.
 *
 * To allow another site, add its domain here; its subdomains come with it.
 */
const PLACE_SITES = [
  // Maps
  "maps.apple.com",
  "maps.apple",
  "maps.app.goo.gl",
  "openstreetmap.org",
  "waze.com",
  "map.naver.com",
  "map.kakao.com",
  // Restaurants
  "tabelog.com",
  "retty.me",
  "hotpepper.jp",
  "gnavi.co.jp",
  "openrice.com",
  "ifoodie.tw",
  "inline.app",
  "eztable.com",
  "tripadvisor.com",
  "tripadvisor.com.tw",
  "tripadvisor.jp",
  "yelp.com",
  "opentable.com",
  "foursquare.com",
  "guide.michelin.com",
];

/** google.com, google.com.tw, google.co.jp, google.de. Never google.evil.com. */
const GOOGLE = /^(?:www\.|maps\.)?google\.(?:com|com\.[a-z]{2}|co\.[a-z]{2}|[a-z]{2})$/;

/** Google and its old shortener also link to everything else, so Maps only. */
function isGoogleMaps(u: URL): boolean {
  const onMaps = u.pathname === "/maps" || u.pathname.startsWith("/maps/");
  if (u.hostname === "goo.gl") return onMaps;
  if (u.hostname === "g.co") return u.pathname.startsWith("/kgs/");
  return GOOGLE.test(u.hostname) && (onMaps || (u.hostname.startsWith("maps.") && u.pathname === "/"));
}

/** The link, on https, if it goes to a site on the list; otherwise null. */
export function safePlaceLink(input: string | null | undefined): string | null {
  const text = input?.trim();
  if (!text) return null;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password || u.port) return null;
  const known = PLACE_SITES.some((site) => u.hostname === site || u.hostname.endsWith(`.${site}`));
  if (!known && !isGoogleMaps(u)) return null;
  // A known site's "leaving our site" page would carry someone anywhere.
  if (Array.from(u.searchParams.values()).some((v) => /^\s*(?:https?:)?\/\//i.test(v))) return null;
  return text.replace(/^http:/i, "https:");
}

/** Where "Directions" goes: the saved link, else a Google Maps search by name. */
export function directionsUrl(name: string, saved: string | null | undefined): string {
  return safePlaceLink(saved) ?? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name)}`;
}
