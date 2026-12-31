import { TRPCError } from "@trpc/server";
import { nanoid } from "nanoid";
import { z } from "zod";
import { COOKIE_NAME } from "@shared/const";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { protectedProcedure, publicProcedure, router } from "./_core/trpc";
import { parseRestaurantList } from "@shared/import";
import { toPublicRestaurant, toPublicWheel } from "@shared/publicWheel";
import { safePlaceLink } from "@shared/placeLink";
import { placeWeights } from "@shared/odds";
import { pickWeighted } from "@shared/weight";
import { applyVoteWeights, dietaryForPresent, excludedDietaryTagIds, vetoedIds, voteCounts } from "@shared/session";
import { averageMapFromRows, clampStars, summarizeRatings } from "@shared/restaurantRating";
import { buildTasteProfile } from "@shared/tasteProfile";
import { hoursView } from "@shared/openHours";
import { SPIN_REVEAL_DELAY_MS } from "@shared/wheelGeometry";
import { resolveBootstrapWheelId, speculativeWheelId } from "@shared/bootstrap";
import { deriveAreaName, wheelNameForArea } from "@shared/areaName";
import { classifyPlacesStatus } from "@shared/placesError";
import { MAX_SEGMENTS } from "@shared/nearby";
import { activePresence, buildSessionState } from "@shared/realtimeState";
import { bySpinOrder, lunchStats, startOfTaipeiDay, todaysLunches } from "@shared/lunch";
import { DEFAULT_RADIUS_M, rankNearby } from "@shared/nearby";
import { CANDIDATE_POOL, isCandidate } from "@shared/candidates";
import { mergeExtraNames } from "@shared/demoDraft";
import { addProviderRestaurants, copyWheelRestaurants } from "./db";
import { mapProviderResults } from "@shared/placeMapping";
import { matchCuisineTag } from "@shared/cuisineTag";
import { guessCuisine } from "@shared/cuisineGuess";
import { mergeWalkTimes, routableCoords } from "@shared/walkTime";
import { isPlacesConfigured, resolvePlaceLink, searchNearbyRestaurants, searchPlacesByText, walkingMatrix } from "./places";
import { computeDistancesFor, maybeComputeOneDistance, recomputeWheelDistances } from "./distance";
import { maybeFetchOneRestaurantHours, refreshWheelHours } from "./openHours";
import {
  clearRoundMarks,
  clearRoundVotes,
  getActivePresence,
  getPresentDietary,
  getRoundMarks,
  getUserDietary,
  pingPresence,
  setUserDietary,
  setRoundMark,
} from "./db";
import {
  addRestaurant,
  addRestaurants,
  addWheelMember,
  createCustomTag,
  createWheel,
  deleteRestaurant,
  acceptSpin,
  releaseAcceptedSpin,
  deleteUserAccount,
  deleteWheel,
  leaveWheel,
  getExclusions,
  getNotificationsForUser,
  getPopularPublicWheels,
  getRestaurantById,
  getRestaurantsByWheel,
  getWheelCopyCount,
  getRestaurantStats,
  getSpinFacts,
  getSpinHistory,
  getSpinsSince,
  markNotificationsRead,
  getTagsForWheel,
  getUserById,
  getWheelPlaceIds,
  getUserWheels,
  getWheelById,
  getWheelByInviteToken,
  getWheelMembers,
  isWheelMember,
  recordSpin,
  reenableRestaurant,
  setUserDefaultWheel,
  setWheelOrigin,
  updateRestaurant,
  updateWheel,
  upsertRestaurantRating,
  getWheelRatingRows,
  markSpinSkipped,
  getOwnedTeamWheels,
  transferWheelOwnership,
} from "./db";

/** The today card's rows (one per lunch decided today) and the newest spin of
 *  any kind (for the teammate toast), from one read of today's spins.
 *
 *  Someone else's spin stays off `viewerId`'s card until it is
 *  SPIN_REVEAL_DELAY_MS old — the spinner's own wheel is still turning until
 *  then, and a teammate must not learn the answer first (plan 7d). It still
 *  counts for classification, so a fresh respin still retires the lunch it
 *  replaces. `latestSpin.ageMs` is measured on this clock, so the client can
 *  time the toast without trusting its own. */
function todayView(rows: Awaited<ReturnType<typeof getSpinsSince>>, now: Date, viewerId: number) {
  const revealed = (r: { spunBy: number; spunAt: Date }) =>
    r.spunBy === viewerId || now.getTime() - r.spunAt.getTime() >= SPIN_REVEAL_DELAY_MS;
  const today = todaysLunches(rows, now).filter(revealed).map((r) => {
    const h = hoursView(r.openHours, r.utcOffsetMinutes, r.walkSeconds, now);
    return {
      spinId: r.id,
      restaurantId: r.restaurantId,
      name: r.restaurantName,
      spunBy: r.spunBy,
      spunByName: r.spunByName,
      spunAt: r.spunAt,
      accepted: r.accepted,
      walkSeconds: r.walkSeconds,
      openStatus: h.openStatus,
      minutesUntilClose: h.minutesUntilClose,
      closesAt: h.closesAt,
      mapUrl: r.mapUrl,
    };
  });
  const last = rows.reduce<(typeof rows)[number] | null>((a, b) => (!a || bySpinOrder(b, a) > 0 ? b : a), null);
  const latestSpin = last
    ? {
        id: last.id,
        restaurantId: last.restaurantId,
        restaurantName: last.restaurantName,
        spunBy: last.spunBy,
        spunByName: last.spunByName,
        spunAt: last.spunAt,
        ageMs: now.getTime() - last.spunAt.getTime(),
      }
    : null;
  return { today, latestSpin };
}

// A presence heartbeat counts as "online" for this long after the last ping.
// Kept ≥ 2.5× the client's ~10s ping interval so one dropped beat doesn't flicker.
const PRESENCE_TTL_MS = 25_000;

/** A restaurant's link: a map or a restaurant site we know, or nothing. */
const placeLinkSchema = z
  .string()
  .max(512)
  .nullable()
  .optional()
  .refine((v) => !v?.trim() || safePlaceLink(v) !== null, "Link must go to a known map or restaurant site")
  .transform(safePlaceLink);

/** A place the client picked out of a nearby search, ready to persist. */
const nearbyPlaceSchema = z.object({
  placeId: z.string().min(1).max(256),
  name: z.string().min(1).max(128),
  lat: z.number().min(-90).max(90).nullable(),
  lng: z.number().min(-180).max(180).nullable(),
  address: z.string().max(512).nullable(),
  priceLevel: z.number().int().min(1).max(4).nullable(),
  cuisine: z.string().max(64).nullable(),
  mapUrl: placeLinkSchema,
  // Google's rating and review count from the same search result — stored for
  // display (the team's own stars are what weight a spin).
  rating: z.number().min(1).max(5).nullable().optional(),
  ratingCount: z.number().int().min(0).nullable().optional(),
});
type NearbyPlaceInput = z.infer<typeof nearbyPlaceSchema>;

/**
 * Persist a batch of chosen nearby places onto a wheel.
 *
 * Same contract as the single-place `places.addNearby`: de-duplicated by
 * placeId, cuisine auto-linked to an EXISTING tag (never invents one) which
 * becomes the primary tag, and best-effort hours/distance enrichment that can
 * fail without failing the add. Factored out so `places.addNearbyBulk` and
 * `wheels.createFromNearby` can't drift apart on any of that.
 *
 * Cost is flat in the number of places: two reads, three writes, and one
 * concurrent enrichment wave — not the two-hops-per-place the single-add path
 * would charge. Caller does the membership check.
 */
