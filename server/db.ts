import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import {
  InsertUser,
  Restaurant,
  Tag,
  notifications,
  restaurantRatings,
  restaurantTags,
  restaurants,
  roundMarks,
  spinHistory,
  userDietary,
  tags,
  users,
  wheelMembers,
  wheelPresence,
  wheels,
} from "../drizzle/schema";
import { isActiveMark, type MarkKind, type RoundMarkRow } from "@shared/realtimeState";
import { ENV } from "./_core/env";
import { computeExclusions, DEFAULT_EXCLUSION_DAYS } from "@shared/exclusion";
import { statsFromLunches, type RestaurantStat } from "@shared/stats";
import { lunchStats, type SpinFacts } from "@shared/lunch";
import { rankPopularWheels } from "@shared/publicWheel";
import { createDbPool, dropIdle } from "./dbPool";

let _db: ReturnType<typeof drizzle> | null = null;
let _pool: ReturnType<typeof createDbPool> | null = null;

export async function getDb() {
  if (!_db && process.env.DATABASE_URL) {
    try {
      _pool = createDbPool(process.env.DATABASE_URL);
      _db = drizzle(_pool);
    } catch (error) {
      console.warn("[Database] Failed to connect:", error);
      _db = null;
    }
  }
  // Every query starts here, so none is ever sent down a forgotten connection.
  if (_pool) dropIdle(_pool);
  return _db;
}

// ─── Users ────────────────────────────────────────────────────────────────────

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) throw new Error("User openId is required for upsert");
  const db = await getDb();
  if (!db) { console.warn("[Database] Cannot upsert user: database not available"); return; }
  const values: InsertUser = { openId: user.openId };
  const updateSet: Record<string, unknown> = {};
  const textFields = ["name", "email", "loginMethod"] as const;
  for (const field of textFields) {
    const value = user[field];
    if (value === undefined) continue;
    const normalized = value ?? null;
    values[field] = normalized;
    updateSet[field] = normalized;
  }
  if (user.lastSignedIn !== undefined) { values.lastSignedIn = user.lastSignedIn; updateSet.lastSignedIn = user.lastSignedIn; }
  if (user.role !== undefined) { values.role = user.role; updateSet.role = user.role; }
  else if (user.openId === ENV.ownerOpenId) { values.role = "admin"; updateSet.role = "admin"; }
  if (!values.lastSignedIn) values.lastSignedIn = new Date();
  if (Object.keys(updateSet).length === 0) updateSet.lastSignedIn = new Date();
  await db.insert(users).values(values).onDuplicateKeyUpdate({ set: updateSet });
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1);
  return result[0];
}

export async function getUserById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(eq(users.id, id))
    .limit(1);
  return result[0];
}

export async function setUserDefaultWheel(userId: number, wheelId: number | null) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(users).set({ defaultWheelId: wheelId }).where(eq(users.id, userId));
}

// ─── Wheels ───────────────────────────────────────────────────────────────────

export async function createWheel(ownerId: number, name: string, isShared: boolean, isPublic: boolean, inviteToken?: string, exclusionDays: number = DEFAULT_EXCLUSION_DAYS, fairnessMode = false, rotateCuisines = false) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const result = await db.insert(wheels).values({ ownerId, name, isShared, isPublic, inviteToken: inviteToken ?? null, exclusionDays, fairnessMode, rotateCuisines });
  return (result as any)[0].insertId as number;
}

export async function getWheelById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(wheels).where(eq(wheels.id, id)).limit(1);
  return result[0];
}

/**
 * How many wheels were copied from this one.
 *
 * There are still no foreign keys in this schema, so this counts rows that
 * merely POINT at the id. A copy whose source was later deleted keeps its
 * sourceWheelId and would be counted by a query for that dead id — which is
 * fine, because nobody can ask about a wheel they cannot open.
 */
export async function getWheelCopyCount(sourceWheelId: number) {
  const db = await getDb();
  if (!db) return 0;
  const rows = await db
    .select({ n: sql<number>`count(*)` })
    .from(wheels)
    .where(eq(wheels.sourceWheelId, sourceWheelId));
  return Number(rows[0]?.n ?? 0);
}

export async function getWheelByInviteToken(token: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(wheels).where(eq(wheels.inviteToken, token)).limit(1);
  return result[0];
}

// Public (guest) discovery: public wheels ranked by spin count, then size.
// Counts come from two cheap grouped COUNTs scoped to the public wheel ids;
// the ranking/limit is the pure `rankPopularWheels`. Public wheels are few, so
// joining the counts in memory keeps the query simple and avoids subquery edge
// cases. Returns [] when the DB is unavailable.
export async function getPopularPublicWheels(limit: number) {
  const db = await getDb();
  if (!db) return [];
  const pub = await db
    .select({ id: wheels.id, name: wheels.name })
    .from(wheels)
    .where(eq(wheels.isPublic, true));
  if (pub.length === 0) return [];
  const ids = pub.map((w) => w.id);
  const spinRows = await db
    .select({ wheelId: spinHistory.wheelId, c: sql<number>`count(*)` })
    .from(spinHistory)
    .where(inArray(spinHistory.wheelId, ids))
    .groupBy(spinHistory.wheelId);
  const restRows = await db
    .select({ wheelId: restaurants.wheelId, c: sql<number>`count(*)` })
    .from(restaurants)
    .where(inArray(restaurants.wheelId, ids))
    .groupBy(restaurants.wheelId);
  const spinCounts = new Map(spinRows.map((r) => [r.wheelId, Number(r.c)]));
  const restCounts = new Map(restRows.map((r) => [r.wheelId, Number(r.c)]));
  return rankPopularWheels(pub, spinCounts, restCounts, limit);
}

export async function getUserWheels(userId: number) {
  const db = await getDb();
  if (!db) return [];
  // ONE query, not three. This sits on the app-entry critical path (wheels.list
  // and wheels.bootstrap both start here), and the previous shape — owned, then
  // memberships, then the joined wheels — was three *sequential* round trips,
  // each paying full latency to a TiDB cluster that may be cold. The membership
  // lookup is now a subquery; both sides are index-backed (wheels_owner_idx,
  // wheel_members_user_idx from migration 0014).
  const rows = await db
    .select()
    .from(wheels)
    .where(
      or(
        eq(wheels.ownerId, userId),
        inArray(
          wheels.id,
          db.select({ id: wheelMembers.wheelId }).from(wheelMembers).where(eq(wheelMembers.userId, userId)),
        ),
      ),
    );
  // Preserve the previous ordering (owned first, then joined): callers treat
  // wheels[0] as the fallback default wheel, so the order is behaviour.
  const owned = rows.filter((w) => w.ownerId === userId);
  const joined = rows.filter((w) => w.ownerId !== userId);
  return [...owned, ...joined];
}

export async function updateWheel(id: number, data: Partial<{ name: string; isPublic: boolean; isShared: boolean; inviteToken: string | null; exclusionDays: number; fairnessMode: boolean; rotateCuisines: boolean; votingEnabled: boolean; sourceWheelId: number | null; areaLabel: string | null; listedInDirectory: boolean }>) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(wheels).set(data).where(eq(wheels.id, id));
}

// Distance mode: kept separate from updateWheel because it needs the
// decimal-column string conversion (see addRestaurant) and is driven by an
// async place-resolution flow, not the plain settings form.
export async function setWheelOrigin(
  id: number,
  data: { distanceEnabled: boolean; originLat: number | null; originLng: number | null; originLabel: string },
) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(wheels).set({
    distanceEnabled: data.distanceEnabled,
    originLat: data.originLat == null ? null : String(data.originLat),
    originLng: data.originLng == null ? null : String(data.originLng),
    originLabel: data.originLabel,
  }).where(eq(wheels.id, id));
}

/**
 * Delete a wheel and everything hanging off it.
 *
 * There are no foreign keys in this schema (see drizzle/*.sql — every child
 * table just carries a plain `wheelId` int), so nothing cascades on its own.
 * Dropping only the `wheels` row left the restaurants, spin history, ratings,
 * membership and presence rows behind forever: invisible, since every read
 * scopes by a wheelId that no longer resolves, but still stored. The UI now
 * promises deletion is permanent, so make it actually permanent.
 *
 * Order matters for the two tables keyed by restaurant rather than wheel — read
 * the restaurant ids while the restaurants still exist.
 */
export async function deleteWheel(id: number) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const owned = await db.select({ id: restaurants.id }).from(restaurants).where(eq(restaurants.wheelId, id));
  const restaurantIds = owned.map((r) => r.id);
  if (restaurantIds.length > 0) {
    await db.delete(restaurantTags).where(inArray(restaurantTags.restaurantId, restaurantIds));
    await db.delete(restaurantRatings).where(inArray(restaurantRatings.restaurantId, restaurantIds));
  }
  await db.delete(restaurants).where(eq(restaurants.wheelId, id));
  await db.delete(spinHistory).where(eq(spinHistory.wheelId, id));
  await db.delete(roundMarks).where(eq(roundMarks.wheelId, id));
  await db.delete(wheelPresence).where(eq(wheelPresence.wheelId, id));
  await db.delete(notifications).where(eq(notifications.wheelId, id));
  await db.delete(wheelMembers).where(eq(wheelMembers.wheelId, id));
  await db.delete(tags).where(eq(tags.wheelId, id));
  await db.delete(wheels).where(eq(wheels.id, id));
  // A starred default pointing at a deleted wheel makes bootstrap resolve a
  // wheel that 404s on the very next read — clear it for everyone who had it.
  await db.update(users).set({ defaultWheelId: null }).where(eq(users.defaultWheelId, id));
}

/**
 * Delete a user and everything that is theirs alone.
 *
 * "Theirs alone" is the whole judgment here. Wheels they OWN go completely —
 * including any teammates' access, because there is no ownership transfer in
 * this app and an ownerless wheel is unreachable anyway. Wheels they merely
 * JOINED survive; only their own membership, marks, presence and ratings are
 * pulled out of them.
 *
 * Deliberately left alone: spin_history rows on other people's wheels. They are
 * what the team's exclusion window is computed from, so removing them would
 * silently un-exclude places the team ate this week. `spunBy` becomes a dangling
 * id, which every read already tolerates (history renders an unknown spinner as
 * "someone"), and the personal detail — the name — leaves with the users row.
 */
export async function deleteUserAccount(userId: number) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const owned = await db.select({ id: wheels.id }).from(wheels).where(eq(wheels.ownerId, userId));
  for (const wheel of owned) await deleteWheel(wheel.id);

  // Their footprint on wheels they only joined.
  const joinedRestaurants = await db
    .select({ id: restaurants.id })
    .from(restaurants)
    .innerJoin(wheelMembers, eq(wheelMembers.wheelId, restaurants.wheelId))
    .where(eq(wheelMembers.userId, userId));
  // Array.from, not [...set]: this file compiles under a pre-ES2015 target where
  // spreading a Set is a TS2802 (same trip-up as shared/areaName.ts).
  const ratedIds = Array.from(new Set(joinedRestaurants.map((r) => r.id)));
  if (ratedIds.length > 0) {
    await db.delete(restaurantRatings).where(
      and(eq(restaurantRatings.userId, userId), inArray(restaurantRatings.restaurantId, ratedIds)),
    );
  }
  await db.delete(roundMarks).where(eq(roundMarks.userId, userId));
  await db.delete(userDietary).where(eq(userDietary.userId, userId));
  await db.delete(wheelPresence).where(eq(wheelPresence.userId, userId));
  await db.delete(notifications).where(eq(notifications.actorUserId, userId));
  await db.delete(wheelMembers).where(eq(wheelMembers.userId, userId));
  await db.delete(users).where(eq(users.id, userId));
  return { wheelsDeleted: owned.length };
}

/**
 * Wheels this person owns that someone else is also on — what deleting their
 * account would take away from teammates. Each with its members, for "give it
 * to Ben" before the delete.
 */
export async function getOwnedTeamWheels(userId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db
    .select({ wheelId: wheels.id, wheelName: wheels.name, memberId: users.id, memberName: users.name, memberEmail: users.email })
    .from(wheels)
    .innerJoin(wheelMembers, eq(wheelMembers.wheelId, wheels.id))
    .innerJoin(users, eq(users.id, wheelMembers.userId))
    .where(eq(wheels.ownerId, userId));
  const byWheel = new Map<number, { id: number; name: string; members: { userId: number; name: string | null; email: string | null }[] }>();
  for (const r of rows) {
    let w = byWheel.get(r.wheelId);
    if (!w) byWheel.set(r.wheelId, (w = { id: r.wheelId, name: r.wheelName, members: [] }));
    w.members.push({ userId: r.memberId, name: r.memberName, email: r.memberEmail });
  }
  return Array.from(byWheel.values());
}