async function addNearbyPlaces(
  wheelId: number,
  userId: number,
  places: NearbyPlaceInput[],
): Promise<{ added: number; duplicates: number; ids: number[] }> {
  const [existing, wheelTags] = await Promise.all([
    getWheelPlaceIds(wheelId),
    getTagsForWheel(wheelId),
  ]);

  const fresh: NearbyPlaceInput[] = [];
  let duplicates = 0;
  for (const place of places) {
    // `existing` also absorbs this batch, so a client that sends the same spot
    // twice can't create two rows for it.
    if (existing.has(place.placeId)) {
      duplicates++;
      continue;
    }
    existing.add(place.placeId);
    fresh.push(place);
  }

  const rows = await addProviderRestaurants(
    wheelId,
    userId,
    fresh.map((place) => {
      // Google's cuisine when it gave one, else the name's (a suggested tag the
      // team can change) — "restaurant" is all Google says for most places.
      const cuisineTag = matchCuisineTag(place.cuisine ?? guessCuisine(place.name), wheelTags);
      return {
        name: place.name,
        mapUrl: place.mapUrl ?? null,
        tagIds: cuisineTag ? [cuisineTag.id] : [],
        place: {
          placeId: place.placeId,
          lat: place.lat,
          lng: place.lng,
          address: place.address,
          priceLevel: place.priceLevel,
          cuisine: place.cuisine,
          rating: place.rating ?? null,
          ratingCount: place.ratingCount ?? null,
        },
      };
    }),
  );

  // Enrichment, best-effort — allSettled keeps one bad lookup from failing an
  // add that has otherwise succeeded.
  //
  // Opening hours are one Place Details call per place; Google has no batch
  // endpoint for them, so N places genuinely cost N calls. They run
  // concurrently rather than serially.
  //
  // Distances are NOT per-place: Distance Matrix takes 25 destinations per
  // request, so the whole batch is one call via computeDistancesFor. Looping
  // maybeComputeOneDistance here would have billed one request per restaurant.
  await Promise.allSettled([
    ...rows.map((r) =>
      maybeFetchOneRestaurantHours(r.id, r.placeId, {
        withRating: fresh.find((f) => f.placeId === r.placeId)?.rating == null,
      }),
    ),
    computeDistancesFor(wheelId, rows.map((r) => r.id)),
  ]);

  return { added: rows.length, duplicates, ids: rows.map((r) => r.id) };
}

/** The rows a pick is weighed from, handed to the one place that does the weighing. */
function wheelWeights(
  wheel: { fairnessMode: boolean; rotateCuisines: boolean },
  rests: Awaited<ReturnType<typeof getRestaurantsByWheel>>,
  ratingRows: Awaited<ReturnType<typeof getWheelRatingRows>>,
  spinFacts: Awaited<ReturnType<typeof getSpinFacts>> | undefined,
  ids: readonly number[],
  now: Date,
) {
  const lastLunchAt = new Map<number, Date>();
  if (spinFacts) lunchStats(spinFacts).byRestaurant.forEach((l, id) => lastLunchAt.set(id, l.lastLunchAt));
  return placeWeights({
    ids,
    fairness: wheel.fairnessMode,
    rotate: wheel.rotateCuisines,
    lastLunchAt,
    cuisineOf: new Map(rests.map((r) => [r.id, r.tags.find((t) => t.category === "cuisine")?.id ?? null])),
    averages: averageMapFromRows(ratingRows),
    now,
  });
}

/** A member of a wheel whose owner has voting on, or the call ends here. */
async function requireVoting(wheelId: number, userId: number): Promise<void> {
  const [wheel, isMember] = await Promise.all([getWheelById(wheelId), isWheelMember(wheelId, userId)]);
  if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
  if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
  if (!wheel.isShared || !wheel.votingEnabled) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Voting is off on this wheel" });
  }
}