/**
 * Hand a wheel to one of its members. No foreign keys here (failure modes 15,
 * 36), so all three rows are named: the wheel's owner changes; the old owner
 * becomes an ordinary member (a wheel_members row — owners never have one,
 * createWheel's convention); the new owner's member row goes, for the same
 * reason. Spin history, ratings and marks stay: the wheel is the same wheel.
 * Returns false if `fromUserId` does not own it or `toUserId` is not on it.
 */
export async function transferWheelOwnership(wheelId: number, fromUserId: number, toUserId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const [wheel, member] = await Promise.all([
    getWheelById(wheelId),
    db
      .select({ id: wheelMembers.id })
      .from(wheelMembers)
      .where(and(eq(wheelMembers.wheelId, wheelId), eq(wheelMembers.userId, toUserId)))
      .limit(1),
  ]);
  if (!wheel || wheel.ownerId !== fromUserId || member.length === 0) return false;
  await db.update(wheels).set({ ownerId: toUserId }).where(eq(wheels.id, wheelId));
  await db.insert(wheelMembers).values({ wheelId, userId: fromUserId });
  await db.delete(wheelMembers).where(and(eq(wheelMembers.wheelId, wheelId), eq(wheelMembers.userId, toUserId)));
  return true;
}

export async function isWheelMember(wheelId: number, userId: number) {
  const db = await getDb();
  if (!db) return false;
  const wheel = await getWheelById(wheelId);
  if (!wheel) return false;
  if (wheel.ownerId === userId) return true;
  const result = await db.select().from(wheelMembers).where(and(eq(wheelMembers.wheelId, wheelId), eq(wheelMembers.userId, userId))).limit(1);
  return result.length > 0;
}

export async function addWheelMember(wheelId: number, userId: number) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const existing = await db.select().from(wheelMembers).where(and(eq(wheelMembers.wheelId, wheelId), eq(wheelMembers.userId, userId))).limit(1);
  if (existing.length > 0) return;
  await db.insert(wheelMembers).values({ wheelId, userId });
}

/**
 * Remove one member from one wheel — the scoped sibling of `deleteUserAccount`'s
 * "their footprint on wheels they only joined".
 *
 * The owner cannot leave — an ownerless wheel is unreachable for everyone still
 * on it; they hand it over first (`transferWheelOwnership`). The caller enforces
 * that; this returns false so a race (ownership changing under a request) cannot
 * orphan a wheel by accident.
 *
 * What goes: the membership row, and the two things that are only meaningful
 * while you are in the room — this round's veto/vote/dietary marks, and presence.
 * There are no foreign keys anywhere in this schema (failure mode 15), so every
 * one of these has to be named explicitly; nothing cascades.
 *
 * What stays: their RATINGS. Leaving a wheel is not deleting yourself —
 * `deleteUserAccount` drops ratings because the person is gone, but a rating is
 * a contribution to the team's picture of a place, and pulling it would silently
 * move averages for everyone still there. It also means rejoining restores your
 * own stars. Spin history stays for the same reason it survives account
 * deletion: the exclusion window is computed from it, and removing rows would
 * un-exclude places the team ate this week.
 */
export async function leaveWheel(wheelId: number, userId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const wheel = await getWheelById(wheelId);
  if (!wheel || wheel.ownerId === userId) return false;

  await db.delete(roundMarks).where(and(eq(roundMarks.wheelId, wheelId), eq(roundMarks.userId, userId)));
  await db.delete(wheelPresence).where(and(eq(wheelPresence.wheelId, wheelId), eq(wheelPresence.userId, userId)));
  await db.delete(wheelMembers).where(and(eq(wheelMembers.wheelId, wheelId), eq(wheelMembers.userId, userId)));

  // A starred default pointing at a wheel they can no longer read would make
  // bootstrap resolve a wheel that 403s on the next request.
  await db
    .update(users)
    .set({ defaultWheelId: null })
    .where(and(eq(users.id, userId), eq(users.defaultWheelId, wheelId)));
  return true;
}

export async function getWheelMembers(wheelId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select({ id: wheelMembers.id, userId: wheelMembers.userId, joinedAt: wheelMembers.joinedAt, name: users.name, email: users.email })
    .from(wheelMembers)
    .innerJoin(users, eq(wheelMembers.userId, users.id))
    .where(eq(wheelMembers.wheelId, wheelId));
}

// ─── Tags ─────────────────────────────────────────────────────────────────────

// Returns global/system tags (wheelId IS NULL) plus the given wheel's own
// custom tags — so one team's custom vocabulary never leaks into another's.
export async function getTagsForWheel(wheelId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(tags)
    .where(or(isNull(tags.wheelId), eq(tags.wheelId, wheelId)));
}

export async function createCustomTag(
  name: string,
  createdBy: number,
  wheelId: number,
  category: "cuisine" | "food_type" | "custom" = "custom",
) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  // Assign a color from a palette based on name hash
  const colors = ["#f43f5e","#fb923c","#facc15","#4ade80","#22d3ee","#818cf8","#e879f9","#94a3b8"];
  const color = colors[name.charCodeAt(0) % colors.length];
  const result = await db.insert(tags).values({ name, category, color: color!, createdBy, wheelId });
  return (result as any)[0].insertId as number;
}

// ─── Restaurants ──────────────────────────────────────────────────────────────

export async function getRestaurantsByWheel(wheelId: number) {
  const db = await getDb();
  if (!db) return [];
  // ONE query, not two. This sits on the app-entry critical path (both
  // restaurants.list and wheels.bootstrap call it), and the previous shape —
  // the restaurants, then a second query for their tags — paid two *sequential*
  // round trips, each at full latency to a cluster that may be cold. A pair of
  // LEFT JOINs fans each restaurant out over its tags in a single trip and we
  // regroup in memory. LEFT (not INNER) so an untagged restaurant still comes
  // back, with one all-null tag row that the grouping drops.
  const rows = await db
    .select({
      restaurant: restaurants,
      tagId: tags.id,
      tagName: tags.name,
      tagColor: tags.color,
      tagCategory: tags.category,
    })
    .from(restaurants)
    .leftJoin(restaurantTags, eq(restaurantTags.restaurantId, restaurants.id))
    .leftJoin(tags, eq(restaurantTags.tagId, tags.id))
    .where(eq(restaurants.wheelId, wheelId))
    // The join makes row order arbitrary, and this list is what the wheel
    // renders — order by id so segments keep their stable insertion order.
    .orderBy(restaurants.id);

  const byId = new Map<number, ReturnType<typeof shapeRestaurant>>();
  for (const row of rows) {
    let entry = byId.get(row.restaurant.id);
    if (!entry) {
      entry = shapeRestaurant(row.restaurant);
      byId.set(row.restaurant.id, entry);
    }
    if (row.tagId != null) {
      entry.tags.push({ id: row.tagId, name: row.tagName!, color: row.tagColor!, category: row.tagCategory! });
    }
  }
  return Array.from(byId.values());
}

/** The tag fields callers read off a restaurant. Derived from the schema so the
 *  LEFT JOIN's nullable columns can't silently widen what consumers see. */
type RestaurantTag = Pick<Tag, "id" | "name" | "color" | "category">;

/** A restaurant row with the empty tag list `getRestaurantsByWheel` fills in. */
function shapeRestaurant(r: typeof restaurants.$inferSelect) {
  return { ...r, tags: [] as RestaurantTag[] };
}

// Optional located-place fields carried when a restaurant originates from the
// place provider (source="provider") rather than being user-typed.
export interface PlaceFields {
  placeId: string;
  lat: number | null;
  lng: number | null;
  address: string | null;
  priceLevel: number | null;
  cuisine: string | null;
  openHours?: unknown;
  /** Google's own rating (1–5) and review count, when the search reported them. */
  rating?: number | null;
  ratingCount?: number | null;
}

/** decimal(2,1) takes a string in drizzle-mysql; out-of-range becomes null. */
function googleRatingValue(rating: number | null | undefined): string | null {
  return rating != null && rating >= 1 && rating <= 5 ? rating.toFixed(1) : null;
}

export async function addRestaurant(
  wheelId: number,
  addedBy: number,
  name: string,
  notes: string | null,
  tagIds: number[],
  mapUrl: string | null = null,
  place: PlaceFields | null = null,
) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const primaryTagId = tagIds[0] ?? null;
  const result = await db.insert(restaurants).values({
    wheelId,
    addedBy,
    name,
    notes,
    mapUrl,
    primaryTagId,
    ...(place
      ? {
          placeId: place.placeId,
          // decimal columns take strings in drizzle-mysql; null stays null.
          lat: place.lat == null ? null : String(place.lat),
          lng: place.lng == null ? null : String(place.lng),
          address: place.address,
          priceLevel: place.priceLevel,
          cuisine: place.cuisine,
          openHours: place.openHours ?? null,
          googleRating: googleRatingValue(place.rating),
          googleRatingCount: place.ratingCount ?? null,
          source: "provider" as const,
        }
      : {}),
  });
  const restaurantId = (result as any)[0].insertId as number;
  if (tagIds.length > 0) {
    await db.insert(restaurantTags).values(tagIds.map((tagId) => ({ restaurantId, tagId })));
  }
  return restaurantId;
}

// Provider place ids already on a wheel — used to de-duplicate "Add nearby" so
// the same physical restaurant can't be added twice. User-typed rows have a
// null placeId and never appear here.
export async function getWheelPlaceIds(wheelId: number): Promise<Set<string>> {
  const db = await getDb();
  if (!db) return new Set();
  const rows = await db
    .select({ placeId: restaurants.placeId })
    .from(restaurants)
    .where(eq(restaurants.wheelId, wheelId));
  const ids = new Set<string>();
  for (const r of rows) if (r.placeId) ids.add(r.placeId);
  return ids;
}

// Bulk-insert restaurants by name only (used by paste import). Returns the
// number of rows created.
/** One provider-sourced restaurant for `addProviderRestaurants`. */
export interface ProviderRestaurantInput {
  name: string;
  mapUrl: string | null;
  /** Already-resolved tag ids; the first becomes the primary tag. */
  tagIds: number[];
  place: PlaceFields;
}

/**
 * Bulk-add provider-sourced restaurants to a wheel in THREE round trips
 * (insert the rows, read their ids back, insert their tags) no matter how many
 * places there are. The per-place `addRestaurant` path costs two hops each,
 * which is how "add these 8 nearby spots" would otherwise become a 16-hop
 * request on the entry path.
 *
 * Ids are read back by placeId rather than derived from the batch insertId:
 * TiDB allocates auto-increment values from per-node caches, so contiguity is
 * not something to bet the tag rows on.
 *
 * Returns the created rows in input order; callers de-duplicate by placeId
 * before calling (see `addNearbyPlaces` in routers.ts).
 */
export async function addProviderRestaurants(
  wheelId: number,
  addedBy: number,
  rows: ProviderRestaurantInput[],
): Promise<{ id: number; placeId: string }[]> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  if (rows.length === 0) return [];

  await db.insert(restaurants).values(
    rows.map((r) => ({
      wheelId,
      addedBy,
      name: r.name,
      notes: null,
      mapUrl: r.mapUrl,
      primaryTagId: r.tagIds[0] ?? null,
      placeId: r.place.placeId,
      // decimal columns take strings in drizzle-mysql; null stays null.
      lat: r.place.lat == null ? null : String(r.place.lat),
      lng: r.place.lng == null ? null : String(r.place.lng),
      address: r.place.address,
      priceLevel: r.place.priceLevel,
      cuisine: r.place.cuisine,
      openHours: r.place.openHours ?? null,
      googleRating: googleRatingValue(r.place.rating),
      googleRatingCount: r.place.ratingCount ?? null,
      source: "provider" as const,
    })),
  );

  const inserted = await db
    .select({ id: restaurants.id, placeId: restaurants.placeId })
    .from(restaurants)
    .where(
      and(
        eq(restaurants.wheelId, wheelId),
        inArray(restaurants.placeId, rows.map((r) => r.place.placeId)),
      ),
    );
  const idByPlace = new Map(
    inserted.flatMap((r) => (r.placeId ? [[r.placeId, r.id] as const] : [])),
  );

  const tagRows = rows.flatMap((r) => {
    const id = idByPlace.get(r.place.placeId);
    return id == null ? [] : r.tagIds.map((tagId) => ({ restaurantId: id, tagId }));
  });
  if (tagRows.length > 0) await db.insert(restaurantTags).values(tagRows);

  return rows.flatMap((r) => {
    const id = idByPlace.get(r.place.placeId);
    return id == null ? [] : [{ id, placeId: r.place.placeId }];
  });
}