export const appRouter = router({
  system: systemRouter,

  auth: router({
    me: publicProcedure.query((opts) => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true } as const;
    }),

    /**
     * Erase the account. Not a soft delete and not recoverable — the wheels this
     * user owns go with them (see deleteUserAccount for exactly what survives on
     * wheels they only joined).
     *
     * The session cookie is cleared in the same response, using the same options
     * as logout: the user row is gone the moment this returns, so leaving the
     * cookie in place would just produce a signed-in-looking browser whose every
     * request resolves to nobody.
     */
    deleteAccount: protectedProcedure.mutation(async ({ ctx }) => {
      const result = await deleteUserAccount(ctx.user.id);
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true as const, ...result };
    }),
  }),

  // ─── Account ────────────────────────────────────────────────────────────────

  account: router({
    // Team wheels deleting this account would take away from teammates.
    ownedTeamWheels: protectedProcedure.query(async ({ ctx }) => getOwnedTeamWheels(ctx.user.id)),
  }),

  // ─── Wheels ─────────────────────────────────────────────────────────────────

  wheels: router({
    // Give a wheel to one of its members — the owner only, and only to someone
    // already on it. How a team keeps its wheel when the owner deletes their account.
    transferOwnership: protectedProcedure
      .input(z.object({ wheelId: z.number(), toUserId: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.wheelId);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        if (wheel.ownerId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN" });
        const ok = await transferWheelOwnership(input.wheelId, ctx.user.id, input.toUserId);
        if (!ok) throw new TRPCError({ code: "BAD_REQUEST", message: "That person isn't on this wheel." });
        return { success: true };
      }),

    list: protectedProcedure.query(async ({ ctx }) => {
      return getUserWheels(ctx.user.id);
    }),

    /**
     * Everything the app needs on entry, in ONE round trip.
     *
     * The old sequence was three serial hops: auth.me → wheels.list → (wheels.get
     * + restaurants.list + tags + ratings). The middle hop existed only to decide
     * *which* wheel to open — but the server already knows the user's
     * defaultWheelId, so it can resolve the target and return that wheel's data in
     * the same response. The client seeds its per-query caches from this, so every
     * existing consumer (WheelSelector, RestaurantTab, HistoryTab) reads warm data
     * instead of re-fetching.
     *
     * Deliberately forgiving: an unknown/forbidden `wheelId` returns `wheel: null`
     * rather than throwing, so the normal wheels.get path still runs and produces
     * the existing "that wheel isn't available anymore" eject. Realtime state
     * (session/presence/latest spin) is NOT here — it's polled separately.
     */
    bootstrap: publicProcedure
      .input(z.object({ wheelId: z.number().nullable().optional() }))
      .query(async ({ ctx, input }) => {
        // Public (not protected) on purpose: it returns `user` and can therefore
        // be issued in the SAME tick as auth.me, so httpBatchLink coalesces both
        // into ONE http request instead of the client waiting for auth to resolve
        // before asking for its data. An anonymous visitor gets user: null rather
        // than an UNAUTHORIZED throw, which would trip the global
        // redirect-to-login handler and send them to Google instead of the
        // landing page. Authorization is unchanged: we only ever read wheels this
        // user is a member of.
        const user = ctx.user;
        if (!user) {
          return { user: null, wheels: [], wheelId: null, wheel: null, restaurants: [], tags: [], ratings: [], today: [] };
        }
        // The wheel list and the wheel itself used to be two SEQUENTIAL reads,
        // because picking the target needs the list. But the target is
        // predictable from the request alone (URL wheel → starred default), so
        // read that wheel speculatively alongside the list. A hit saves a whole
        // round trip on the entry path; a miss costs one cheap single-row read
        // that we throw away. `speculativeWheelId` is only ever a prefetch hint —
        // authorization still comes from `resolveBootstrapWheelId` over the
        // user's real membership list below.
        const guessedWheelId = speculativeWheelId(input.wheelId, user.defaultWheelId);
        const [wheels, guessedWheel] = await Promise.all([
          getUserWheels(user.id),
          guessedWheelId == null ? undefined : getWheelById(guessedWheelId),
        ]);
        // Requested (if visible to them) → starred default → first wheel.
        const wheelId = resolveBootstrapWheelId(
          wheels.map((w) => w.id),
          input.wheelId,
          user.defaultWheelId,
        );

        if (wheelId == null) {
          return { user, wheels, wheelId: null, wheel: null, restaurants: [], tags: [], ratings: [], today: [] };
        }

        // Only reuse the speculative row when it is the wheel we actually
        // resolved; otherwise the guess named something this user can't see and
        // we fall back to the ordinary read.
        const wheel = wheelId === guessedWheelId ? guessedWheel : await getWheelById(wheelId);
        if (!wheel) {
          return { user, wheels, wheelId, wheel: null, restaurants: [], tags: [], ratings: [], today: [] };
        }

        // All seven reads are independent once we have the wheel — run them together
        // rather than paying a serial DB round trip each.
        const now = new Date();
        const [members, owner, rests, tagRows, ratingRows, exclusions, todayRows] = await Promise.all([
          getWheelMembers(wheelId),
          getUserById(wheel.ownerId),
          getRestaurantsByWheel(wheelId),
          getTagsForWheel(wheelId),
          getWheelRatingRows(wheelId),
          getExclusions(wheelId, wheel.exclusionDays),
          getSpinsSince(wheelId, startOfTaipeiDay(now)),
        ]);
        // Same shape as restaurants.list — the client seeds that cache with it.
        const restaurants = rests.map((r) => ({
          ...r,
          isExcluded: exclusions.has(r.id),
          excludedUntil: exclusions.get(r.id) ?? null,
          ...hoursView(r.openHours, r.utcOffsetMinutes, r.walkSeconds, now),
        }));

        return {
          user,
          wheels,
          wheelId,
          wheel: { ...wheel, members, owner },
          restaurants,
          tags: tagRows,
          ratings: summarizeRatings(ratingRows, user.id),
          // Whether lunch is already decided decides what the Wheel tab IS, so it
          // has to arrive with the entry payload — a second request would show a
          // wheel asking to be spun and then take it away.
          today: todayView(todayRows, now, user.id).today,
        };
      }),

    // ── Guest (no sign-in) reads ──────────────────────────────────────────────
    // Public-safe wheel for the /w/:id guest view. Only public wheels resolve;
    // anything else is NOT_FOUND (a once-public wheel that went private reads the
    // same — the client shows a graceful "not available" state). Output is shaped
    // through `toPublicWheel` so no owner/member PII can leak.
    // Superseded by publicBootstrap below for the /w/:id page itself; kept as the
    // single-wheel read for callers that already have the restaurants.
    getPublic: publicProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input }) => {
        const wheel = await getWheelById(input.id);
        if (!wheel || !wheel.isPublic) throw new TRPCError({ code: "NOT_FOUND" });
        return toPublicWheel(wheel);
      }),

    // One-hop guest entry for /w/:id, and what that page now uses. It used to
    // issue getPublic and then, only once that resolved, restaurants.listPublic
    // — two SERIAL round trips across a cold serverless function, for a visitor
    // with no cookie, no warm lambda and nothing cached. A shared link is the
    // front door for everyone who has not signed up yet, so it gets the same
    // treatment the signed-in entry gets from `bootstrap`: one request, both
    // reads issued together.
    //
    // The restaurant read is speculative — it runs before we know the wheel is
    // public, and is thrown away if it isn't. Same trade as `speculativeWheelId`
    // above: a cheap read we may discard, to avoid a serial hop. Authorization
    // is unchanged, because nothing is returned unless `isPublic` holds, and
    // both payloads still go through the toPublic* shapers that keep owner and
    // member PII out of a guest response.
    publicBootstrap: publicProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input }) => {
        const [wheel, rests] = await Promise.all([
          getWheelById(input.id),
          getRestaurantsByWheel(input.id),
        ]);
        if (!wheel || !wheel.isPublic) throw new TRPCError({ code: "NOT_FOUND" });
        return { wheel: toPublicWheel(wheel), restaurants: rests.map(toPublicRestaurant) };
      }),

    // Popular public wheels for the landing "try without signing in" section,
    // ranked by spin count. No PII; just id/name/counts.
    listPublic: publicProcedure
      .input(z.object({ limit: z.number().int().min(1).max(24).default(8) }))
      .query(async ({ input }) => getPopularPublicWheels(input.limit)),

    get: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.id);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        const isMember = await isWheelMember(input.id, ctx.user.id);
        if (!isMember && !wheel.isPublic) throw new TRPCError({ code: "FORBIDDEN" });
        const members = await getWheelMembers(input.id);
        const owner = await getUserById(wheel.ownerId);
        return { ...wheel, members, owner };
      }),

    // One consolidated poll for a shared wheel's fast-changing state: the live
    // member roster, the current round (veto/vote/dietary), and the latest spin.
    // Replaced three separate 3s polls (wheels.get-for-members, session.state,
    // spins.latest — all three since deleted, no client had kept using them)
    // with a single membership check + one round-trip — the main
    // serverless-cost lever on an active shared wheel. The three reads run
    // concurrently. Presence stays its own (slower, write-bearing) heartbeat.
    realtime: protectedProcedure
      .input(z.object({ wheelId: z.number() }))
      .query(async ({ ctx, input }) => {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        // Today's spins replace what used to be a separate latest-spin read: the
        // same one query gives the today card and the teammate-spin toast, so
        // this 3s poll carries the card without a query more (failure mode 61).
        // The "I don't eat" of everyone here today rides the same wave, so the
        // viewer's wheel drops what the spin will drop, and the panel can say
        // whose setting it was.
        const now = new Date();
        const [members, marks, spinsToday, dietary] = await Promise.all([
          getWheelMembers(input.wheelId),
          getRoundMarks(input.wheelId),
          getSpinsSince(input.wheelId, startOfTaipeiDay(now)),
          getPresentDietary(input.wheelId, startOfTaipeiDay(now), ctx.user.id),
        ]);
        const session = {
          ...buildSessionState(marks, now),
          dietary: dietaryForPresent(dietary.prefs, dietary.presentUserIds, ctx.user.id),
        };
        return { members, session, ...todayView(spinsToday, now, ctx.user.id) };
      }),

    create: protectedProcedure
      .input(z.object({
        name: z.string().min(1).max(128),
        isShared: z.boolean(),
        isPublic: z.boolean(),
        exclusionDays: z.number().int().min(0).max(30).default(3),
        fairnessMode: z.boolean().default(false),
        rotateCuisines: z.boolean().default(false),
      }))
      .mutation(async ({ ctx, input }) => {
        const inviteToken = input.isShared ? nanoid(16) : undefined;
        const id = await createWheel(ctx.user.id, input.name, input.isShared, input.isPublic, inviteToken, input.exclusionDays, input.fairnessMode, input.rotateCuisines);
        return { id, inviteToken };
      }),

    /**
     * First-run: build a wheel out of places the user just picked from a nearby
     * search, in ONE request.
     *
     * The old first-run path was `wheels.create` (behind a seven-field dialog)
     * and then one `places.addNearby` per spot — a request each, on the cold
     * entry path, before the user had seen the product do anything. Everything
     * that dialog asked for is a tuning knob a first-timer has no basis to
     * answer and can change later in wheel settings, so this takes none of it:
     * the wheel is private, non-shared, and named after the neighbourhood the
     * places are in. Zero typed characters.
     *
     * `name` is accepted so a later caller (or a rename-during-onboarding) can
     * override the inferred one, but onboarding itself never sends it.
     */
    createFromNearby: protectedProcedure
      .input(
        z.object({
          // Capped at the wheel's own segment ceiling — more than this can't be
          // rendered as a spinnable wheel anyway (shared/nearby).
          // The 1..MAX_SEGMENTS bound applies to places + extraNames together
          // (checked below): someone may keep only what they typed on the
          // landing page and untick every nearby place.
          places: z.array(nearbyPlaceSchema).max(MAX_SEGMENTS),
          name: z.string().min(1).max(128).optional(),
          // Places the visitor typed into the landing-page demo before signing
          // in (shared/demoDraft). Plain names: no placeId, no location.
          extraNames: z.array(z.string().trim().min(1).max(64)).max(MAX_SEGMENTS).optional(),
          // The first run's language, for the one string it names on the
          // user's behalf. Absent = English, the name this always had.
          language: z.enum(["zh-TW", "en"]).optional(),
          // The point the user searched from, when they picked a place (their
          // office) rather than using raw geolocation. Persisted as the wheel's
          // distance origin so walking times work immediately and the office is
          // already filled in under wheel settings — the same thing they just
          // told us, not a second setup step.
          origin: z
            .object({
              lat: z.number().min(-90).max(90),
              lng: z.number().min(-180).max(180),
              label: z.string().min(1).max(64),
            })
            .nullable()
            .optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const extras = mergeExtraNames(
          input.extraNames ?? [],
          input.places.map((p) => p.name),
        );
        const total = input.places.length + extras.length;
        if (total < 1 || total > MAX_SEGMENTS) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `A wheel needs 1 to ${MAX_SEGMENTS} places.`,
          });
        }
        const name =
          input.name?.trim() ||
          wheelNameForArea(
            deriveAreaName(input.places.map((p) => p.address)),
            input.language,
          );
        const id = await createWheel(ctx.user.id, name, false, false);
        // Origin first: addNearbyPlaces computes distances for the batch, and it
        // can only do that once the wheel actually has an origin to measure from.
        if (input.origin) {
          await setWheelOrigin(id, {
            distanceEnabled: true,
            originLat: input.origin.lat,
            originLng: input.origin.lng,
            originLabel: input.origin.label,
          });
        }
        const { added, duplicates } = await addNearbyPlaces(id, ctx.user.id, input.places);
        const addedExtra = await addRestaurants(id, ctx.user.id, extras);
        return { id, name, added: added + addedExtra, duplicates };
      }),

    /**
     * Duplicate a wheel — "same restaurants, different team".
     *
     * Copies rows directly rather than round-tripping the export JSON, which is
     * lossy: that format carries only names, notes and tag names, so a wheel
     * built from nearby search would come back without place ids, coordinates,
     * map links or opening hours. Those would then have to be re-fetched from
     * Google one Place Details call per restaurant, for data we already hold.
     *
     * Carried over: restaurants (including their provider identity and cached
     * hours), their tags, the spin rules, and the office/distance origin.
     * Deliberately NOT carried: members (the new team invites its own), ratings
     * (a different team's opinions), and above all spin history — copying that
     * would start the new wheel with restaurants already excluded.
     *
     * Any member can copy a wheel they can see; the copy is owned by whoever
     * made it, and is private and unshared regardless of the source's settings.
     */
    copy: protectedProcedure
      .input(z.object({ id: z.number(), name: z.string().min(1).max(128).optional() }))
      .mutation(async ({ ctx, input }) => {
        const source = await getWheelById(input.id);
        if (!source) throw new TRPCError({ code: "NOT_FOUND" });
        const isMember = await isWheelMember(input.id, ctx.user.id);
        if (!isMember && !source.isPublic) throw new TRPCError({ code: "FORBIDDEN" });

        // varchar(128): a repeatedly-copied name must not overflow the column.
        const name = (input.name?.trim() || `${source.name} (copy)`).slice(0, 128);
        const newId = await createWheel(
          ctx.user.id,
          name,
          false,
          false,
          undefined,
          source.exclusionDays,
          source.fairnessMode,
          source.rotateCuisines,
        );
        const sameOrigin = source.distanceEnabled && source.originLat != null && source.originLng != null;
        if (sameOrigin) {
          await setWheelOrigin(newId, {
            distanceEnabled: true,
            originLat: Number(source.originLat),
            originLng: Number(source.originLng),
            originLabel: source.originLabel ?? "Office",
          });
        }
        // Provenance, written after the insert rather than as a ninth positional
        // argument to createWheel. It is what lets the source's owner see that
        // their wheel was worth copying, and it is deliberately NOT a foreign
        // key — nothing in this schema is — so deleting either wheel leaves the
        // other intact and the count simply stops finding it.
        await updateWheel(newId, { sourceWheelId: input.id, votingEnabled: source.votingEnabled });
        const copied = await copyWheelRestaurants(input.id, newId, ctx.user.id, { copyWalkSeconds: sameOrigin });
        return { id: newId, name, restaurants: copied };
      }),

    // "12 teams started from this wheel" — social proof for the owner, and the
    // cheapest possible answer to it: one indexed COUNT, on its own query so the
    // wheel's hot reads never pay for it. Same visibility rule as wheels.get, so
    // the share panel can show it without a surprise FORBIDDEN.
    copyCount: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.id);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        const isMember = await isWheelMember(input.id, ctx.user.id);
        if (!isMember && !wheel.isPublic) throw new TRPCError({ code: "FORBIDDEN" });
        return { count: await getWheelCopyCount(input.id) };
      }),

    update: protectedProcedure
      .input(z.object({
        id: z.number(),
        name: z.string().min(1).max(128).optional(),
        isPublic: z.boolean().optional(),
        isShared: z.boolean().optional(),
        exclusionDays: z.number().int().min(0).max(30).optional(),
        fairnessMode: z.boolean().optional(),
        rotateCuisines: z.boolean().optional(),
        votingEnabled: z.boolean().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.id);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        if (wheel.ownerId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN" });
        // Turning sharing on for the first time needs an invite token, same as at
        // creation — generate one now so the client can offer it immediately
        // (an INVITE LINK dialog right after save) with no separate "Generate"
        // click or refetch round-trip required.
        const newInviteToken = input.isShared && !wheel.isShared && !wheel.inviteToken ? nanoid(16) : undefined;
        await updateWheel(input.id, {
          name: input.name,
          isPublic: input.isPublic,
          isShared: input.isShared,
          inviteToken: newInviteToken,
          exclusionDays: input.exclusionDays,
          fairnessMode: input.fairnessMode,
          rotateCuisines: input.rotateCuisines,
          votingEnabled: input.votingEnabled,
        });
        // Resolved token after this update: freshly generated, or whatever the
        // wheel already had (covers re-enabling sharing that still has an old
        // link). Null if this wheel isn't shared.
        return { success: true, inviteToken: newInviteToken ?? wheel.inviteToken ?? null };
      }),

    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.id);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        if (wheel.ownerId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN" });
        await deleteWheel(input.id);
        return { success: true };
      }),

    /**
     * Leave a wheel you joined.
     *
     * Not available to the owner: there is no ownership transfer in this app, so
     * an owner who left would strand every teammate on a wheel nobody can
     * administer. They delete it instead, which is the adjacent item in the same
     * menu.
     */
    leave: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.id);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        if (wheel.ownerId === ctx.user.id) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "You own this wheel — delete it instead of leaving",
          });
        }
        const left = await leaveWheel(input.id, ctx.user.id);
        if (!left) throw new TRPCError({ code: "FORBIDDEN" });
        return { success: true };
      }),

    regenerateInvite: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.id);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        if (wheel.ownerId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN" });
        const inviteToken = nanoid(16);
        await updateWheel(input.id, { inviteToken });
        return { inviteToken };
      }),

    join: protectedProcedure
      .input(z.object({ token: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const wheel = await getWheelByInviteToken(input.token);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND", message: "Invalid invite link" });
        if (!wheel.isShared) throw new TRPCError({ code: "FORBIDDEN", message: "This wheel is not shared" });
        await addWheelMember(wheel.id, ctx.user.id);
        // Diagnostic for the "joined but I land on my own wheel" report: shows
        // the exact wheel the token resolved to and whether the joiner is in
        // fact the owner (in which case "join" is a no-op — a common
        // testing-with-one-account artifact).
        console.log(`[join] user ${ctx.user.id} joined wheel ${wheel.id} ("${wheel.name}"), owner=${wheel.ownerId}, self=${wheel.ownerId === ctx.user.id}`);
        return { wheelId: wheel.id, wheelName: wheel.name };
      }),

    // Wheel auto-opened on entry. Pass null to unset (falls back to the first
    // wheel again). Membership-gated so you can't default to a wheel you can't
    // actually open.
    setDefault: protectedProcedure
      .input(z.object({ wheelId: z.number().nullable() }))
      .mutation(async ({ ctx, input }) => {
        if (input.wheelId !== null) {
          const isMember = await isWheelMember(input.wheelId, ctx.user.id);
          if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        }
        await setUserDefaultWheel(ctx.user.id, input.wheelId);
        return { success: true };
      }),

    // Distance mode: one shared origin per wheel (owner-only — it's a wheel
    // setting, same gate as `update`). Turning it on requires coordinates in
    // this call or already stored on the wheel; the client resolves a pasted
    // Maps link or geolocation into lat/lng before calling this. Saving a new
    // origin recomputes every restaurant's walking time immediately so the
    // owner sees results without a separate step.
    setDistanceOrigin: protectedProcedure
      .input(z.object({
        id: z.number(),
        enabled: z.boolean(),
        originLat: z.number().min(-90).max(90).nullable().optional(),
        originLng: z.number().min(-180).max(180).nullable().optional(),
        originLabel: z.string().min(1).max(64).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.id);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        if (wheel.ownerId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN" });

        const lat = input.originLat !== undefined ? input.originLat : wheel.originLat != null ? Number(wheel.originLat) : null;
        const lng = input.originLng !== undefined ? input.originLng : wheel.originLng != null ? Number(wheel.originLng) : null;
        if (input.enabled && (lat == null || lng == null)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Set an origin location first." });
        }

        await setWheelOrigin(input.id, {
          distanceEnabled: input.enabled,
          originLat: lat,
          originLng: lng,
          originLabel: input.originLabel ?? wheel.originLabel ?? "Office",
        });

        const result = input.enabled
          ? await recomputeWheelDistances(input.id)
          : { computed: 0, unlocatable: 0, matrixFailed: false };
        return { success: true, ...result };
      }),

    // Manual re-run for the "Recompute" button — same computation as saving a
    // new origin, without changing it. Any member can trigger it (read-only
    // with respect to wheel settings; it only refreshes restaurant rows).
    recomputeDistances: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.id);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        const isMember = await isWheelMember(input.id, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        if (!wheel.distanceEnabled) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Distance mode isn't on for this wheel." });
        }
        const result = await recomputeWheelDistances(input.id);
        return { success: true, ...result };
      }),
  }),

  // ─── Tags ────────────────────────────────────────────────────────────────────

  tags: router({
    list: protectedProcedure
      .input(z.object({ wheelId: z.number() }))
      .query(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.wheelId);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember && !wheel.isPublic) throw new TRPCError({ code: "FORBIDDEN" });
        return getTagsForWheel(input.wheelId);
      }),

    createCustom: protectedProcedure
      .input(z.object({
        name: z.string().min(1).max(64),
        wheelId: z.number(),
        category: z.enum(["cuisine", "food_type", "custom"]).default("custom"),
      }))
      .mutation(async ({ ctx, input }) => {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        const id = await createCustomTag(input.name, ctx.user.id, input.wheelId, input.category);
        return { id };
      }),
  }),

  // ─── Restaurants ─────────────────────────────────────────────────────────────

  restaurants: router({
    list: protectedProcedure
      .input(z.object({ wheelId: z.number() }))
      .query(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.wheelId);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember && !wheel.isPublic) throw new TRPCError({ code: "FORBIDDEN" });
        const rests = await getRestaurantsByWheel(input.wheelId);
        const exclusions = await getExclusions(input.wheelId, wheel.exclusionDays);
        const now = new Date();
        // Computed server-side so every client agrees on "open now" — and so the
        // wheel the user sees matches what spins.create will actually allow.
        return rests.map((r) => ({
          ...r,
          isExcluded: exclusions.has(r.id),
          excludedUntil: exclusions.get(r.id) ?? null,
          ...hoursView(r.openHours, r.utcOffsetMinutes, r.walkSeconds, now),
        }));
      }),

    // The restaurant half of a public wheel (guests spin everything — no exclusion
    // state), public-safe fields only. The /w/:id page reads both halves through
    // wheels.publicBootstrap in one hop; this stays for callers that want just
    // the list.
    listPublic: publicProcedure
      .input(z.object({ wheelId: z.number() }))
      .query(async ({ input }) => {
        const wheel = await getWheelById(input.wheelId);
        if (!wheel || !wheel.isPublic) throw new TRPCError({ code: "NOT_FOUND" });
        const rests = await getRestaurantsByWheel(input.wheelId);
        return rests.map(toPublicRestaurant);
      }),

    add: protectedProcedure
      .input(z.object({
        wheelId: z.number(),
        name: z.string().min(1).max(128),
        notes: z.string().max(500).nullable(),
        tagIds: z.array(z.number()),
        mapUrl: placeLinkSchema,
        // When the name came from "Look up" on a pasted Maps link, the client
        // passes the resolved place id through. Storing it is what lets opening
        // hours (and later detail refreshes) work for hand-added restaurants —
        // without it every such row looked like a name-only entry.
        placeId: z.string().max(256).nullable().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.wheelId);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        const id = await addRestaurant(
          input.wheelId,
          ctx.user.id,
          input.name,
          input.notes,
          input.tagIds,
          input.mapUrl ?? null,
          input.placeId
            ? { placeId: input.placeId, lat: null, lng: null, address: null, priceLevel: null, cuisine: null }
            : null,
        );
        // Best-effort: distance mode auto-computes a walk time for anything
        // it can locate. No-ops immediately if the wheel doesn't have it on.
        try {
          await maybeComputeOneDistance(input.wheelId, id);
        } catch {
          // adding the restaurant still succeeded; distance is a courtesy
        }
        // Opening hours, same best-effort contract (never throws).
        await maybeFetchOneRestaurantHours(id, input.placeId ?? null, { withRating: true });
        return { id };
      }),

    addBulk: protectedProcedure
      .input(z.object({ wheelId: z.number(), text: z.string().max(10000) }))
      .mutation(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.wheelId);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        const existing = await getRestaurantsByWheel(input.wheelId);
        const { names, skipped } = parseRestaurantList(input.text, existing.map((r) => r.name));
        const added = await addRestaurants(input.wheelId, ctx.user.id, names);
        return { added, skipped };
      }),

    update: protectedProcedure
      .input(z.object({ id: z.number(), name: z.string().min(1).max(128), notes: z.string().max(500).nullable(), tagIds: z.array(z.number()), mapUrl: placeLinkSchema }))
      .mutation(async ({ ctx, input }) => {
        const restaurant = await getRestaurantById(input.id);
        if (!restaurant) throw new TRPCError({ code: "NOT_FOUND" });
        const wheel = await getWheelById(restaurant.wheelId);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        // Any member can edit a restaurant's details (name/notes/tags/link).
        // Deleting stays owner-only (see restaurants.delete).
        const isMember = await isWheelMember(restaurant.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN", message: "Only wheel members can edit restaurants" });
        await updateRestaurant(input.id, input.name, input.notes, input.tagIds, input.mapUrl ?? null);
        return { success: true };
      }),

    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const restaurant = await getRestaurantById(input.id);
        if (!restaurant) throw new TRPCError({ code: "NOT_FOUND" });
        const wheel = await getWheelById(restaurant.wheelId);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        if (wheel.ownerId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN", message: "Only the wheel creator can delete restaurants" });
        await deleteRestaurant(input.id);
        return { success: true };
      }),

    // Refresh cached opening hours for this wheel's provider-sourced places.
    // Member-gated. Reports providerFailed separately so a misconfigured Places
    // key surfaces as an error instead of a silent "nothing happened".
    refreshHours: protectedProcedure
      .input(z.object({ wheelId: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        if (!isPlacesConfigured()) return { updated: 0, providerFailed: false, configured: false };
        const res = await refreshWheelHours(input.wheelId);
        return { ...res, configured: true };
      }),

    // ── Ratings (1–5 stars per member per place) ──────────────────────────────
    // Any member rates any place on the wheel; re-rating overwrites their star.
    rate: protectedProcedure
      .input(z.object({ wheelId: z.number(), restaurantId: z.number(), stars: z.number().int().min(1).max(5) }))
      .mutation(async ({ ctx, input }) => {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        const restaurant = await getRestaurantById(input.restaurantId);
        if (!restaurant || restaurant.wheelId !== input.wheelId) throw new TRPCError({ code: "NOT_FOUND" });
        await upsertRestaurantRating(input.restaurantId, ctx.user.id, clampStars(input.stars));
        return { success: true };
      }),

    // Per-restaurant rollup for the wheel: team average + count + the caller's
    // own star. Aggregated by the pure shared/restaurantRating helper.
    ratings: protectedProcedure
      .input(z.object({ wheelId: z.number() }))
      .query(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.wheelId);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember && !wheel.isPublic) throw new TRPCError({ code: "FORBIDDEN" });
        const rows = await getWheelRatingRows(input.wheelId);
        return summarizeRatings(rows, ctx.user.id);
      }),
  }),

  // ─── Places (located wheel) ───────────────────────────────────────────────────

  places: router({
    // Nearby restaurant search for the "located wheel". Given the caller's
    // coordinates, ask the place provider for nearby restaurants, map each row
    // to the domain shape (`shared/placeMapping`), and rank it (`shared/nearby`)
    // — chain de-dup, walk-time order, soft filters, low-density flag. Read-only:
    // it proposes places the client can add; nothing is written here, and the
    // server still owns the eventual spin. Modelled as a mutation because it is
    // an on-demand action driven by a location the client just captured.
    searchNearby: protectedProcedure
      .input(
        z.object({
          // Null/absent = searching before a wheel exists, which is how
          // first-run works: pick the places, THEN the wheel gets built out of
          // them. Without a wheel there's nothing to be a member of and nothing
          // to mark as already-added; with one, both apply exactly as before.
          wheelId: z.number().nullable().optional(),
          lat: z.number().min(-90).max(90),
          lng: z.number().min(-180).max(180),
          radius: z.number().int().min(100).max(5000).optional(),
          keyword: z.string().max(120).optional(),
          // Absent = prominence, which is what ADD NEARBY and the name search
          // have always sent. First-run asks for distance (BACKLOG.md 1a);
          // distance takes no radius, so `radius` is ignored with it.
          rankBy: z.enum(["prominence", "distance"]).optional(),
          // How many ranked places to return. Absent = one wheel's worth
          // (MAX_SEGMENTS). First-run asks for the whole page (CANDIDATE_POOL)
          // so it can filter on the client without another request (1b/1c).
          limit: z.number().int().min(1).max(CANDIDATE_POOL).optional(),
          // `nextPageToken` from a previous response: the next 20 of the same
          // search, i.e. the next ring out when ranked by distance.
          pageToken: z.string().min(1).max(2048).optional(),
          // Names and addresses in this language. Absent = zh-TW (see
          // shared/nearbyQuery), which is also what the ADD NEARBY dialog and
          // the name search get until they pass the UI language themselves.
          language: z.enum(["zh-TW", "en"]).optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        if (input.wheelId != null) {
          const isMember = await isWheelMember(input.wheelId, ctx.user.id);
          if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        }
        if (!isPlacesConfigured()) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Nearby search isn't configured on this server.",
          });
        }

        const rankBy = input.rankBy ?? "prominence";
        const radius = rankBy === "distance" ? null : input.radius ?? DEFAULT_RADIUS_M;
        let res: Awaited<ReturnType<typeof searchNearbyRestaurants>>;
        try {
          res = await searchNearbyRestaurants({
            lat: input.lat,
            lng: input.lng,
            rankBy,
            radius,
            keyword: input.keyword,
            pageToken: input.pageToken,
            language: input.language,
          });
        } catch {
          throw new TRPCError({
            code: "BAD_GATEWAY",
            message: "Couldn't reach the place provider. Try again in a moment.",
          });
        }
        // Google answers HTTP 200 for quota walls and key problems alike — the
        // real outcome is in `status`. This used to surface as a flat
        // "Place provider error: OVER_QUERY_LIMIT", which reads to a user like
        // a bug and tells an operator nothing about the bill.
        const failure = classifyPlacesStatus(res.status, res.error_message);
        if (failure) {
          if (failure.quota) {
            console.error(`[places] QUOTA EXHAUSTED on searchNearby (status=${res.status})`);
          }
          throw new TRPCError({ code: failure.code, message: failure.message });
        }

        const origin = { lat: input.lat, lng: input.lng };
        // A permanently closed place can never be lunch, for any caller — the
        // one candidate rule that is not restorable, so it is applied here.
        const mapped = mapProviderResults(res.results ?? [], origin).filter(isCandidate);
        const ranked = rankNearby(mapped, {}, { maxSegments: input.limit });

        // Refine the ranked segments (≤20 → one Distance Matrix request) with
        // real walking times; re-ranked nearest-first on merge. Strictly
        // optional — any failure (API disabled, quota, network) keeps the
        // haversine estimates and each place says which one it carries.
        let segments = mergeWalkTimes(ranked.segments, []);
        try {
          const elements = await walkingMatrix(origin, routableCoords(ranked.segments));
          segments = mergeWalkTimes(ranked.segments, elements);
        } catch {
          // estimates stand
        }

        const existing =
          input.wheelId == null ? new Set<string>() : await getWheelPlaceIds(input.wheelId);
        const places = segments.map((p) => ({
          placeId: p.placeId,
          name: p.name,
          walkMinutes: p.walkMinutes,
          walkSource: p.walkSource,
          distanceMeters: p.distanceMeters ?? null,
          cuisine: p.cuisine,
          priceLevel: p.priceLevel,
          open: p.open ?? null,
          temporarilyClosed: p.temporarilyClosed,
          lat: p.lat,
          lng: p.lng,
          address: p.address,
          rating: p.rating,
          ratingCount: p.ratingCount,
          alreadyAdded: existing.has(p.placeId),
        }));
        return {
          places,
          chainsGrouped: ranked.chainsGrouped,
          lowDensity: ranked.lowDensity,
          radius,
          nextPageToken: res.next_page_token ?? null,
        };
      }),

    // Persist a chosen nearby place onto the wheel as a provider-sourced
    // restaurant. De-duplicated by placeId so the same physical spot can't be
    // added twice. Reuses `restaurants.add`'s ownership model (any member adds).
    addNearby: protectedProcedure
      .input(
        z.object({
          wheelId: z.number(),
          place: nearbyPlaceSchema,
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.wheelId);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });

        const existing = await getWheelPlaceIds(input.wheelId);
        if (existing.has(input.place.placeId)) {
          return { id: null, duplicate: true as const };
        }
        // Auto-link the provider cuisine to an EXISTING cuisine/food_type tag
        // (never invents one — the 0009 seed catalog carries the labels
        // placeMapping emits). The matched tag becomes the primary tag, so the
        // place gets its wheel-segment color and joins cuisine rotation.
        const wheelTags = await getTagsForWheel(input.wheelId);
        const cuisineTag = matchCuisineTag(input.place.cuisine ?? guessCuisine(input.place.name), wheelTags);
        const id = await addRestaurant(
          input.wheelId,
          ctx.user.id,
          input.place.name,
          null,
          cuisineTag ? [cuisineTag.id] : [],
          input.place.mapUrl ?? null,
          {
            placeId: input.place.placeId,
            lat: input.place.lat,
            lng: input.place.lng,
            address: input.place.address,
            priceLevel: input.place.priceLevel,
            cuisine: input.place.cuisine,
            rating: input.place.rating ?? null,
            ratingCount: input.place.ratingCount ?? null,
          },
        );
        // Best-effort: this restaurant already has provider coordinates, so
        // this is a cheap "ready" lookup when distance mode is on; a no-op
        // otherwise.
        try {
          await maybeComputeOneDistance(input.wheelId, id);
        } catch {
          // adding the restaurant still succeeded; distance is a courtesy
        }
        // Same contract for opening hours: a provider place has a placeId, so
        // fetch its weekly hours now. Never throws (see server/openHours.ts).
        await maybeFetchOneRestaurantHours(id, input.place.placeId, { withRating: input.place.rating == null });
        return { id, duplicate: false as const, taggedAs: cuisineTag?.name ?? null };
      }),

    // Batch of the above. The dialog lets you tick several spots and add them
    // together, which used to be one mutation — and one cold round trip — per
    // row. Same de-dup, tagging and enrichment contract as addNearby; see
    // `addNearbyPlaces`.
    addNearbyBulk: protectedProcedure
      .input(
        z.object({
          wheelId: z.number(),
          places: z.array(nearbyPlaceSchema).min(1).max(MAX_SEGMENTS),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.wheelId);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        const { added, duplicates } = await addNearbyPlaces(
          input.wheelId,
          ctx.user.id,
          input.places,
        );
        return { added, duplicates };
      }),

    /**
     * Free-text place lookup for "where am I eating from" — an office, a
     * station, a landmark. Not a restaurant search: it backs the location
     * picker's "search for a place" mode, which exists because browser
     * geolocation is refused or unavailable often enough that it can't be the
     * only way to say where you are.
     *
     * Public-safe but sign-in gated, and unauthenticated by wheel on purpose:
     * first-run uses it BEFORE any wheel exists. Costs one Places Text Search
     * per call and only ever runs on an explicit press.
     */
    searchPlaces: protectedProcedure
      .input(
        z.object({
          query: z.string().min(1).max(200),
          // Optional bias toward a known position, when we have one.
          lat: z.number().min(-90).max(90).nullable().optional(),
          lng: z.number().min(-180).max(180).nullable().optional(),
          language: z.enum(["zh-TW", "en"]).optional(),
        }),
      )
      .mutation(async ({ input }) => {
        if (!isPlacesConfigured()) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Place search isn't configured on this server.",
          });
        }
        let res: Awaited<ReturnType<typeof searchPlacesByText>>;
        try {
          const bias = input.lat != null && input.lng != null ? { lat: input.lat, lng: input.lng } : null;
          res = await searchPlacesByText(input.query, bias, input.language);
        } catch {
          throw new TRPCError({
            code: "BAD_GATEWAY",
            message: "Couldn't reach the place provider. Try again in a moment.",
          });
        }
        const failure = classifyPlacesStatus(res.status, res.errorMessage);
        if (failure) {
          if (failure.quota) {
            console.error(`[places] QUOTA EXHAUSTED on searchPlaces (status=${res.status})`);
          }
          throw new TRPCError({ code: failure.code, message: failure.message });
        }
        // Cap the list: this is a disambiguation aid, not a directory.
        return { places: res.candidates.slice(0, 8) };
      }),

    // Resolve a pasted Google Maps link into a nameable place (Place Details /
    // Find Place, expanding short links). Read-only proposal — the client
    // prefills the add form and the user confirms; the write still goes through
    // restaurants.add. Member-gated; degrades like searchNearby when unconfigured.
    resolveLink: protectedProcedure
      .input(
        z.object({
          // Nullable for the same reason as searchNearby: the location picker
          // resolves links during first run, before any wheel exists. With a
          // wheel, the membership check is unchanged.
          wheelId: z.number().nullable().optional(),
          url: z.string().min(1).max(2048),
          language: z.enum(["zh-TW", "en"]).optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        if (input.wheelId != null) {
          const isMember = await isWheelMember(input.wheelId, ctx.user.id);
          if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        }
        if (!isPlacesConfigured()) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Place lookup isn't configured on this server.",
          });
        }
        let place;
        try {
          place = await resolvePlaceLink(input.url, input.language);
        } catch {
          throw new TRPCError({
            code: "BAD_GATEWAY",
            message: "Couldn't reach the place provider. Try again in a moment.",
          });
        }
        if (!place) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Couldn't find a place in that link. Paste a Google Maps place link.",
          });
        }
        return { place };
      }),
  }),

  // ─── Spins ───────────────────────────────────────────────────────────────────

  spins: router({
    // What each place weighs before today's votes, and why, for the "This round"
    // panel. Every place on the wheel: which of them are in play, and the votes,
    // change under the panel while it is open, and it works those in itself
    // (shared/odds `roundOdds`). Asked for only when the panel opens.
    weights: protectedProcedure
      .input(z.object({ wheelId: z.number() }))
      .query(async ({ ctx, input }) => {
        const [wheel, isMember] = await Promise.all([
          getWheelById(input.wheelId),
          isWheelMember(input.wheelId, ctx.user.id),
        ]);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        const [rests, ratingRows, spinFacts] = await Promise.all([
          getRestaurantsByWheel(input.wheelId),
          getWheelRatingRows(input.wheelId),
          wheel.fairnessMode || wheel.rotateCuisines ? getSpinFacts(input.wheelId) : undefined,
        ]);
        return wheelWeights(wheel, rests, ratingRows, spinFacts, rests.map((r) => r.id), new Date());
      }),

    // Server-authoritative spin: the server picks the winner among the eligible
    // restaurants and records it, so a shared wheel can't be tampered with from
    // the client. The candidate ids are the restaurants currently on the
    // caller's wheel (after their tag filter); the server re-validates them
    // against the wheel and the live exclusion window before choosing.
    create: protectedProcedure
      .input(
        z.object({
          wheelId: z.number(),
          candidateIds: z.array(z.number()).min(1),
          // The caller's own announced decision this spin takes the place of.
          replacesSpinId: z.number().optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        // Three waves, not ten serial hops. Every `await` here is a round trip to
        // a TiDB Serverless cluster from a Vercel function, and this is the one
        // call a user physically waits on: the disc free-spins until the winner
        // comes back, and only then does the fixed 700ms stop begin (SpinWheel,
        // `planLanding`) — so server latency here is not hidden by the
        // animation, it IS added to the length of the spin. The reads were fully serial and all but two of them only ever
        // needed `wheelId`.
        //
        // Wave A authorizes. It stays a wave of its OWN, ahead of every data
        // read, so a non-member's request still touches nothing but the two rows
        // that prove they are a non-member.
        const [wheel, isMember] = await Promise.all([
          getWheelById(input.wheelId),
          isWheelMember(input.wheelId, ctx.user.id),
        ]);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });

        // Wave B: everything the pick needs. The two weighting reads are fetched
        // here rather than inside the branch below because the settings that
        // decide whether they are used are already known — waiting to ask until
        // the branch is reached is what made them a ninth and tenth hop.
        // Fairness and cuisine rotation both read the wheel's spins, and both
        // count only lunches (shared/lunch.ts), so one read serves the two.
        // "I don't eat" is one more read in the SAME wave: whose settings apply
        // (here today, plus the spinner) comes back with the settings, in one
        // query (failure mode 52).
        const now = new Date();
        const [rests, exclusions, roundMarks, ratingRows, spinFacts, dietary] = await Promise.all([
          getRestaurantsByWheel(input.wheelId),
          getExclusions(input.wheelId, wheel.exclusionDays),
          getRoundMarks(input.wheelId),
          getWheelRatingRows(input.wheelId),
          wheel.fairnessMode || wheel.rotateCuisines ? getSpinFacts(input.wheelId) : undefined,
          getPresentDietary(input.wheelId, startOfTaipeiDay(now), ctx.user.id),
        ]);
        const valid = new Set(rests.map((r) => r.id));
        // Server reads the live session itself (anti-tamper): today's vetoes are
        // out, today's votes bias the weighting.
        const session = {
          ...buildSessionState(roundMarks, now),
          dietary: dietaryForPresent(dietary.prefs, dietary.presentUserIds, ctx.user.id),
        };
        const vetoed = new Set(vetoedIds(session));
        // "I don't eat": any restaurant carrying a present person's tag is out.
        const avoidedTags = new Set(excludedDietaryTagIds(session));
        const dietaryBlocked = new Set(
          avoidedTags.size === 0
            ? []
            : rests.filter((r) => r.tags.some((t) => avoidedTags.has(t.id))).map((r) => r.id),
        );
        // Closed right now, or closing before you'd get there with time to eat?
        // Hard filter, decided server-side so a tampered candidate list can't
        // spin one. Unknown hours are spinnable — most wheels have hand-typed
        // places with no provider hours, and dropping those would gut the wheel.
        const closedNow = new Set(
          rests
            .filter((r) => {
              const h = hoursView(r.openHours, r.utcOffsetMinutes, r.walkSeconds, now);
              return h.openStatus === "closed" || h.tooLate;
            })
            .map((r) => r.id),
        );
        const eligible = input.candidateIds.filter(
          (id) =>
            valid.has(id) && !exclusions.has(id) && !vetoed.has(id) &&
            !dietaryBlocked.has(id) && !closedNow.has(id),
        );
        if (eligible.length === 0) {
          // Distinguish "everything is closed" from the generic empty case, or the
          // user just sees an unexplained failure at 3am.
          const blockedOnlyByHours = input.candidateIds.some(
            (id) => valid.has(id) && !exclusions.has(id) && !vetoed.has(id) && !dietaryBlocked.has(id),
          );
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: blockedOnlyByHours
              ? "Every restaurant on this wheel is closed right now."
              : "No eligible restaurants to spin",
          });
        }

        // Fairness, cuisine rotation and the team's stars, then today's votes on
        // top, so a team can still have a low-rated place this once. A plain
        // wheel with no signals weighs every place the same.
        const base = wheelWeights(wheel, rests, ratingRows, spinFacts, eligible, now);
        const restaurantId = pickWeighted(applyVoteWeights(base, voteCounts(session)));
        // Wave C. The spin is persisted; other members pick it up via
        // wheels.realtime. Votes belong to the round that just resolved — clear
        // for the next one. Neither write reads the other, and the caller is
        // still blocked on both, so they go together rather than end to end.
        const [id] = await Promise.all([
          recordSpin(input.wheelId, restaurantId, ctx.user.id),
          clearRoundVotes(input.wheelId),
          input.replacesSpinId == null
            ? undefined
            : releaseAcceptedSpin(input.replacesSpinId, input.wheelId, ctx.user.id),
        ]);
        return { id, restaurantId };
      }),

    history: protectedProcedure
      .input(z.object({ wheelId: z.number() }))
      .query(async ({ ctx, input }) => {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        return getSpinHistory(input.wheelId);
      }),

    // The today card on a personal wheel. Shared wheels get the same rows from
    // wheels.realtime, which they already poll — they never call this.
    today: protectedProcedure
      .input(z.object({ wheelId: z.number() }))
      .query(async ({ ctx, input }) => {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        const now = new Date();
        return todayView(await getSpinsSince(input.wheelId, startOfTaipeiDay(now)), now, ctx.user.id).today;
      }),

    // ACCEPT — "we're eating here". Flips this spin to the full-window exclusion
    // tier and, on a shared wheel, notifies the rest of the team. Idempotent:
    // acceptSpin no-ops (and creates no duplicate notification) if it's already
    // accepted or isn't the caller's own spin.
    accept: protectedProcedure
      .input(z.object({ wheelId: z.number(), spinId: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        const result = await acceptSpin(input.spinId, input.wheelId, ctx.user.id);
        return { success: result != null };
      }),

    // "We didn't go." Only the person who spun it can say so — it changes what
    // the whole team is excluded from and what History counts.
    markSkipped: protectedProcedure
      .input(z.object({ wheelId: z.number(), spinId: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        const ok = await markSpinSkipped(input.spinId, input.wheelId, ctx.user.id);
        if (!ok) throw new TRPCError({ code: "NOT_FOUND" });
        return { success: true };
      }),

    reenable: protectedProcedure
      .input(z.object({ wheelId: z.number(), restaurantId: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const wheel = await getWheelById(input.wheelId);
        if (!wheel) throw new TRPCError({ code: "NOT_FOUND" });
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        await reenableRestaurant(input.wheelId, input.restaurantId, wheel.exclusionDays);
        return { success: true };
      }),
  }),

  // ─── Notifications ─────────────────────────────────────────────────────────────
  // Team accept-notifications, aggregated across all the caller's shared wheels
  // (excluding their own accepts). Clients poll `list` for the red dot + panel
  // and call `markRead` when the panel is opened.

  notifications: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      return getNotificationsForUser(ctx.user.id);
    }),

    markRead: protectedProcedure.mutation(async ({ ctx }) => {
      await markNotificationsRead(ctx.user.id);
      return { success: true };
    }),
  }),

  // ─── Presence ────────────────────────────────────────────────────────────────

  presence: router({
    // "Who's here right now" for a shared wheel. Joining/leaving is driven by the
    // lifetime of this SSE subscription; the server ref-counts connections so a
    // user with multiple tabs shows once and disappears only when all close.
    // Heartbeat + roster in one call: the client polls this (~10s); a user is
    // "online" while their last ping is within the TTL. Multiple tabs collapse
    // to one row (keyed by user), and stale rows simply age out.
    ping: protectedProcedure
      .input(z.object({ wheelId: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        await pingPresence(input.wheelId, ctx.user.id, ctx.user.name);
        const now = Date.now();
        const rows = await getActivePresence(input.wheelId, new Date(now - PRESENCE_TTL_MS));
        return activePresence(rows, now, PRESENCE_TTL_MS);
      }),
  }),

  // ─── Session (vetoes & votes) ─────────────────────────────────────────────────

  session: router({
    // `on` says what the person asked for — this mark on, or off — rather than
    // "the other way round from whatever you have". The panel answers a tap
    // before the server does, so a toggle would turn a retry, or a mark already
    // changed on their other phone, into the opposite of what they are looking
    // at. Left out only by a page loaded before `on` existed: those toggle.
    veto: protectedProcedure
      .input(z.object({ wheelId: z.number(), restaurantId: z.number(), on: z.boolean().optional() }))
      .mutation(async ({ ctx, input }) => {
        await requireVoting(input.wheelId, ctx.user.id);
        await setRoundMark(input.wheelId, "veto", input.restaurantId, ctx.user.id, input.on);
        return { success: true };
      }),

    vote: protectedProcedure
      .input(z.object({ wheelId: z.number(), restaurantId: z.number(), on: z.boolean().optional() }))
      .mutation(async ({ ctx, input }) => {
        await requireVoting(input.wheelId, ctx.user.id);
        await setRoundMark(input.wheelId, "vote", input.restaurantId, ctx.user.id, input.on);
        return { success: true };
      }),

    // Today's votes and vetoes only. Anyone's "I don't eat" is theirs, and a
    // teammate pressing Clear used to wipe it.
    clear: protectedProcedure
      .input(z.object({ wheelId: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        await clearRoundMarks(input.wheelId);
        return { success: true };
      }),
  }),

  // ─── The signed-in person's own settings ─────────────────────────────────────

  me: router({
    // "I don't eat": set once, applies on every wheel, but only on the days
    // this person opens that wheel (shared/session `dietaryForPresent`).
    dietary: protectedProcedure.query(({ ctx }) => getUserDietary(ctx.user.id)),

    setDietary: protectedProcedure
      .input(z.object({ tagIds: z.array(z.number().int().positive()).max(64) }))
      .mutation(async ({ ctx, input }) => {
        await setUserDietary(ctx.user.id, input.tagIds);
        return { tagIds: Array.from(new Set(input.tagIds)) };
      }),
  }),

  // ─── Statistics ─────────────────────────────────────────────────────────────

  stats: router({
    getRestaurantStats: protectedProcedure
      .input(z.object({ wheelId: z.number() }))
      .query(async ({ ctx, input }) => {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        return getRestaurantStats(input.wheelId);
      }),

    // Team taste: aggregate the wheel's star ratings into overall mood +
    // crowd-favourite places + cuisines the team leans toward / cools on.
    tasteProfile: protectedProcedure
      .input(z.object({ wheelId: z.number() }))
      .query(async ({ ctx, input }) => {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError({ code: "FORBIDDEN" });
        const summaries = summarizeRatings(await getWheelRatingRows(input.wheelId), ctx.user.id);
        const rests = await getRestaurantsByWheel(input.wheelId);
        const metaById = new Map(rests.map((r) => [r.id, r]));
        const items = summaries.map((s) => {
          const r = metaById.get(s.restaurantId);
          const cuisine = r?.tags.find((t) => t.category === "cuisine")?.name ?? r?.cuisine ?? null;
          return { restaurantId: s.restaurantId, name: r?.name ?? "Unknown", cuisine, average: s.average, count: s.count };
        });
        return buildTasteProfile(items);
      }),
  }),
});

export type AppRouter = typeof appRouter;