/**
 * Copy every restaurant from one wheel to another, provider data and all.
 *
 * Carries placeId, coordinates, address, price, cuisine, map link, cached
 * opening hours AND `hoursUpdatedAt` — so the copy inherits the source's
 * staleness window instead of looking brand-new and triggering a fresh round of
 * Place Details calls for restaurants we already have hours for.
 *
 * walkSeconds is measured from the source wheel's origin, so it is only valid
 * on a copy that starts from the same point: pass `copyWalkSeconds` when the
 * caller copied that origin too, and the copy keeps every walk time without a
 * Distance Matrix call. Otherwise it stays null, as on any wheel with no origin.
 *
 * Four round trips regardless of size (read rows, read their tags, insert rows,
 * insert tags), same reasoning as addProviderRestaurants.
 */
export async function copyWheelRestaurants(
  fromWheelId: number,
  toWheelId: number,
  addedBy: number,
  opts: { copyWalkSeconds?: boolean } = {},
): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");

  const source = await db.select().from(restaurants).where(eq(restaurants.wheelId, fromWheelId));
  if (source.length === 0) return 0;

  const sourceTags = await db
    .select({ restaurantId: restaurantTags.restaurantId, tagId: restaurantTags.tagId })
    .from(restaurantTags)
    .where(inArray(restaurantTags.restaurantId, source.map((r) => r.id)));

  await db.insert(restaurants).values(
    source.map((r) => ({
      wheelId: toWheelId,
      addedBy,
      name: r.name,
      notes: r.notes,
      mapUrl: r.mapUrl,
      primaryTagId: r.primaryTagId,
      placeId: r.placeId,
      lat: r.lat,
      lng: r.lng,
      address: r.address,
      priceLevel: r.priceLevel,
      cuisine: r.cuisine,
      openHours: r.openHours,
      hoursUpdatedAt: r.hoursUpdatedAt,
      utcOffsetMinutes: r.utcOffsetMinutes,
      googleRating: r.googleRating,
      googleRatingCount: r.googleRatingCount,
      source: r.source,
      walkSeconds: opts.copyWalkSeconds ? r.walkSeconds : null,
    })),
  );

  // Read the new rows back to map old id → new id for the tag join rows. Ordered
  // by id so the pairing is positional and stable; placeId can't be the key here
  // because hand-added restaurants don't have one.
  const inserted = await db
    .select({ id: restaurants.id })
    .from(restaurants)
    .where(eq(restaurants.wheelId, toWheelId))
    .orderBy(restaurants.id);
  if (inserted.length !== source.length) return inserted.length;

  const newIdByOldId = new Map(source.map((r, i) => [r.id, inserted[i]!.id]));
  const tagRows = sourceTags.flatMap((t) => {
    const newId = newIdByOldId.get(t.restaurantId);
    return newId == null ? [] : [{ restaurantId: newId, tagId: t.tagId }];
  });
  if (tagRows.length > 0) await db.insert(restaurantTags).values(tagRows);

  return source.length;
}

export async function addRestaurants(wheelId: number, addedBy: number, names: string[]): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  if (names.length === 0) return 0;
  await db.insert(restaurants).values(names.map((name) => ({ wheelId, addedBy, name, notes: null })));
  return names.length;
}

export async function updateRestaurant(id: number, name: string, notes: string | null, tagIds: number[], mapUrl: string | null = null) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const primaryTagId = tagIds[0] ?? null;
  await db.update(restaurants).set({ name, notes, mapUrl, primaryTagId }).where(eq(restaurants.id, id));
  await db.delete(restaurantTags).where(eq(restaurantTags.restaurantId, id));
  if (tagIds.length > 0) {
    await db.insert(restaurantTags).values(tagIds.map((tagId) => ({ restaurantId: id, tagId })));
  }
}

export async function deleteRestaurant(id: number) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.delete(restaurantTags).where(eq(restaurantTags.restaurantId, id));
  await db.delete(restaurants).where(eq(restaurants.id, id));
}

// Caches coordinates resolved from a restaurant's saved Maps link (distance
// mode only pays this cost once per restaurant, not on every recompute).
export async function setRestaurantCoords(id: number, lat: number, lng: number, address: string | null) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(restaurants).set({ lat: String(lat), lng: String(lng), address: address ?? undefined }).where(eq(restaurants.id, id));
}

export async function setRestaurantWalkSeconds(id: number, walkSeconds: number | null) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(restaurants).set({ walkSeconds }).where(eq(restaurants.id, id));
}

export async function getRestaurantById(id: number): Promise<Restaurant | undefined> {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(restaurants).where(eq(restaurants.id, id)).limit(1);
  return result[0];
}

/** Store fetched opening hours for a restaurant (null periods = still unknown). */
export async function setRestaurantHours(
  id: number,
  openHours: unknown,
  utcOffsetMinutes: number | null,
  google?: { rating: number | null; ratingCount: number | null } | null,
) {
  const db = await getDb();
  if (!db) return;
  await db
    .update(restaurants)
    .set({
      openHours: openHours ?? null,
      utcOffsetMinutes,
      hoursUpdatedAt: new Date(),
      // Only when this refresh asked for them — never blanks a stored rating.
      ...(google && google.rating != null
        ? { googleRating: googleRatingValue(google.rating), googleRatingCount: google.ratingCount }
        : {}),
    })
    .where(eq(restaurants.id, id));
}

/** Remember the provider place a restaurant resolved to, so later hour/detail
 *  refreshes don't have to resolve its Maps link again. */
export async function setRestaurantPlaceId(id: number, placeId: string) {
  const db = await getDb();
  if (!db) return;
  await db.update(restaurants).set({ placeId }).where(eq(restaurants.id, id));
}

/**
 * Restaurants on this wheel whose hours are worth (re)fetching: hours were never
 * fetched (or are older than `staleAfterMs`) AND we have something to look them
 * up with — a provider `placeId`, or a saved Maps `mapUrl` we can resolve into
 * one. Requiring a placeId alone missed every hand-added restaurant, including
 * ones added by pasting a Maps link, since restaurants.add never stored it.
 */
export async function getRestaurantsNeedingHours(wheelId: number, staleAfterMs: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db
    .select({
      id: restaurants.id,
      placeId: restaurants.placeId,
      mapUrl: restaurants.mapUrl,
      hoursUpdatedAt: restaurants.hoursUpdatedAt,
      googleRating: restaurants.googleRating,
    })
    .from(restaurants)
    .where(eq(restaurants.wheelId, wheelId));
  const cutoff = Date.now() - staleAfterMs;
  return rows.filter(
    (r) =>
      (r.placeId || r.mapUrl) &&
      (!r.hoursUpdatedAt || new Date(r.hoursUpdatedAt).getTime() < cutoff),
  );
}

// ─── Restaurant ratings ───────────────────────────────────────────────────────

/** Upsert one member's 1–5 star rating for a restaurant (re-rating overwrites). */
export async function upsertRestaurantRating(restaurantId: number, userId: number, stars: number) {
  const db = await getDb();
  if (!db) return;
  await db
    .insert(restaurantRatings)
    .values({ restaurantId, userId, stars })
    .onDuplicateKeyUpdate({ set: { stars } });
}

/** All star rows for a wheel's restaurants — small; aggregated by
 *  shared/restaurantRating (summarizeRatings / averageMapFromRows). */
export async function getWheelRatingRows(
  wheelId: number,
): Promise<{ restaurantId: number; userId: number; stars: number }[]> {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({
      restaurantId: restaurantRatings.restaurantId,
      userId: restaurantRatings.userId,
      stars: restaurantRatings.stars,
    })
    .from(restaurantRatings)
    .innerJoin(restaurants, eq(restaurantRatings.restaurantId, restaurants.id))
    .where(eq(restaurants.wheelId, wheelId));
}

// ─── Spin History ─────────────────────────────────────────────────────────────

export async function recordSpin(wheelId: number, restaurantId: number, spunBy: number) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  // spunAt from this server's clock, not the column's DEFAULT now(): everything
  // that reads it back — today's Taipei day, the exclusion window, and the
  // teammate reveal delay (SPIN_REVEAL_DELAY_MS) — compares it with this
  // server's `new Date()`, and two clocks can disagree by more than that delay's
  // margin.
  const result = await db.insert(spinHistory).values({ wheelId, restaurantId, spunBy, spunAt: new Date() });
  return (result as any)[0].insertId as number;
}

export async function getSpinHistory(wheelId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({
      id: spinHistory.id,
      restaurantId: spinHistory.restaurantId,
      restaurantName: restaurants.name,
      spunBy: spinHistory.spunBy,
      spunByName: users.name,
      spunAt: spinHistory.spunAt,
      manuallyReenabled: spinHistory.manuallyReenabled,
      accepted: spinHistory.accepted,
      skipped: spinHistory.skipped,
    })
    .from(spinHistory)
    .innerJoin(restaurants, eq(spinHistory.restaurantId, restaurants.id))
    .innerJoin(users, eq(spinHistory.spunBy, users.id))
    .where(eq(spinHistory.wheelId, wheelId))
    .orderBy(sql`${spinHistory.spunAt} DESC`);
}

// Returns a map of restaurantId → the timestamp it becomes available again.
// `windowDays` of 0 disables exclusion entirely (empty map).
export async function getExclusions(wheelId: number, windowDays: number): Promise<Map<number, Date>> {
  const db = await getDb();
  if (!db || windowDays <= 0) return new Map();
  const cutoff = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const recent = await db
    .select({
      id: spinHistory.id,
      restaurantId: spinHistory.restaurantId,
      spunBy: spinHistory.spunBy,
      spunAt: spinHistory.spunAt,
      manuallyReenabled: spinHistory.manuallyReenabled,
      accepted: spinHistory.accepted,
      skipped: spinHistory.skipped,
    })
    .from(spinHistory)
    .where(and(eq(spinHistory.wheelId, wheelId), sql`${spinHistory.spunAt} > ${cutoff}`));
  const exclusions = computeExclusions(recent, { windowDays });
  return new Map(exclusions.map((e) => [e.restaurantId, e.excludedUntil]));
}

export async function reenableRestaurant(wheelId: number, restaurantId: number, windowDays: number) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const cutoff = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  await db
    .update(spinHistory)
    .set({ manuallyReenabled: true })
    .where(and(eq(spinHistory.wheelId, wheelId), eq(spinHistory.restaurantId, restaurantId), sql`${spinHistory.spunAt} > ${cutoff}`));
}

/** "We didn't end up going": the spinner marks their own spin skipped, which
 *  takes it out of exclusion and every count (shared/lunch.ts). Scoped to the
 *  author, like acceptSpin. Returns whether a row matched. */
export async function markSpinSkipped(spinId: number, wheelId: number, userId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const result = await db
    .update(spinHistory)
    .set({ skipped: true })
    .where(and(eq(spinHistory.id, spinId), eq(spinHistory.wheelId, wheelId), eq(spinHistory.spunBy, userId)));
  return ((result as unknown as [{ affectedRows?: number }])[0]?.affectedRows ?? 0) > 0;
}

// ─── Accept + notifications ───────────────────────────────────────────────────

// Mark a spin as ACCEPTED ("we're eating here"): flips it to the full-window
// exclusion tier and, for shared wheels, fans a notification out to the team.
// Scoped to the spin's own author so only the person who spun can accept it.
// Returns the accepted spin's details, or null if it didn't match / was already
// accepted (idempotent — a double-tap won't create duplicate notifications).
export async function acceptSpin(
  spinId: number,
  wheelId: number,
  actorUserId: number,
): Promise<{ restaurantId: number; isShared: boolean } | null> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const rows = await db
    .select({ restaurantId: spinHistory.restaurantId, accepted: spinHistory.accepted })
    .from(spinHistory)
    .where(and(eq(spinHistory.id, spinId), eq(spinHistory.wheelId, wheelId), eq(spinHistory.spunBy, actorUserId)))
    .limit(1);
  const row = rows[0];
  if (!row || row.accepted) return null;

  await db.update(spinHistory).set({ accepted: true }).where(eq(spinHistory.id, spinId));

  const wheel = await getWheelById(wheelId);
  const isShared = wheel?.isShared ?? false;
  if (isShared) {
    await db.insert(notifications).values({ wheelId, spinId, restaurantId: row.restaurantId, actorUserId });
  }
  return { restaurantId: row.restaurantId, isShared };
}

/** Let go of an announced decision because its own author is spinning for
 *  another one (shared/todaysAnswer.ts `replacesMine`). Un-accepted, it stops
 *  being pinned and the last-spin-of-the-day rule does the rest: the old place
 *  sits out until midnight and is not counted as a lunch. Scoped to the author,
 *  like acceptSpin, so a spin can never retire a teammate's decision. */
export async function releaseAcceptedSpin(spinId: number, wheelId: number, userId: number): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db
    .update(spinHistory)
    .set({ accepted: false })
    .where(and(eq(spinHistory.id, spinId), eq(spinHistory.wheelId, wheelId), eq(spinHistory.spunBy, userId)));
}

// Recent notifications for wheels this user belongs to, excluding ones they
// triggered themselves. `unread` is computed against the user's read high-water
// mark. Newest first, capped so the bell panel stays a short list.
export async function getNotificationsForUser(userId: number, limit = 20) {
  const db = await getDb();
  if (!db) return [];
  // Both of these only ever needed `userId`, and they ran end to end on a query
  // the bell polls every 15s for every signed-in user — so the wasted hop was
  // paid four times a minute per open tab. The early-out below now costs one
  // extra single-row PK read, but only for someone with no wheels at all (a
  // brand-new account), which is the one case where nothing is polling yet.
  const [wheels_, meRows] = await Promise.all([
    getUserWheels(userId),
    db
      .select({ readAt: users.lastReadNotificationAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1),
  ]);
  const wheelIds = wheels_.map((w) => w.id);
  if (wheelIds.length === 0) return [];
  const readAt = meRows[0]?.readAt ?? null;

  const rows = await db
    .select({
      id: notifications.id,
      wheelId: notifications.wheelId,
      wheelName: wheels.name,
      restaurantId: notifications.restaurantId,
      restaurantName: restaurants.name,
      mapUrl: restaurants.mapUrl,
      actorName: users.name,
      createdAt: notifications.createdAt,
    })
    .from(notifications)
    .innerJoin(wheels, eq(notifications.wheelId, wheels.id))
    .innerJoin(restaurants, eq(notifications.restaurantId, restaurants.id))
    .innerJoin(users, eq(notifications.actorUserId, users.id))
    .where(and(inArray(notifications.wheelId, wheelIds), sql`${notifications.actorUserId} <> ${userId}`))
    .orderBy(desc(notifications.createdAt))
    .limit(limit);

  return rows.map((r) => ({ ...r, unread: readAt == null || r.createdAt > readAt }));
}

export async function markNotificationsRead(userId: number) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(users).set({ lastReadNotificationAt: new Date() }).where(eq(users.id, userId));
}


// ─── Statistics ───────────────────────────────────────────────────────────────

/** Every spin on a wheel with just what shared/lunch.ts needs to classify it.
 *  One indexed read (wheelId), no joins. */
export async function getSpinFacts(wheelId: number): Promise<SpinFacts[]> {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({
      id: spinHistory.id,
      restaurantId: spinHistory.restaurantId,
      spunBy: spinHistory.spunBy,
      spunAt: spinHistory.spunAt,
      accepted: spinHistory.accepted,
      skipped: spinHistory.skipped,
    })
    .from(spinHistory)
    .where(eq(spinHistory.wheelId, wheelId));
}

/** Lunches per place on the wheel (shared/lunch.ts), places never eaten at
 *  included with zero. */
export async function getRestaurantStats(wheelId: number): Promise<RestaurantStat[]> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const [rests, spins] = await Promise.all([
    db.select({ id: restaurants.id, name: restaurants.name }).from(restaurants).where(eq(restaurants.wheelId, wheelId)),
    getSpinFacts(wheelId),
  ]);
  return statsFromLunches(rests, lunchStats(spins));
}

// ─── Serverless realtime (polling-backed) ────────────────────────────────────

/** Upsert this user's heartbeat for a wheel. */
export async function pingPresence(wheelId: number, userId: number, name: string | null): Promise<void> {
  const db = await getDb();
  if (!db) return;
  const now = new Date();
  await db
    .insert(wheelPresence)
    .values({ wheelId, userId, name, lastSeen: now })
    .onDuplicateKeyUpdate({ set: { lastSeen: now, name } });
}

/** Presence heartbeats for a wheel seen at/after `cutoff`. */
export async function getActivePresence(wheelId: number, cutoff: Date) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({ userId: wheelPresence.userId, name: wheelPresence.name, lastSeen: wheelPresence.lastSeen })
    .from(wheelPresence)
    .where(and(eq(wheelPresence.wheelId, wheelId), gte(wheelPresence.lastSeen, cutoff)));
}

/** Make sure this person's mark is ON (placed now), without the toggle's risk
 *  of taking it back — for one-tap actions like "vote for it today" from
 *  History, where a second tap must not withdraw the vote. */
async function placeRoundMark(wheelId: number, kind: MarkKind, refId: number, userId: number): Promise<void> {
  const db = await getDb();
  if (!db) return;
  const now = new Date();
  await db
    .insert(roundMarks)
    .values({ wheelId, kind, refId, userId, createdAt: now })
    .onDuplicateKeyUpdate({ set: { createdAt: now } });
}

/** Take one person's vote or veto back. Nothing to take back is not an error. */
async function removeRoundMark(wheelId: number, kind: MarkKind, refId: number, userId: number): Promise<void> {
  const db = await getDb();
  if (!db) return;
  await db
    .delete(roundMarks)
    .where(
      and(
        eq(roundMarks.wheelId, wheelId),
        eq(roundMarks.kind, kind),
        eq(roundMarks.refId, refId),
        eq(roundMarks.userId, userId),
      ),
    );
}

/**
 * Toggle one vote or veto. A mark only counts on the Taipei day it was made
 * (shared/realtimeState `isActiveMark`), so a row found from an EARLIER day is
 * not "on": it is re-marked for today (createdAt → now), not deleted. Deleting
 * it would make "Not today" look like it did nothing.
 */
async function toggleRoundMark(wheelId: number, kind: MarkKind, refId: number, userId: number): Promise<void> {
  const db = await getDb();
  if (!db) return;
  const where = and(
    eq(roundMarks.wheelId, wheelId),
    eq(roundMarks.kind, kind),
    eq(roundMarks.refId, refId),
    eq(roundMarks.userId, userId),
  );
  const now = new Date();
  const existing = await db.select({ createdAt: roundMarks.createdAt }).from(roundMarks).where(where).limit(1);
  if (existing.length > 0 && isActiveMark(existing[0], now)) {
    await db.delete(roundMarks).where(where);
  } else {
    // Insert, or refresh an expired row. Idempotent so a concurrent double
    // toggle can't crash on the PK.
    await db
      .insert(roundMarks)
      .values({ wheelId, kind, refId, userId, createdAt: now })
      .onDuplicateKeyUpdate({ set: { createdAt: now } });
  }
}

/** Put one person's mark on a place on or off. `on` left out: the other way
 *  round from what it is now (pages loaded before `on` existed). */
export async function setRoundMark(wheelId: number, kind: MarkKind, refId: number, userId: number, on?: boolean): Promise<void> {
  if (on === undefined) return toggleRoundMark(wheelId, kind, refId, userId);
  if (on) return placeRoundMark(wheelId, kind, refId, userId);
  return removeRoundMark(wheelId, kind, refId, userId);
}

/** Whether this wheel takes votes: a team wheel whose owner has them on. */
const takesVotes = and(eq(wheels.isShared, true), eq(wheels.votingEnabled, true));

/** A wheel's votes and vetoes from the last 48 hours — enough to cover "today"
 *  in Taipei from any server clock; buildSessionState keeps only today's.
 *  Older rows are left in place, not deleted. Nothing while voting is off: every
 *  reader comes through here, so a mark nobody can see never moves the pick. */
export async function getRoundMarks(wheelId: number): Promise<RoundMarkRow[]> {
  const db = await getDb();
  if (!db) return [];
  const since = new Date(Date.now() - 48 * 60 * 60 * 1000);
  return db
    .select({ kind: roundMarks.kind, refId: roundMarks.refId, userId: roundMarks.userId, createdAt: roundMarks.createdAt })
    .from(roundMarks)
    .innerJoin(wheels, and(eq(wheels.id, roundMarks.wheelId), takesVotes))
    .where(and(eq(roundMarks.wheelId, wheelId), gte(roundMarks.createdAt, since), inArray(roundMarks.kind, ["veto", "vote"])));
}

/** This person's standing "I don't eat" tags. */
export async function getUserDietary(userId: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ tagId: userDietary.tagId }).from(userDietary).where(eq(userDietary.userId, userId));
  return rows.map((r) => r.tagId);
}

/** Replace this person's "I don't eat" tags with exactly `tagIds`. */
export async function setUserDietary(userId: number, tagIds: number[]): Promise<void> {
  const db = await getDb();
  if (!db) return;
  const unique = Array.from(new Set(tagIds));
  await db.delete(userDietary).where(
    unique.length > 0
      ? and(eq(userDietary.userId, userId), sql`${userDietary.tagId} NOT IN (${sql.join(unique.map((id) => sql`${id}`), sql`, `)})`)
      : eq(userDietary.userId, userId),
  );
  if (unique.length > 0) {
    await db
      .insert(userDietary)
      .values(unique.map((tagId) => ({ userId, tagId })))
      .onDuplicateKeyUpdate({ set: { tagId: sql`${userDietary.tagId}` } });
  }
}

/**
 * Everyone's "I don't eat" rows that could apply to a spin on this wheel today,
 * in ONE query: each row says whether its person has opened the wheel since
 * `since` (the start of the Taipei day). `spinnerId`'s rows come back whether
 * or not they have a presence row. Filtered by shared/session
 * `dietaryForPresent` — deliberately not "who is here, then what do they
 * avoid", which is a second round trip on the spin path (failure mode 52).
 */
export async function getPresentDietary(wheelId: number, since: Date, spinnerId: number | null) {
  const db = await getDb();
  if (!db) return { prefs: [] as { userId: number; tagId: number }[], presentUserIds: [] as number[] };
  const here = gte(wheelPresence.lastSeen, since);
  const rows = await db
    .select({ userId: userDietary.userId, tagId: userDietary.tagId, lastSeen: wheelPresence.lastSeen })
    .from(userDietary)
    .leftJoin(wheelPresence, and(eq(wheelPresence.userId, userDietary.userId), eq(wheelPresence.wheelId, wheelId)))
    .where(spinnerId != null ? or(here, eq(userDietary.userId, spinnerId)) : here);
  const sinceMs = since.getTime();
  return {
    prefs: rows.map((r) => ({ userId: r.userId, tagId: r.tagId })),
    presentUserIds: Array.from(new Set(rows.filter((r) => r.lastSeen && new Date(r.lastSeen).getTime() >= sinceMs).map((r) => r.userId))),
  };
}

/** Clear just the votes for a wheel (after a spin resolves). */
export async function clearRoundVotes(wheelId: number): Promise<void> {
  const db = await getDb();
  if (!db) return;
  await db.delete(roundMarks).where(and(eq(roundMarks.wheelId, wheelId), eq(roundMarks.kind, "vote")));
}

/** Clear a wheel's votes and vetoes (Clear in the round panel). Legacy
 *  `dietary` rows are left alone: they are history, and no longer read. */
export async function clearRoundMarks(wheelId: number): Promise<void> {
  const db = await getDb();
  if (!db) return;
  await db.delete(roundMarks).where(and(eq(roundMarks.wheelId, wheelId), inArray(roundMarks.kind, ["veto", "vote"])));
}

/** Most recent spin on a wheel (for the polled "someone spun" broadcast). */
/** Every spin on a wheel since `since` (the start of the Taipei day), with what
 *  the today card shows about its place and who spun it. */
export async function getSpinsSince(wheelId: number, since: Date) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({
      id: spinHistory.id,
      restaurantId: spinHistory.restaurantId,
      restaurantName: restaurants.name,
      spunBy: spinHistory.spunBy,
      spunByName: users.name,
      spunAt: spinHistory.spunAt,
      accepted: spinHistory.accepted,
      skipped: spinHistory.skipped,
      walkSeconds: restaurants.walkSeconds,
      openHours: restaurants.openHours,
      utcOffsetMinutes: restaurants.utcOffsetMinutes,
      mapUrl: restaurants.mapUrl,
    })
    .from(spinHistory)
    .innerJoin(restaurants, eq(spinHistory.restaurantId, restaurants.id))
    .innerJoin(users, eq(spinHistory.spunBy, users.id))
    .where(and(eq(spinHistory.wheelId, wheelId), gte(spinHistory.spunAt, since)));
}

