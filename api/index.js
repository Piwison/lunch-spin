// server/_core/app.ts
import express from "express";
import { createExpressMiddleware } from "@trpc/server/adapters/express";

// shared/const.ts
var COOKIE_NAME = "app_session_id";
var ONE_YEAR_MS = 1e3 * 60 * 60 * 24 * 365;
var AXIOS_TIMEOUT_MS = 3e4;
var UNAUTHED_ERR_MSG = "Please login (10001)";
var NOT_ADMIN_ERR_MSG = "You do not have required permission (10002)";

// server/db.ts
import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";

// drizzle/schema.ts
import {
  boolean,
  decimal,
  index,
  int,
  json,
  mysqlEnum,
  mysqlTable,
  primaryKey,
  text,
  timestamp,
  varchar
} from "drizzle-orm/mysql-core";
var users = mysqlTable("users", {
  id: int("id").autoincrement().primaryKey(),
  openId: varchar("openId", { length: 64 }).notNull().unique(),
  name: text("name"),
  email: varchar("email", { length: 320 }),
  loginMethod: varchar("loginMethod", { length: 64 }),
  role: mysqlEnum("role", ["user", "admin"]).default("user").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  lastSignedIn: timestamp("lastSignedIn").defaultNow().notNull(),
  // Wheel auto-opened on entry when set; null = fall back to the first wheel.
  defaultWheelId: int("defaultWheelId"),
  // High-water mark for the notification bell: notifications created after this
  // are "unread" (light the red dot). Opening the panel advances it to now.
  lastReadNotificationAt: timestamp("lastReadNotificationAt")
});
var wheels = mysqlTable("wheels", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 128 }).notNull(),
  ownerId: int("ownerId").notNull(),
  isShared: boolean("isShared").default(false).notNull(),
  isPublic: boolean("isPublic").default(false).notNull(),
  inviteToken: varchar("inviteToken", { length: 64 }),
  // Days a spun restaurant is excluded from the wheel; 0 = exclusion off.
  exclusionDays: int("exclusionDays").default(3).notNull(),
  // Fairness mode: weight the spin toward neglected restaurants.
  fairnessMode: boolean("fairnessMode").default(false).notNull(),
  // Rotate cuisines: damp recently-picked cuisines, boost neglected ones.
  rotateCuisines: boolean("rotateCuisines").default(false).notNull(),
  // Members can vote "want it" / "not today" on a shared wheel. The owner's
  // switch; on by default because every team had it before there was one.
  votingEnabled: boolean("votingEnabled").default(true).notNull(),
  // Distance mode: one shared origin ("Office / meeting point" on shared
  // wheels), off by default and fully optional. Walking time to each
  // restaurant is computed from this point, not per-member.
  distanceEnabled: boolean("distanceEnabled").default(false).notNull(),
  originLat: decimal("originLat", { precision: 9, scale: 6 }),
  originLng: decimal("originLng", { precision: 9, scale: 6 }),
  originLabel: varchar("originLabel", { length: 64 }).default("Office"),
  // The wheel this one was copied from (wheels.copy), or null for an original.
  // There are no foreign keys anywhere in this schema, so this CAN point at a
  // deleted wheel — every reader has to tolerate an id that no longer resolves.
  // It exists so an owner can see their wheel was worth copying; the count is
  // `WHERE sourceWheelId = ?`, which is what the index below is for.
  sourceWheelId: int("sourceWheelId"),
  // Where this wheel eats, as the owner writes it ("信義區", "竹科", "公館").
  // Deliberately free text and not reverse-geocoded: it is the neighbourhood a
  // person names, which is rarely the administrative district an API returns,
  // and it avoids putting a second Google API behind an ops gate.
  areaLabel: varchar("areaLabel", { length: 64 }),
  // Two different questions that `isPublic` alone was answering as one:
  // isPublic = anyone with the LINK can open /w/:id (what it has always meant,
  // unchanged), listedInDirectory = it may also be FOUND by someone who was
  // never given the link. Added rather than folded into isPublic because every
  // existing public wheel was shared under the first promise and must not be
  // opted into the second by a migration.
  listedInDirectory: boolean("listedInDirectory").default(false).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull()
}, (t2) => ({
  // getWheelList reads owned wheels by ownerId; join-by-invite looks up inviteToken.
  ownerIdx: index("wheels_owner_idx").on(t2.ownerId),
  inviteTokenIdx: index("wheels_invite_token_idx").on(t2.inviteToken),
  // "How many wheels came from this one" — a plain count on a non-unique column.
  sourceIdx: index("wheels_source_idx").on(t2.sourceWheelId)
}));
var wheelMembers = mysqlTable("wheel_members", {
  id: int("id").autoincrement().primaryKey(),
  wheelId: int("wheelId").notNull(),
  userId: int("userId").notNull(),
  joinedAt: timestamp("joinedAt").defaultNow().notNull()
}, (t2) => ({
  // isWheelMember (WHERE wheelId AND userId) runs on every shared-wheel poll;
  // getWheelList reads a user's memberships (WHERE userId).
  wheelUserIdx: index("wheel_members_wheel_user_idx").on(t2.wheelId, t2.userId),
  userIdx: index("wheel_members_user_idx").on(t2.userId)
}));
var tags = mysqlTable("tags", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 64 }).notNull(),
  category: mysqlEnum("category", ["cuisine", "food_type", "custom"]).notNull(),
  color: varchar("color", { length: 32 }).notNull().default("#6366f1"),
  createdBy: int("createdBy"),
  // null = predefined system tag
  wheelId: int("wheelId"),
  // null = global/system tag; otherwise scoped to one wheel
  createdAt: timestamp("createdAt").defaultNow().notNull()
}, (t2) => ({
  // getTagsForWheel filters by wheelId (plus the null/global set).
  wheelIdx: index("tags_wheel_idx").on(t2.wheelId)
}));
var restaurants = mysqlTable("restaurants", {
  id: int("id").autoincrement().primaryKey(),
  wheelId: int("wheelId").notNull(),
  name: varchar("name", { length: 128 }).notNull(),
  notes: text("notes"),
  mapUrl: varchar("mapUrl", { length: 512 }),
  // optional Google Maps link for DIRECTIONS
  addedBy: int("addedBy").notNull(),
  primaryTagId: int("primaryTagId"),
  // determines wheel segment color
  // ── Located-place fields (P0 "located wheel"). placeId null + source="user"
  //    preserves the original user-typed restaurant as a subtype. ──
  placeId: varchar("placeId", { length: 256 }),
  // provider place id; null = user-typed
  lat: decimal("lat", { precision: 9, scale: 6 }),
  lng: decimal("lng", { precision: 9, scale: 6 }),
  address: varchar("address", { length: 512 }),
  priceLevel: int("priceLevel"),
  // 1..4 (nullable)
  cuisine: varchar("cuisine", { length: 64 }),
  // Weekly opening hours from Google Places (`periods`), evaluated by
  // shared/openHours.ts. null = unknown, which is KEPT on the wheel (never
  // treated as closed) — most wheels have hand-typed places with no hours.
  openHours: json("openHours"),
  // The place's own UTC offset (Places `utc_offset_minutes`), so "is it open now"
  // is answered in the restaurant's local time without a timezone database.
  utcOffsetMinutes: int("utcOffsetMinutes"),
  // When the hours above were last fetched — opening hours change, so this drives
  // the refresh cadence (stale rows get re-fetched, not trusted forever).
  hoursUpdatedAt: timestamp("hoursUpdatedAt"),
  source: mysqlEnum("source", ["provider", "user"]).default("user").notNull(),
  // Walking seconds from the wheel's distance-mode origin (shared/wheelDistance.ts,
  // server/distance.ts); null = distance mode is off, not yet computed, or this
  // restaurant has no resolvable location. Same value for every member — the
  // origin is per-wheel, not per-user.
  walkSeconds: int("walkSeconds"),
  // Google's own rating and review count, stored when the place is added or its
  // hours are refreshed; null for hand-typed places and rows added before these
  // columns existed (they fill in as hours refresh). Display only — the team's
  // own stars in restaurant_ratings are what weight the spin.
  googleRating: decimal("googleRating", { precision: 2, scale: 1 }),
  googleRatingCount: int("googleRatingCount"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull()
}, (t2) => ({
  // restaurants.list / stats / distance all scope by wheelId.
  wheelIdx: index("restaurants_wheel_idx").on(t2.wheelId)
}));
var restaurantTags = mysqlTable("restaurant_tags", {
  id: int("id").autoincrement().primaryKey(),
  restaurantId: int("restaurantId").notNull(),
  tagId: int("tagId").notNull()
}, (t2) => ({
  // The tag join loads all tags for a wheel's restaurants (WHERE restaurantId IN …);
  // tag filtering looks up rows by tagId.
  restaurantIdx: index("restaurant_tags_restaurant_idx").on(t2.restaurantId),
  tagIdx: index("restaurant_tags_tag_idx").on(t2.tagId)
}));
var restaurantRatings = mysqlTable("restaurant_ratings", {
  restaurantId: int("restaurantId").notNull(),
  userId: int("userId").notNull(),
  stars: int("stars").notNull(),
  // 1..5, enforced in shared/restaurantRating.ts
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull()
}, (t2) => ({ pk: primaryKey({ columns: [t2.restaurantId, t2.userId] }) }));
var spinHistory = mysqlTable("spin_history", {
  id: int("id").autoincrement().primaryKey(),
  wheelId: int("wheelId").notNull(),
  restaurantId: int("restaurantId").notNull(),
  spunBy: int("spunBy").notNull(),
  spunAt: timestamp("spunAt").defaultNow().notNull(),
  // If true, user manually re-enabled this restaurant before 3-day window expires
  manuallyReenabled: boolean("manuallyReenabled").default(false).notNull(),
  // True once someone pressed ACCEPT ("we're eating here"). Only accepted spins
  // exclude for the full window + notify the team; a rejected spin (re-spin / [x])
  // excludes only for the rest of the Taipei day (shared/exclusion.ts).
  accepted: boolean("accepted").default(false).notNull(),
  // RETIRED — kept only so existing rows are not destroyed. This was the
  // post-spin "how was it?" verdict, superseded by the per-member star ratings
  // in `restaurant_ratings` (see that table's note). Nothing reads or writes it
  // any more: `spins.rate`, `rateSpin` and `getLatestRatings` are gone, and the
  // weighting that this comment used to claim ("biases future spins") had
  // already moved to `applyStarWeights` long before. Do not build on it.
  rating: mysqlEnum("rating", ["loved", "ok", "never"]),
  // "We didn't end up going": set by the person who spun it. A skipped spin is
  // not a lunch — it excludes nothing and counts in no statistic
  // (shared/lunch.ts).
  skipped: boolean("skipped").default(false).notNull()
}, (t2) => ({
  // The hottest table: the latest spin (WHERE wheelId ORDER BY spunAt DESC, now
  // served by wheels.realtime), history, and exclusion all scope by wheelId +
  // recency; per-restaurant lookups go through restaurantIdx.
  wheelSpunAtIdx: index("spin_history_wheel_spun_at_idx").on(t2.wheelId, t2.spunAt),
  restaurantIdx: index("spin_history_restaurant_idx").on(t2.restaurantId)
}));
var notifications = mysqlTable("notifications", {
  id: int("id").autoincrement().primaryKey(),
  wheelId: int("wheelId").notNull(),
  spinId: int("spinId").notNull(),
  restaurantId: int("restaurantId").notNull(),
  actorUserId: int("actorUserId").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull()
}, (t2) => ({
  // The bell polls notifications per wheel, newest first.
  wheelCreatedIdx: index("notifications_wheel_created_idx").on(t2.wheelId, t2.createdAt)
}));
var wheelPresence = mysqlTable("wheel_presence", {
  wheelId: int("wheelId").notNull(),
  userId: int("userId").notNull(),
  name: text("name"),
  lastSeen: timestamp("lastSeen").defaultNow().notNull()
}, (t2) => ({ pk: primaryKey({ columns: [t2.wheelId, t2.userId] }) }));
var roundMarks = mysqlTable("round_marks", {
  wheelId: int("wheelId").notNull(),
  kind: mysqlEnum("kind", ["veto", "vote", "dietary"]).notNull(),
  refId: int("refId").notNull(),
  userId: int("userId").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull()
}, (t2) => ({ pk: primaryKey({ columns: [t2.wheelId, t2.kind, t2.refId, t2.userId] }) }));
var userDietary = mysqlTable("user_dietary", {
  userId: int("userId").notNull(),
  tagId: int("tagId").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull()
}, (t2) => ({ pk: primaryKey({ columns: [t2.userId, t2.tagId] }) }));

// shared/lunch.ts
var TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1e3;
var DAY_MS = 24 * 60 * 60 * 1e3;
function taipeiDayIndex(t2) {
  return Math.floor((t2.getTime() + TAIPEI_OFFSET_MS) / DAY_MS);
}
function startOfTaipeiDay(t2) {
  return new Date(taipeiDayIndex(t2) * DAY_MS - TAIPEI_OFFSET_MS);
}
function endOfTaipeiDay(t2) {
  return new Date((taipeiDayIndex(t2) + 1) * DAY_MS - TAIPEI_OFFSET_MS);
}
function bySpinOrder(a, b) {
  return a.spunAt.getTime() - b.spunAt.getTime() || a.id - b.id;
}
function classifySpins(rows) {
  const kinds = /* @__PURE__ */ new Map();
  const lastOfDay = /* @__PURE__ */ new Map();
  for (const row of rows) {
    const key = `${row.spunBy}:${taipeiDayIndex(row.spunAt)}`;
    const cur = lastOfDay.get(key);
    if (!cur || bySpinOrder(row, cur) > 0) lastOfDay.set(key, row);
  }
  for (const row of rows) {
    if (row.skipped) kinds.set(row.id, "skipped");
    else if (row.accepted) kinds.set(row.id, "lunch");
    else {
      const last = lastOfDay.get(`${row.spunBy}:${taipeiDayIndex(row.spunAt)}`);
      kinds.set(row.id, last?.id === row.id ? "lunch" : "respun");
    }
  }
  return kinds;
}
function lunchStats(rows) {
  const kinds = classifySpins(rows);
  const byRestaurant = /* @__PURE__ */ new Map();
  const days = /* @__PURE__ */ new Set();
  for (const row of rows) {
    if (kinds.get(row.id) !== "lunch") continue;
    days.add(taipeiDayIndex(row.spunAt));
    const cur = byRestaurant.get(row.restaurantId);
    if (!cur) byRestaurant.set(row.restaurantId, { lunchCount: 1, lastLunchAt: row.spunAt });
    else {
      cur.lunchCount++;
      if (row.spunAt > cur.lastLunchAt) cur.lastLunchAt = row.spunAt;
    }
  }
  return { byRestaurant, lunchDays: days.size, placesEaten: byRestaurant.size };
}
function todaysLunches(rows, now) {
  const today = taipeiDayIndex(now);
  const kinds = classifySpins(rows);
  return rows.filter((r) => taipeiDayIndex(r.spunAt) === today && kinds.get(r.id) === "lunch").sort(bySpinOrder);
}

// shared/realtimeState.ts
function push(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
function isActiveMark(row, now) {
  return taipeiDayIndex(new Date(row.createdAt)) === taipeiDayIndex(now);
}
function buildSessionState(rows, now) {
  const vetoes = /* @__PURE__ */ new Map();
  const votes = /* @__PURE__ */ new Map();
  for (const r of rows) {
    if (!isActiveMark(r, now)) continue;
    if (r.kind === "veto") push(vetoes, r.refId, r.userId);
    else if (r.kind === "vote") push(votes, r.refId, r.userId);
  }
  return {
    vetoes: Array.from(vetoes, ([restaurantId, userIds]) => ({ restaurantId, userIds })),
    votes: Array.from(votes, ([restaurantId, userIds]) => ({ restaurantId, userIds })),
    dietary: []
  };
}
function activePresence(rows, nowMs, ttlMs) {
  const cutoff = nowMs - ttlMs;
  return rows.filter((r) => new Date(r.lastSeen).getTime() >= cutoff).map((r) => ({ userId: r.userId, name: r.name }));
}

// server/_core/env.ts
var ENV = {
  appId: process.env.VITE_APP_ID ?? "",
  cookieSecret: process.env.JWT_SECRET ?? "",
  databaseUrl: process.env.DATABASE_URL ?? "",
  oAuthServerUrl: process.env.OAUTH_SERVER_URL ?? "",
  ownerOpenId: process.env.OWNER_OPEN_ID ?? "",
  isProduction: process.env.NODE_ENV === "production",
  forgeApiUrl: process.env.BUILT_IN_FORGE_API_URL ?? "",
  forgeApiKey: process.env.BUILT_IN_FORGE_API_KEY ?? "",
  // Self-hosted Google sign-in (replaces Manus OAuth).
  googleClientId: process.env.GOOGLE_CLIENT_ID ?? "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
  appOrigin: process.env.APP_ORIGIN ?? ""
};

// shared/exclusion.ts
var DEFAULT_EXCLUSION_DAYS = 3;
function computeExclusions(spins, opts = {}) {
  const now = opts.now ?? /* @__PURE__ */ new Date();
  const windowDays = opts.windowDays ?? DEFAULT_EXCLUSION_DAYS;
  if (windowDays <= 0) return [];
  const windowMs = windowDays * DAY_MS;
  const cutoff = new Date(now.getTime() - windowMs);
  const nowDay = taipeiDayIndex(now);
  const kinds = classifySpins(spins);
  const recent = spins.filter((s) => s.spunAt > cutoff).sort((a, b) => b.spunAt.getTime() - a.spunAt.getTime() || b.id - a.id);
  const seen = /* @__PURE__ */ new Set();
  const exclusions = [];
  for (const row of recent) {
    if (seen.has(row.restaurantId)) continue;
    seen.add(row.restaurantId);
    if (row.manuallyReenabled) continue;
    const kind = kinds.get(row.id);
    if (kind === "lunch") {
      exclusions.push({ restaurantId: row.restaurantId, excludedUntil: new Date(row.spunAt.getTime() + windowMs) });
    } else if (kind === "respun" && taipeiDayIndex(row.spunAt) === nowDay) {
      exclusions.push({ restaurantId: row.restaurantId, excludedUntil: endOfTaipeiDay(row.spunAt) });
    }
  }
  return exclusions;
}

// shared/stats.ts
function statsFromLunches(rests, lunches) {
  return rests.map((r) => {
    const l = lunches.byRestaurant.get(r.id);
    return { id: r.id, name: r.name, pickCount: l?.lunchCount ?? 0, lastPickedAt: l?.lastLunchAt ?? null };
  });
}

// shared/placeLink.ts
var PLACE_SITES = [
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
  "guide.michelin.com"
];
var GOOGLE = /^(?:www\.|maps\.)?google\.(?:com|com\.[a-z]{2}|co\.[a-z]{2}|[a-z]{2})$/;
function isGoogleMaps(u) {
  const onMaps = u.pathname === "/maps" || u.pathname.startsWith("/maps/");
  if (u.hostname === "goo.gl") return onMaps;
  if (u.hostname === "g.co") return u.pathname.startsWith("/kgs/");
  return GOOGLE.test(u.hostname) && (onMaps || u.hostname.startsWith("maps.") && u.pathname === "/");
}
function safePlaceLink(input) {
  const text2 = input?.trim();
  if (!text2) return null;
  let u;
  try {
    u = new URL(text2);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password || u.port) return null;
  const known = PLACE_SITES.some((site) => u.hostname === site || u.hostname.endsWith(`.${site}`));
  if (!known && !isGoogleMaps(u)) return null;
  if (Array.from(u.searchParams.values()).some((v) => /^\s*(?:https?:)?\/\//i.test(v))) return null;
  return text2.replace(/^http:/i, "https:");
}

// shared/publicWheel.ts
function toPublicWheel(w) {
  return { id: w.id, name: w.name, isPublic: w.isPublic, exclusionDays: w.exclusionDays };
}
function toPublicRestaurant(r) {
  return {
    id: r.id,
    name: r.name,
    notes: r.notes,
    mapUrl: safePlaceLink(r.mapUrl),
    tags: r.tags.map((t2) => ({ id: t2.id, name: t2.name, color: t2.color, category: t2.category }))
  };
}
function rankPopularWheels(publicWheels, spinCounts, restaurantCounts, limit) {
  return publicWheels.map((w) => ({
    id: w.id,
    name: w.name,
    spinCount: spinCounts.get(w.id) ?? 0,
    restaurantCount: restaurantCounts.get(w.id) ?? 0
  })).sort(
    (a, b) => b.spinCount - a.spinCount || b.restaurantCount - a.restaurantCount || a.id - b.id
  ).slice(0, Math.max(0, limit));
}

// server/dbPool.ts
import { createPool } from "mysql2";
var IDLE_LIMIT_MS = 3e4;
function createDbPool(uri) {
  return createPool({ uri, connectionLimit: 10, maxIdle: 9, idleTimeout: IDLE_LIMIT_MS, enableKeepAlive: true });
}
function dropIdle(pool, now = Date.now()) {
  const free = pool._freeConnections;
  if (!free) return;
  for (let i = free.length - 1; i >= 0; i--) {
    const c = free.get(i);
    if (c && now - c.lastActiveTime > IDLE_LIMIT_MS) c.destroy();
  }
}

// server/db.ts
var _db = null;
var _pool = null;
async function getDb() {
  if (!_db && process.env.DATABASE_URL) {
    try {
      _pool = createDbPool(process.env.DATABASE_URL);
      _db = drizzle(_pool);
    } catch (error) {
      console.warn("[Database] Failed to connect:", error);
      _db = null;
    }
  }
  if (_pool) dropIdle(_pool);
  return _db;
}
async function upsertUser(user) {
  if (!user.openId) throw new Error("User openId is required for upsert");
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot upsert user: database not available");
    return;
  }
  const values = { openId: user.openId };
  const updateSet = {};
  const textFields = ["name", "email", "loginMethod"];
  for (const field of textFields) {
    const value = user[field];
    if (value === void 0) continue;
    const normalized = value ?? null;
    values[field] = normalized;
    updateSet[field] = normalized;
  }
  if (user.lastSignedIn !== void 0) {
    values.lastSignedIn = user.lastSignedIn;
    updateSet.lastSignedIn = user.lastSignedIn;
  }
  if (user.role !== void 0) {
    values.role = user.role;
    updateSet.role = user.role;
  } else if (user.openId === ENV.ownerOpenId) {
    values.role = "admin";
    updateSet.role = "admin";
  }
  if (!values.lastSignedIn) values.lastSignedIn = /* @__PURE__ */ new Date();
  if (Object.keys(updateSet).length === 0) updateSet.lastSignedIn = /* @__PURE__ */ new Date();
  await db.insert(users).values(values).onDuplicateKeyUpdate({ set: updateSet });
}
async function getUserByOpenId(openId) {
  const db = await getDb();
  if (!db) return void 0;
  const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1);
  return result[0];
}
async function getUserById(id) {
  const db = await getDb();
  if (!db) return void 0;
  const result = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, id)).limit(1);
  return result[0];
}
async function setUserDefaultWheel(userId, wheelId) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(users).set({ defaultWheelId: wheelId }).where(eq(users.id, userId));
}
async function createWheel(ownerId, name, isShared, isPublic, inviteToken, exclusionDays = DEFAULT_EXCLUSION_DAYS, fairnessMode = false, rotateCuisines = false) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const result = await db.insert(wheels).values({ ownerId, name, isShared, isPublic, inviteToken: inviteToken ?? null, exclusionDays, fairnessMode, rotateCuisines });
  return result[0].insertId;
}
async function getWheelById(id) {
  const db = await getDb();
  if (!db) return void 0;
  const result = await db.select().from(wheels).where(eq(wheels.id, id)).limit(1);
  return result[0];
}
async function getWheelCopyCount(sourceWheelId) {
  const db = await getDb();
  if (!db) return 0;
  const rows = await db.select({ n: sql`count(*)` }).from(wheels).where(eq(wheels.sourceWheelId, sourceWheelId));
  return Number(rows[0]?.n ?? 0);
}
async function getWheelByInviteToken(token) {
  const db = await getDb();
  if (!db) return void 0;
  const result = await db.select().from(wheels).where(eq(wheels.inviteToken, token)).limit(1);
  return result[0];
}
async function getPopularPublicWheels(limit) {
  const db = await getDb();
  if (!db) return [];
  const pub = await db.select({ id: wheels.id, name: wheels.name }).from(wheels).where(eq(wheels.isPublic, true));
  if (pub.length === 0) return [];
  const ids = pub.map((w) => w.id);
  const spinRows = await db.select({ wheelId: spinHistory.wheelId, c: sql`count(*)` }).from(spinHistory).where(inArray(spinHistory.wheelId, ids)).groupBy(spinHistory.wheelId);
  const restRows = await db.select({ wheelId: restaurants.wheelId, c: sql`count(*)` }).from(restaurants).where(inArray(restaurants.wheelId, ids)).groupBy(restaurants.wheelId);
  const spinCounts = new Map(spinRows.map((r) => [r.wheelId, Number(r.c)]));
  const restCounts = new Map(restRows.map((r) => [r.wheelId, Number(r.c)]));
  return rankPopularWheels(pub, spinCounts, restCounts, limit);
}
async function getUserWheels(userId) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select().from(wheels).where(
    or(
      eq(wheels.ownerId, userId),
      inArray(
        wheels.id,
        db.select({ id: wheelMembers.wheelId }).from(wheelMembers).where(eq(wheelMembers.userId, userId))
      )
    )
  );
  const owned = rows.filter((w) => w.ownerId === userId);
  const joined = rows.filter((w) => w.ownerId !== userId);
  return [...owned, ...joined];
}
async function updateWheel(id, data) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(wheels).set(data).where(eq(wheels.id, id));
}
async function setWheelOrigin(id, data) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(wheels).set({
    distanceEnabled: data.distanceEnabled,
    originLat: data.originLat == null ? null : String(data.originLat),
    originLng: data.originLng == null ? null : String(data.originLng),
    originLabel: data.originLabel
  }).where(eq(wheels.id, id));
}
async function deleteWheel(id) {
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
  await db.update(users).set({ defaultWheelId: null }).where(eq(users.defaultWheelId, id));
}
async function deleteUserAccount(userId) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const owned = await db.select({ id: wheels.id }).from(wheels).where(eq(wheels.ownerId, userId));
  for (const wheel of owned) await deleteWheel(wheel.id);
  const joinedRestaurants = await db.select({ id: restaurants.id }).from(restaurants).innerJoin(wheelMembers, eq(wheelMembers.wheelId, restaurants.wheelId)).where(eq(wheelMembers.userId, userId));
  const ratedIds = Array.from(new Set(joinedRestaurants.map((r) => r.id)));
  if (ratedIds.length > 0) {
    await db.delete(restaurantRatings).where(
      and(eq(restaurantRatings.userId, userId), inArray(restaurantRatings.restaurantId, ratedIds))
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
async function getOwnedTeamWheels(userId) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ wheelId: wheels.id, wheelName: wheels.name, memberId: users.id, memberName: users.name, memberEmail: users.email }).from(wheels).innerJoin(wheelMembers, eq(wheelMembers.wheelId, wheels.id)).innerJoin(users, eq(users.id, wheelMembers.userId)).where(eq(wheels.ownerId, userId));
  const byWheel = /* @__PURE__ */ new Map();
  for (const r of rows) {
    let w = byWheel.get(r.wheelId);
    if (!w) byWheel.set(r.wheelId, w = { id: r.wheelId, name: r.wheelName, members: [] });
    w.members.push({ userId: r.memberId, name: r.memberName, email: r.memberEmail });
  }
  return Array.from(byWheel.values());
}
async function transferWheelOwnership(wheelId, fromUserId, toUserId) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const [wheel, member] = await Promise.all([
    getWheelById(wheelId),
    db.select({ id: wheelMembers.id }).from(wheelMembers).where(and(eq(wheelMembers.wheelId, wheelId), eq(wheelMembers.userId, toUserId))).limit(1)
  ]);
  if (!wheel || wheel.ownerId !== fromUserId || member.length === 0) return false;
  await db.update(wheels).set({ ownerId: toUserId }).where(eq(wheels.id, wheelId));
  await db.insert(wheelMembers).values({ wheelId, userId: fromUserId });
  await db.delete(wheelMembers).where(and(eq(wheelMembers.wheelId, wheelId), eq(wheelMembers.userId, toUserId)));
  return true;
}
async function isWheelMember(wheelId, userId) {
  const db = await getDb();
  if (!db) return false;
  const wheel = await getWheelById(wheelId);
  if (!wheel) return false;
  if (wheel.ownerId === userId) return true;
  const result = await db.select().from(wheelMembers).where(and(eq(wheelMembers.wheelId, wheelId), eq(wheelMembers.userId, userId))).limit(1);
  return result.length > 0;
}
async function addWheelMember(wheelId, userId) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const existing = await db.select().from(wheelMembers).where(and(eq(wheelMembers.wheelId, wheelId), eq(wheelMembers.userId, userId))).limit(1);
  if (existing.length > 0) return;
  await db.insert(wheelMembers).values({ wheelId, userId });
}
async function leaveWheel(wheelId, userId) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const wheel = await getWheelById(wheelId);
  if (!wheel || wheel.ownerId === userId) return false;
  await db.delete(roundMarks).where(and(eq(roundMarks.wheelId, wheelId), eq(roundMarks.userId, userId)));
  await db.delete(wheelPresence).where(and(eq(wheelPresence.wheelId, wheelId), eq(wheelPresence.userId, userId)));
  await db.delete(wheelMembers).where(and(eq(wheelMembers.wheelId, wheelId), eq(wheelMembers.userId, userId)));
  await db.update(users).set({ defaultWheelId: null }).where(and(eq(users.id, userId), eq(users.defaultWheelId, wheelId)));
  return true;
}
async function getWheelMembers(wheelId) {
  const db = await getDb();
  if (!db) return [];
  return db.select({ id: wheelMembers.id, userId: wheelMembers.userId, joinedAt: wheelMembers.joinedAt, name: users.name, email: users.email }).from(wheelMembers).innerJoin(users, eq(wheelMembers.userId, users.id)).where(eq(wheelMembers.wheelId, wheelId));
}
async function getTagsForWheel(wheelId) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(tags).where(or(isNull(tags.wheelId), eq(tags.wheelId, wheelId)));
}
async function createCustomTag(name, createdBy, wheelId, category = "custom") {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const colors = ["#f43f5e", "#fb923c", "#facc15", "#4ade80", "#22d3ee", "#818cf8", "#e879f9", "#94a3b8"];
  const color = colors[name.charCodeAt(0) % colors.length];
  const result = await db.insert(tags).values({ name, category, color, createdBy, wheelId });
  return result[0].insertId;
}
async function getRestaurantsByWheel(wheelId) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({
    restaurant: restaurants,
    tagId: tags.id,
    tagName: tags.name,
    tagColor: tags.color,
    tagCategory: tags.category
  }).from(restaurants).leftJoin(restaurantTags, eq(restaurantTags.restaurantId, restaurants.id)).leftJoin(tags, eq(restaurantTags.tagId, tags.id)).where(eq(restaurants.wheelId, wheelId)).orderBy(restaurants.id);
  const byId = /* @__PURE__ */ new Map();
  for (const row of rows) {
    let entry = byId.get(row.restaurant.id);
    if (!entry) {
      entry = shapeRestaurant(row.restaurant);
      byId.set(row.restaurant.id, entry);
    }
    if (row.tagId != null) {
      entry.tags.push({ id: row.tagId, name: row.tagName, color: row.tagColor, category: row.tagCategory });
    }
  }
  return Array.from(byId.values());
}
function shapeRestaurant(r) {
  return { ...r, tags: [] };
}
function googleRatingValue(rating) {
  return rating != null && rating >= 1 && rating <= 5 ? rating.toFixed(1) : null;
}
async function addRestaurant(wheelId, addedBy, name, notes, tagIds, mapUrl = null, place = null) {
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
    ...place ? {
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
      source: "provider"
    } : {}
  });
  const restaurantId = result[0].insertId;
  if (tagIds.length > 0) {
    await db.insert(restaurantTags).values(tagIds.map((tagId) => ({ restaurantId, tagId })));
  }
  return restaurantId;
}
async function getWheelPlaceIds(wheelId) {
  const db = await getDb();
  if (!db) return /* @__PURE__ */ new Set();
  const rows = await db.select({ placeId: restaurants.placeId }).from(restaurants).where(eq(restaurants.wheelId, wheelId));
  const ids = /* @__PURE__ */ new Set();
  for (const r of rows) if (r.placeId) ids.add(r.placeId);
  return ids;
}
async function addProviderRestaurants(wheelId, addedBy, rows) {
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
      source: "provider"
    }))
  );
  const inserted = await db.select({ id: restaurants.id, placeId: restaurants.placeId }).from(restaurants).where(
    and(
      eq(restaurants.wheelId, wheelId),
      inArray(restaurants.placeId, rows.map((r) => r.place.placeId))
    )
  );
  const idByPlace = new Map(
    inserted.flatMap((r) => r.placeId ? [[r.placeId, r.id]] : [])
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
async function copyWheelRestaurants(fromWheelId, toWheelId, addedBy, opts = {}) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const source = await db.select().from(restaurants).where(eq(restaurants.wheelId, fromWheelId));
  if (source.length === 0) return 0;
  const sourceTags = await db.select({ restaurantId: restaurantTags.restaurantId, tagId: restaurantTags.tagId }).from(restaurantTags).where(inArray(restaurantTags.restaurantId, source.map((r) => r.id)));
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
      walkSeconds: opts.copyWalkSeconds ? r.walkSeconds : null
    }))
  );
  const inserted = await db.select({ id: restaurants.id }).from(restaurants).where(eq(restaurants.wheelId, toWheelId)).orderBy(restaurants.id);
  if (inserted.length !== source.length) return inserted.length;
  const newIdByOldId = new Map(source.map((r, i) => [r.id, inserted[i].id]));
  const tagRows = sourceTags.flatMap((t2) => {
    const newId = newIdByOldId.get(t2.restaurantId);
    return newId == null ? [] : [{ restaurantId: newId, tagId: t2.tagId }];
  });
  if (tagRows.length > 0) await db.insert(restaurantTags).values(tagRows);
  return source.length;
}
async function addRestaurants(wheelId, addedBy, names) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  if (names.length === 0) return 0;
  await db.insert(restaurants).values(names.map((name) => ({ wheelId, addedBy, name, notes: null })));
  return names.length;
}
async function updateRestaurant(id, name, notes, tagIds, mapUrl = null) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const primaryTagId = tagIds[0] ?? null;
  await db.update(restaurants).set({ name, notes, mapUrl, primaryTagId }).where(eq(restaurants.id, id));
  await db.delete(restaurantTags).where(eq(restaurantTags.restaurantId, id));
  if (tagIds.length > 0) {
    await db.insert(restaurantTags).values(tagIds.map((tagId) => ({ restaurantId: id, tagId })));
  }
}
async function deleteRestaurant(id) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.delete(restaurantTags).where(eq(restaurantTags.restaurantId, id));
  await db.delete(restaurants).where(eq(restaurants.id, id));
}
async function setRestaurantCoords(id, lat, lng, address) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(restaurants).set({ lat: String(lat), lng: String(lng), address: address ?? void 0 }).where(eq(restaurants.id, id));
}
async function setRestaurantWalkSeconds(id, walkSeconds) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(restaurants).set({ walkSeconds }).where(eq(restaurants.id, id));
}
async function getRestaurantById(id) {
  const db = await getDb();
  if (!db) return void 0;
  const result = await db.select().from(restaurants).where(eq(restaurants.id, id)).limit(1);
  return result[0];
}
async function setRestaurantHours(id, openHours, utcOffsetMinutes, google) {
  const db = await getDb();
  if (!db) return;
  await db.update(restaurants).set({
    openHours: openHours ?? null,
    utcOffsetMinutes,
    hoursUpdatedAt: /* @__PURE__ */ new Date(),
    // Only when this refresh asked for them — never blanks a stored rating.
    ...google && google.rating != null ? { googleRating: googleRatingValue(google.rating), googleRatingCount: google.ratingCount } : {}
  }).where(eq(restaurants.id, id));
}
async function setRestaurantPlaceId(id, placeId) {
  const db = await getDb();
  if (!db) return;
  await db.update(restaurants).set({ placeId }).where(eq(restaurants.id, id));
}
async function getRestaurantsNeedingHours(wheelId, staleAfterMs) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({
    id: restaurants.id,
    placeId: restaurants.placeId,
    mapUrl: restaurants.mapUrl,
    hoursUpdatedAt: restaurants.hoursUpdatedAt,
    googleRating: restaurants.googleRating
  }).from(restaurants).where(eq(restaurants.wheelId, wheelId));
  const cutoff = Date.now() - staleAfterMs;
  return rows.filter(
    (r) => (r.placeId || r.mapUrl) && (!r.hoursUpdatedAt || new Date(r.hoursUpdatedAt).getTime() < cutoff)
  );
}
async function upsertRestaurantRating(restaurantId, userId, stars) {
  const db = await getDb();
  if (!db) return;
  await db.insert(restaurantRatings).values({ restaurantId, userId, stars }).onDuplicateKeyUpdate({ set: { stars } });
}
async function getWheelRatingRows(wheelId) {
  const db = await getDb();
  if (!db) return [];
  return db.select({
    restaurantId: restaurantRatings.restaurantId,
    userId: restaurantRatings.userId,
    stars: restaurantRatings.stars
  }).from(restaurantRatings).innerJoin(restaurants, eq(restaurantRatings.restaurantId, restaurants.id)).where(eq(restaurants.wheelId, wheelId));
}
async function recordSpin(wheelId, restaurantId, spunBy) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const result = await db.insert(spinHistory).values({ wheelId, restaurantId, spunBy, spunAt: /* @__PURE__ */ new Date() });
  return result[0].insertId;
}
async function getSpinHistory(wheelId) {
  const db = await getDb();
  if (!db) return [];
  return db.select({
    id: spinHistory.id,
    restaurantId: spinHistory.restaurantId,
    restaurantName: restaurants.name,
    spunBy: spinHistory.spunBy,
    spunByName: users.name,
    spunAt: spinHistory.spunAt,
    manuallyReenabled: spinHistory.manuallyReenabled,
    accepted: spinHistory.accepted,
    skipped: spinHistory.skipped
  }).from(spinHistory).innerJoin(restaurants, eq(spinHistory.restaurantId, restaurants.id)).innerJoin(users, eq(spinHistory.spunBy, users.id)).where(eq(spinHistory.wheelId, wheelId)).orderBy(sql`${spinHistory.spunAt} DESC`);
}
async function getExclusions(wheelId, windowDays) {
  const db = await getDb();
  if (!db || windowDays <= 0) return /* @__PURE__ */ new Map();
  const cutoff = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1e3);
  const recent = await db.select({
    id: spinHistory.id,
    restaurantId: spinHistory.restaurantId,
    spunBy: spinHistory.spunBy,
    spunAt: spinHistory.spunAt,
    manuallyReenabled: spinHistory.manuallyReenabled,
    accepted: spinHistory.accepted,
    skipped: spinHistory.skipped
  }).from(spinHistory).where(and(eq(spinHistory.wheelId, wheelId), sql`${spinHistory.spunAt} > ${cutoff}`));
  const exclusions = computeExclusions(recent, { windowDays });
  return new Map(exclusions.map((e) => [e.restaurantId, e.excludedUntil]));
}
async function reenableRestaurant(wheelId, restaurantId, windowDays) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const cutoff = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1e3);
  await db.update(spinHistory).set({ manuallyReenabled: true }).where(and(eq(spinHistory.wheelId, wheelId), eq(spinHistory.restaurantId, restaurantId), sql`${spinHistory.spunAt} > ${cutoff}`));
}
async function markSpinSkipped(spinId, wheelId, userId) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const result = await db.update(spinHistory).set({ skipped: true }).where(and(eq(spinHistory.id, spinId), eq(spinHistory.wheelId, wheelId), eq(spinHistory.spunBy, userId)));
  return (result[0]?.affectedRows ?? 0) > 0;
}
async function acceptSpin(spinId, wheelId, actorUserId) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const rows = await db.select({ restaurantId: spinHistory.restaurantId, accepted: spinHistory.accepted }).from(spinHistory).where(and(eq(spinHistory.id, spinId), eq(spinHistory.wheelId, wheelId), eq(spinHistory.spunBy, actorUserId))).limit(1);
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
async function releaseAcceptedSpin(spinId, wheelId, userId) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(spinHistory).set({ accepted: false }).where(and(eq(spinHistory.id, spinId), eq(spinHistory.wheelId, wheelId), eq(spinHistory.spunBy, userId)));
}
async function getNotificationsForUser(userId, limit = 20) {
  const db = await getDb();
  if (!db) return [];
  const [wheels_, meRows] = await Promise.all([
    getUserWheels(userId),
    db.select({ readAt: users.lastReadNotificationAt }).from(users).where(eq(users.id, userId)).limit(1)
  ]);
  const wheelIds = wheels_.map((w) => w.id);
  if (wheelIds.length === 0) return [];
  const readAt = meRows[0]?.readAt ?? null;
  const rows = await db.select({
    id: notifications.id,
    wheelId: notifications.wheelId,
    wheelName: wheels.name,
    restaurantId: notifications.restaurantId,
    restaurantName: restaurants.name,
    mapUrl: restaurants.mapUrl,
    actorName: users.name,
    createdAt: notifications.createdAt
  }).from(notifications).innerJoin(wheels, eq(notifications.wheelId, wheels.id)).innerJoin(restaurants, eq(notifications.restaurantId, restaurants.id)).innerJoin(users, eq(notifications.actorUserId, users.id)).where(and(inArray(notifications.wheelId, wheelIds), sql`${notifications.actorUserId} <> ${userId}`)).orderBy(desc(notifications.createdAt)).limit(limit);
  return rows.map((r) => ({ ...r, unread: readAt == null || r.createdAt > readAt }));
}
async function markNotificationsRead(userId) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(users).set({ lastReadNotificationAt: /* @__PURE__ */ new Date() }).where(eq(users.id, userId));
}
async function getSpinFacts(wheelId) {
  const db = await getDb();
  if (!db) return [];
  return db.select({
    id: spinHistory.id,
    restaurantId: spinHistory.restaurantId,
    spunBy: spinHistory.spunBy,
    spunAt: spinHistory.spunAt,
    accepted: spinHistory.accepted,
    skipped: spinHistory.skipped
  }).from(spinHistory).where(eq(spinHistory.wheelId, wheelId));
}
async function getRestaurantStats(wheelId) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const [rests, spins] = await Promise.all([
    db.select({ id: restaurants.id, name: restaurants.name }).from(restaurants).where(eq(restaurants.wheelId, wheelId)),
    getSpinFacts(wheelId)
  ]);
  return statsFromLunches(rests, lunchStats(spins));
}
async function pingPresence(wheelId, userId, name) {
  const db = await getDb();
  if (!db) return;
  const now = /* @__PURE__ */ new Date();
  await db.insert(wheelPresence).values({ wheelId, userId, name, lastSeen: now }).onDuplicateKeyUpdate({ set: { lastSeen: now, name } });
}
async function getActivePresence(wheelId, cutoff) {
  const db = await getDb();
  if (!db) return [];
  return db.select({ userId: wheelPresence.userId, name: wheelPresence.name, lastSeen: wheelPresence.lastSeen }).from(wheelPresence).where(and(eq(wheelPresence.wheelId, wheelId), gte(wheelPresence.lastSeen, cutoff)));
}
async function placeRoundMark(wheelId, kind, refId, userId) {
  const db = await getDb();
  if (!db) return;
  const now = /* @__PURE__ */ new Date();
  await db.insert(roundMarks).values({ wheelId, kind, refId, userId, createdAt: now }).onDuplicateKeyUpdate({ set: { createdAt: now } });
}
async function removeRoundMark(wheelId, kind, refId, userId) {
  const db = await getDb();
  if (!db) return;
  await db.delete(roundMarks).where(
    and(
      eq(roundMarks.wheelId, wheelId),
      eq(roundMarks.kind, kind),
      eq(roundMarks.refId, refId),
      eq(roundMarks.userId, userId)
    )
  );
}
async function toggleRoundMark(wheelId, kind, refId, userId) {
  const db = await getDb();
  if (!db) return;
  const where = and(
    eq(roundMarks.wheelId, wheelId),
    eq(roundMarks.kind, kind),
    eq(roundMarks.refId, refId),
    eq(roundMarks.userId, userId)
  );
  const now = /* @__PURE__ */ new Date();
  const existing = await db.select({ createdAt: roundMarks.createdAt }).from(roundMarks).where(where).limit(1);
  if (existing.length > 0 && isActiveMark(existing[0], now)) {
    await db.delete(roundMarks).where(where);
  } else {
    await db.insert(roundMarks).values({ wheelId, kind, refId, userId, createdAt: now }).onDuplicateKeyUpdate({ set: { createdAt: now } });
  }
}
async function setRoundMark(wheelId, kind, refId, userId, on) {
  if (on === void 0) return toggleRoundMark(wheelId, kind, refId, userId);
  if (on) return placeRoundMark(wheelId, kind, refId, userId);
  return removeRoundMark(wheelId, kind, refId, userId);
}
var takesVotes = and(eq(wheels.isShared, true), eq(wheels.votingEnabled, true));
async function getRoundMarks(wheelId) {
  const db = await getDb();
  if (!db) return [];
  const since = new Date(Date.now() - 48 * 60 * 60 * 1e3);
  return db.select({ kind: roundMarks.kind, refId: roundMarks.refId, userId: roundMarks.userId, createdAt: roundMarks.createdAt }).from(roundMarks).innerJoin(wheels, and(eq(wheels.id, roundMarks.wheelId), takesVotes)).where(and(eq(roundMarks.wheelId, wheelId), gte(roundMarks.createdAt, since), inArray(roundMarks.kind, ["veto", "vote"])));
}
async function getUserDietary(userId) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ tagId: userDietary.tagId }).from(userDietary).where(eq(userDietary.userId, userId));
  return rows.map((r) => r.tagId);
}
async function setUserDietary(userId, tagIds) {
  const db = await getDb();
  if (!db) return;
  const unique = Array.from(new Set(tagIds));
  await db.delete(userDietary).where(
    unique.length > 0 ? and(eq(userDietary.userId, userId), sql`${userDietary.tagId} NOT IN (${sql.join(unique.map((id) => sql`${id}`), sql`, `)})`) : eq(userDietary.userId, userId)
  );
  if (unique.length > 0) {
    await db.insert(userDietary).values(unique.map((tagId) => ({ userId, tagId }))).onDuplicateKeyUpdate({ set: { tagId: sql`${userDietary.tagId}` } });
  }
}
async function getPresentDietary(wheelId, since, spinnerId) {
  const db = await getDb();
  if (!db) return { prefs: [], presentUserIds: [] };
  const here = gte(wheelPresence.lastSeen, since);
  const rows = await db.select({ userId: userDietary.userId, tagId: userDietary.tagId, lastSeen: wheelPresence.lastSeen }).from(userDietary).leftJoin(wheelPresence, and(eq(wheelPresence.userId, userDietary.userId), eq(wheelPresence.wheelId, wheelId))).where(spinnerId != null ? or(here, eq(userDietary.userId, spinnerId)) : here);
  const sinceMs = since.getTime();
  return {
    prefs: rows.map((r) => ({ userId: r.userId, tagId: r.tagId })),
    presentUserIds: Array.from(new Set(rows.filter((r) => r.lastSeen && new Date(r.lastSeen).getTime() >= sinceMs).map((r) => r.userId)))
  };
}
async function clearRoundVotes(wheelId) {
  const db = await getDb();
  if (!db) return;
  await db.delete(roundMarks).where(and(eq(roundMarks.wheelId, wheelId), eq(roundMarks.kind, "vote")));
}
async function clearRoundMarks(wheelId) {
  const db = await getDb();
  if (!db) return;
  await db.delete(roundMarks).where(and(eq(roundMarks.wheelId, wheelId), inArray(roundMarks.kind, ["veto", "vote"])));
}
async function getSpinsSince(wheelId, since) {
  const db = await getDb();
  if (!db) return [];
  return db.select({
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
    mapUrl: restaurants.mapUrl
  }).from(spinHistory).innerJoin(restaurants, eq(spinHistory.restaurantId, restaurants.id)).innerJoin(users, eq(spinHistory.spunBy, users.id)).where(and(eq(spinHistory.wheelId, wheelId), gte(spinHistory.spunAt, since)));
}

// server/_core/cookies.ts
function isSecureRequest(req) {
  if (req.protocol === "https") return true;
  const forwardedProto = req.headers["x-forwarded-proto"];
  if (!forwardedProto) return false;
  const protoList = Array.isArray(forwardedProto) ? forwardedProto : forwardedProto.split(",");
  return protoList.some((proto) => proto.trim().toLowerCase() === "https");
}
function getSessionCookieOptions(req) {
  return {
    httpOnly: true,
    path: "/",
    sameSite: "none",
    secure: isSecureRequest(req)
  };
}

// shared/_core/errors.ts
var HttpError = class extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
    this.name = "HttpError";
  }
};
var ForbiddenError = (msg) => new HttpError(403, msg);

// server/_core/sdk.ts
import axios from "axios";
import { parse as parseCookieHeader } from "cookie";
import { SignJWT, jwtVerify } from "jose";
var isNonEmptyString = (value) => typeof value === "string" && value.length > 0;
var EXCHANGE_TOKEN_PATH = `/webdev.v1.WebDevAuthPublicService/ExchangeToken`;
var GET_USER_INFO_PATH = `/webdev.v1.WebDevAuthPublicService/GetUserInfo`;
var GET_USER_INFO_WITH_JWT_PATH = `/webdev.v1.WebDevAuthPublicService/GetUserInfoWithJwt`;
var OAuthService = class {
  constructor(client) {
    this.client = client;
    console.log("[OAuth] Initialized with baseURL:", ENV.oAuthServerUrl);
    if (!ENV.oAuthServerUrl) {
      console.error(
        "[OAuth] ERROR: OAUTH_SERVER_URL is not configured! Set OAUTH_SERVER_URL environment variable."
      );
    }
  }
  decodeState(state) {
    const redirectUri2 = atob(state);
    return redirectUri2;
  }
  async getTokenByCode(code, state) {
    const payload = {
      clientId: ENV.appId,
      grantType: "authorization_code",
      code,
      redirectUri: this.decodeState(state)
    };
    const { data } = await this.client.post(
      EXCHANGE_TOKEN_PATH,
      payload
    );
    return data;
  }
  async getUserInfoByToken(token) {
    const { data } = await this.client.post(
      GET_USER_INFO_PATH,
      {
        accessToken: token.accessToken
      }
    );
    return data;
  }
};
var createOAuthHttpClient = () => axios.create({
  baseURL: ENV.oAuthServerUrl,
  timeout: AXIOS_TIMEOUT_MS
});
var SDKServer = class {
  client;
  oauthService;
  constructor(client = createOAuthHttpClient()) {
    this.client = client;
    this.oauthService = new OAuthService(this.client);
  }
  deriveLoginMethod(platforms, fallback) {
    if (fallback && fallback.length > 0) return fallback;
    if (!Array.isArray(platforms) || platforms.length === 0) return null;
    const set = new Set(
      platforms.filter((p) => typeof p === "string")
    );
    if (set.has("REGISTERED_PLATFORM_EMAIL")) return "email";
    if (set.has("REGISTERED_PLATFORM_GOOGLE")) return "google";
    if (set.has("REGISTERED_PLATFORM_APPLE")) return "apple";
    if (set.has("REGISTERED_PLATFORM_MICROSOFT") || set.has("REGISTERED_PLATFORM_AZURE"))
      return "microsoft";
    if (set.has("REGISTERED_PLATFORM_GITHUB")) return "github";
    const first = Array.from(set)[0];
    return first ? first.toLowerCase() : null;
  }
  /**
   * Exchange OAuth authorization code for access token
   * @example
   * const tokenResponse = await sdk.exchangeCodeForToken(code, state);
   */
  async exchangeCodeForToken(code, state) {
    return this.oauthService.getTokenByCode(code, state);
  }
  /**
   * Get user information using access token
   * @example
   * const userInfo = await sdk.getUserInfo(tokenResponse.accessToken);
   */
  async getUserInfo(accessToken) {
    const data = await this.oauthService.getUserInfoByToken({
      accessToken
    });
    const loginMethod = this.deriveLoginMethod(
      data?.platforms,
      data?.platform ?? data.platform ?? null
    );
    return {
      ...data,
      platform: loginMethod,
      loginMethod
    };
  }
  parseCookies(cookieHeader) {
    if (!cookieHeader) {
      return /* @__PURE__ */ new Map();
    }
    const parsed = parseCookieHeader(cookieHeader);
    return new Map(Object.entries(parsed));
  }
  getSessionSecret() {
    const secret = ENV.cookieSecret;
    return new TextEncoder().encode(secret);
  }
  /**
   * Create a session token for a Manus user openId
   * @example
   * const sessionToken = await sdk.createSessionToken(userInfo.openId);
   */
  async createSessionToken(openId, options = {}) {
    return this.signSession(
      {
        openId,
        appId: ENV.appId,
        name: options.name || ""
      },
      options
    );
  }
  async signSession(payload, options = {}) {
    const issuedAt = Date.now();
    const expiresInMs = options.expiresInMs ?? ONE_YEAR_MS;
    const expirationSeconds = Math.floor((issuedAt + expiresInMs) / 1e3);
    const secretKey = this.getSessionSecret();
    return new SignJWT({
      openId: payload.openId,
      appId: payload.appId,
      name: payload.name
    }).setProtectedHeader({ alg: "HS256", typ: "JWT" }).setExpirationTime(expirationSeconds).sign(secretKey);
  }
  async verifySession(cookieValue) {
    if (!cookieValue) {
      console.warn("[Auth] Missing session cookie");
      return null;
    }
    try {
      const secretKey = this.getSessionSecret();
      const { payload } = await jwtVerify(cookieValue, secretKey, {
        algorithms: ["HS256"]
      });
      const { openId, appId, name } = payload;
      if (!isNonEmptyString(openId) || !isNonEmptyString(appId) || !isNonEmptyString(name)) {
        console.warn("[Auth] Session payload missing required fields");
        return null;
      }
      return {
        openId,
        appId,
        name
      };
    } catch (error) {
      console.warn("[Auth] Session verification failed", String(error));
      return null;
    }
  }
  async getUserInfoWithJwt(jwtToken) {
    const payload = {
      jwtToken,
      projectId: ENV.appId
    };
    const { data } = await this.client.post(
      GET_USER_INFO_WITH_JWT_PATH,
      payload
    );
    const loginMethod = this.deriveLoginMethod(
      data?.platforms,
      data?.platform ?? data.platform ?? null
    );
    return {
      ...data,
      platform: loginMethod,
      loginMethod
    };
  }
  async authenticateRequest(req) {
    const cookies = this.parseCookies(req.headers.cookie);
    const sessionCookie = cookies.get(COOKIE_NAME);
    const session = await this.verifySession(sessionCookie);
    if (!session) {
      throw ForbiddenError("Invalid session cookie");
    }
    if (session.openId.startsWith(CRON_OPEN_ID_PREFIX)) {
      const userInfo = await this.getUserInfoWithJwt(sessionCookie ?? "");
      const taskUid = userInfo.taskUid ?? null;
      if (!taskUid) {
        throw ForbiddenError("Cron session missing task_uid");
      }
      return buildCronUser(userInfo);
    }
    const sessionUserId = session.openId;
    const signedInAt = /* @__PURE__ */ new Date();
    let user = await getUserByOpenId(sessionUserId);
    if (!user) {
      try {
        const userInfo = await this.getUserInfoWithJwt(sessionCookie ?? "");
        await upsertUser({
          openId: userInfo.openId,
          name: userInfo.name || null,
          email: userInfo.email ?? null,
          loginMethod: userInfo.loginMethod ?? userInfo.platform ?? null,
          lastSignedIn: signedInAt
        });
        user = await getUserByOpenId(userInfo.openId);
      } catch (error) {
        console.error("[Auth] Failed to sync user from OAuth:", error);
        throw ForbiddenError("Failed to sync user info");
      }
    }
    if (!user) {
      throw ForbiddenError("User not found");
    }
    return user;
  }
};
var CRON_OPEN_ID_PREFIX = "cron_";
function buildCronUser(userInfo) {
  const now = /* @__PURE__ */ new Date();
  return {
    id: -1,
    openId: userInfo.openId,
    name: userInfo.name || "Manus Scheduled Task",
    email: null,
    loginMethod: null,
    role: "user",
    createdAt: now,
    updatedAt: now,
    lastSignedIn: now,
    taskUid: userInfo.taskUid ?? void 0,
    isCron: true
  };
}
var sdk = new SDKServer();

// server/_core/oauth.ts
function getQueryParam(req, key) {
  const value = req.query[key];
  return typeof value === "string" ? value : void 0;
}
function registerOAuthRoutes(app2) {
  app2.get("/api/oauth/callback", async (req, res) => {
    const code = getQueryParam(req, "code");
    const state = getQueryParam(req, "state");
    if (!code || !state) {
      res.status(400).json({ error: "code and state are required" });
      return;
    }
    try {
      const tokenResponse = await sdk.exchangeCodeForToken(code, state);
      const userInfo = await sdk.getUserInfo(tokenResponse.accessToken);
      if (!userInfo.openId) {
        res.status(400).json({ error: "openId missing from user info" });
        return;
      }
      await upsertUser({
        openId: userInfo.openId,
        name: userInfo.name || null,
        email: userInfo.email ?? null,
        loginMethod: userInfo.loginMethod ?? userInfo.platform ?? null,
        lastSignedIn: /* @__PURE__ */ new Date()
      });
      const sessionToken = await sdk.createSessionToken(userInfo.openId, {
        name: userInfo.name || "",
        expiresInMs: ONE_YEAR_MS
      });
      const cookieOptions = getSessionCookieOptions(req);
      res.cookie(COOKIE_NAME, sessionToken, { ...cookieOptions, maxAge: ONE_YEAR_MS });
      res.redirect(302, "/");
    } catch (error) {
      console.error("[OAuth] Callback failed", error);
      res.status(500).json({ error: "OAuth callback failed" });
    }
  });
}

// server/googleAuth.ts
import { parse as parseCookie } from "cookie";
import { decodeJwt } from "jose";
import { generateCodeVerifier, generateState, Google } from "arctic";

// shared/googleProfile.ts
var VALID_ISS = /* @__PURE__ */ new Set(["https://accounts.google.com", "accounts.google.com"]);
function mapGoogleClaims(claims, expectedAud, nowSeconds) {
  const { iss, aud, exp, sub, email_verified: emailVerified } = claims;
  if (typeof iss !== "string" || !VALID_ISS.has(iss)) {
    throw new Error("Invalid token issuer");
  }
  const audOk = aud === expectedAud || Array.isArray(aud) && aud.includes(expectedAud);
  if (!expectedAud || !audOk) {
    throw new Error("Token audience mismatch");
  }
  if (typeof exp !== "number" || exp <= nowSeconds) {
    throw new Error("Token expired");
  }
  if (typeof sub !== "string" || sub.length === 0) {
    throw new Error("Token missing subject");
  }
  if (emailVerified !== true) {
    throw new Error("Email not verified");
  }
  const email = typeof claims.email === "string" ? claims.email : null;
  const rawName = typeof claims.name === "string" ? claims.name.trim() : "";
  return { openId: `google:${sub}`, email, name: rawName || null };
}

// server/googleAuth.ts
var SCOPES = ["openid", "profile", "email"];
var STATE_COOKIE = "g_oauth_state";
var VERIFIER_COOKIE = "g_oauth_verifier";
var REDIRECT_COOKIE = "g_oauth_redirect";
var TEMP_MAX_AGE_MS = 10 * 60 * 1e3;
function safeRedirectPath(raw) {
  if (raw && raw.startsWith("/") && !raw.startsWith("//") && !raw.startsWith("/\\")) return raw;
  return "/";
}
function getQueryParam2(req, key) {
  const value = req.query[key];
  return typeof value === "string" ? value : void 0;
}
var isConfigured = () => Boolean(ENV.googleClientId && ENV.googleClientSecret);
function notReady(res) {
  if (!isConfigured()) {
    res.status(503).json({ error: "Google sign-in is not configured" });
    return true;
  }
  if (ENV.isProduction && !ENV.appOrigin) {
    res.status(503).json({ error: "APP_ORIGIN must be set in production" });
    return true;
  }
  return false;
}
var stripSlash = (s) => s.replace(/\/$/, "");
function isSecureRequest2(req) {
  if (req.protocol === "https") return true;
  const fwd = req.headers["x-forwarded-proto"];
  const list = Array.isArray(fwd) ? fwd : (fwd ?? "").split(",");
  return list.some((p) => p.trim().toLowerCase() === "https");
}
function requestOrigin(req) {
  const proto = isSecureRequest2(req) ? "https" : "http";
  const host = req.headers["x-forwarded-host"] ?? req.get("host") ?? "";
  return stripSlash(`${proto}://${host}`);
}
function redirectUri(req) {
  const origin = ENV.appOrigin || `${req.protocol}://${req.get("host")}`;
  return `${stripSlash(origin)}/api/auth/google/callback`;
}
var googleClient = (req) => new Google(ENV.googleClientId, ENV.googleClientSecret, redirectUri(req));
function clearTempCookies(res) {
  res.clearCookie(STATE_COOKIE, { path: "/" });
  res.clearCookie(VERIFIER_COOKIE, { path: "/" });
  res.clearCookie(REDIRECT_COOKIE, { path: "/" });
}
function registerGoogleAuthRoutes(app2) {
  app2.get("/api/auth/google/login", (req, res) => {
    if (notReady(res)) return;
    const redirectTo = safeRedirectPath(getQueryParam2(req, "redirect"));
    if (ENV.appOrigin && requestOrigin(req) !== stripSlash(ENV.appOrigin)) {
      const bounce = new URL(`${stripSlash(ENV.appOrigin)}/api/auth/google/login`);
      if (redirectTo !== "/") bounce.searchParams.set("redirect", redirectTo);
      res.redirect(302, bounce.toString());
      return;
    }
    const state = generateState();
    const codeVerifier = generateCodeVerifier();
    const url = googleClient(req).createAuthorizationURL(state, codeVerifier, SCOPES);
    const secure = getSessionCookieOptions(req).secure;
    const tempOpts = { httpOnly: true, path: "/", maxAge: TEMP_MAX_AGE_MS, sameSite: "lax", secure };
    res.cookie(STATE_COOKIE, state, tempOpts);
    res.cookie(VERIFIER_COOKIE, codeVerifier, tempOpts);
    if (redirectTo !== "/") res.cookie(REDIRECT_COOKIE, redirectTo, tempOpts);
    res.redirect(302, url.toString());
  });
  app2.get("/api/auth/google/callback", async (req, res) => {
    if (notReady(res)) return;
    const code = req.query.code;
    const stateParam = req.query.state;
    const cookies = parseCookie(req.headers.cookie ?? "");
    const storedState = cookies[STATE_COOKIE];
    const codeVerifier = cookies[VERIFIER_COOKIE];
    const redirectTo = safeRedirectPath(cookies[REDIRECT_COOKIE]);
    if (typeof code !== "string" || typeof stateParam !== "string" || !storedState || !codeVerifier || stateParam !== storedState) {
      console.error("[GoogleAuth] state check failed:", {
        hasCode: typeof code === "string",
        hasStateParam: typeof stateParam === "string",
        hasStoredState: Boolean(storedState),
        hasVerifier: Boolean(codeVerifier),
        stateMatches: stateParam === storedState,
        origin: requestOrigin(req),
        appOrigin: ENV.appOrigin
      });
      clearTempCookies(res);
      res.status(400).json({ error: "Invalid OAuth state" });
      return;
    }
    try {
      const tokens = await googleClient(req).validateAuthorizationCode(code, codeVerifier);
      const claims = decodeJwt(tokens.idToken());
      const user = mapGoogleClaims(claims, ENV.googleClientId, Math.floor(Date.now() / 1e3));
      await upsertUser({
        openId: user.openId,
        name: user.name,
        email: user.email,
        loginMethod: "google",
        lastSignedIn: /* @__PURE__ */ new Date()
      });
      const sessionToken = await sdk.createSessionToken(user.openId, {
        name: user.name || "",
        expiresInMs: ONE_YEAR_MS
      });
      clearTempCookies(res);
      res.cookie(COOKIE_NAME, sessionToken, { ...getSessionCookieOptions(req), maxAge: ONE_YEAR_MS });
      res.redirect(302, redirectTo);
    } catch (error) {
      clearTempCookies(res);
      console.error("[GoogleAuth] callback failed:", error instanceof Error ? error.message : "unknown error");
      res.status(500).json({ error: "Sign-in failed" });
    }
  });
}

// server/routers.ts
import { TRPCError as TRPCError3 } from "@trpc/server";
import { nanoid } from "nanoid";
import { z as z2 } from "zod";

// server/_core/systemRouter.ts
import { z } from "zod";

// server/_core/notification.ts
import { TRPCError } from "@trpc/server";
var TITLE_MAX_LENGTH = 1200;
var CONTENT_MAX_LENGTH = 2e4;
var trimValue = (value) => value.trim();
var isNonEmptyString2 = (value) => typeof value === "string" && value.trim().length > 0;
var buildEndpointUrl = (baseUrl) => {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(
    "webdevtoken.v1.WebDevService/SendNotification",
    normalizedBase
  ).toString();
};
var validatePayload = (input) => {
  if (!isNonEmptyString2(input.title)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Notification title is required."
    });
  }
  if (!isNonEmptyString2(input.content)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Notification content is required."
    });
  }
  const title = trimValue(input.title);
  const content = trimValue(input.content);
  if (title.length > TITLE_MAX_LENGTH) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Notification title must be at most ${TITLE_MAX_LENGTH} characters.`
    });
  }
  if (content.length > CONTENT_MAX_LENGTH) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Notification content must be at most ${CONTENT_MAX_LENGTH} characters.`
    });
  }
  return { title, content };
};
async function notifyOwner(payload) {
  const { title, content } = validatePayload(payload);
  if (!ENV.forgeApiUrl) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Notification service URL is not configured."
    });
  }
  if (!ENV.forgeApiKey) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Notification service API key is not configured."
    });
  }
  const endpoint = buildEndpointUrl(ENV.forgeApiUrl);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${ENV.forgeApiKey}`,
        "content-type": "application/json",
        "connect-protocol-version": "1"
      },
      body: JSON.stringify({ title, content })
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      console.warn(
        `[Notification] Failed to notify owner (${response.status} ${response.statusText})${detail ? `: ${detail}` : ""}`
      );
      return false;
    }
    return true;
  } catch (error) {
    console.warn("[Notification] Error calling notification service:", error);
    return false;
  }
}

// server/_core/trpc.ts
import { initTRPC, TRPCError as TRPCError2 } from "@trpc/server";
import superjson from "superjson";
var t = initTRPC.context().create({
  transformer: superjson,
  sse: {
    enabled: true,
    ping: { enabled: true, intervalMs: 2e4 }
  }
});
var router = t.router;
var publicProcedure = t.procedure;
var requireUser = t.middleware(async (opts) => {
  const { ctx, next } = opts;
  if (!ctx.user) {
    throw new TRPCError2({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  }
  return next({
    ctx: {
      ...ctx,
      user: ctx.user
    }
  });
});
var protectedProcedure = t.procedure.use(requireUser);
var adminProcedure = t.procedure.use(
  t.middleware(async (opts) => {
    const { ctx, next } = opts;
    if (!ctx.user || ctx.user.role !== "admin") {
      throw new TRPCError2({ code: "FORBIDDEN", message: NOT_ADMIN_ERR_MSG });
    }
    return next({
      ctx: {
        ...ctx,
        user: ctx.user
      }
    });
  })
);

// server/_core/systemRouter.ts
var systemRouter = router({
  health: publicProcedure.input(
    z.object({
      timestamp: z.number().min(0, "timestamp cannot be negative")
    })
  ).query(() => ({
    ok: true
  })),
  notifyOwner: adminProcedure.input(
    z.object({
      title: z.string().min(1, "title is required"),
      content: z.string().min(1, "content is required")
    })
  ).mutation(async ({ input }) => {
    const delivered = await notifyOwner(input);
    return {
      success: delivered
    };
  })
});

// shared/import.ts
var MAX_NAME_LENGTH = 128;
function parseRestaurantList(raw, existing = []) {
  const seen = new Set(existing.map((n) => n.trim().toLowerCase()));
  const names = [];
  let tooLong = 0;
  let duplicates = 0;
  for (const token of raw.split(/[\n,]/)) {
    const name = token.trim();
    if (!name) continue;
    if (name.length > MAX_NAME_LENGTH) {
      tooLong++;
      continue;
    }
    const key = name.toLowerCase();
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    names.push(name);
  }
  return { names, skipped: { tooLong, duplicates } };
}

// shared/restaurantRating.ts
var MIN_STARS = 1;
var MAX_STARS = 5;
function clampStars(n) {
  const r = Math.round(n);
  if (r < MIN_STARS) return MIN_STARS;
  if (r > MAX_STARS) return MAX_STARS;
  return r;
}
var NEVER_W = 0.15;
var OK_W = 1;
var LOVED_W = 1.6;
function starWeight(avg) {
  if (avg == null) return 1;
  const a = Math.min(MAX_STARS, Math.max(MIN_STARS, avg));
  if (a <= 3) return NEVER_W + (a - 1) / 2 * (OK_W - NEVER_W);
  return OK_W + (a - 3) / 2 * (LOVED_W - OK_W);
}
function applyStarWeights(base, avgById) {
  if (avgById.size === 0) return base;
  return base.map((w) => ({
    restaurantId: w.restaurantId,
    weight: w.weight * starWeight(avgById.get(w.restaurantId) ?? null)
  }));
}
function summarizeRatings(rows, viewerId) {
  const byRestaurant = /* @__PURE__ */ new Map();
  for (const row of rows) {
    let e = byRestaurant.get(row.restaurantId);
    if (!e) {
      e = { sum: 0, count: 0, mine: null };
      byRestaurant.set(row.restaurantId, e);
    }
    e.sum += row.stars;
    e.count += 1;
    if (row.userId === viewerId) e.mine = row.stars;
  }
  return Array.from(byRestaurant.entries()).map(([restaurantId, e]) => ({
    restaurantId,
    average: e.sum / e.count,
    count: e.count,
    myStars: e.mine
  }));
}
function averageMapFromRows(rows) {
  const summaries = summarizeRatings(rows, -1);
  return new Map(summaries.map((s) => [s.restaurantId, s.average]));
}

// shared/session.ts
function dietaryForPresent(prefs, presentUserIds, spinnerId) {
  const here = new Set(presentUserIds);
  if (spinnerId != null) here.add(spinnerId);
  const byUser = /* @__PURE__ */ new Map();
  for (const p of prefs) {
    if (!here.has(p.userId)) continue;
    const list = byUser.get(p.userId);
    if (list) list.push(p.tagId);
    else byUser.set(p.userId, [p.tagId]);
  }
  return Array.from(byUser, ([userId, tagIds]) => ({ userId, tagIds })).sort((a, b) => a.userId - b.userId);
}
function vetoedIds(state) {
  return state.vetoes.filter((m) => m.userIds.length > 0).map((m) => m.restaurantId);
}
function voteCounts(state) {
  return new Map(state.votes.filter((m) => m.userIds.length > 0).map((m) => [m.restaurantId, m.userIds.length]));
}
function excludedDietaryTagIds(state) {
  const set = /* @__PURE__ */ new Set();
  for (const m of state.dietary) for (const t2 of m.tagIds) set.add(t2);
  return Array.from(set);
}
var VOTE_BOOST = 3;
function applyVoteWeights(base, votes) {
  return base.map((w) => ({
    restaurantId: w.restaurantId,
    weight: w.weight * (1 + (votes.get(w.restaurantId) ?? 0) * VOTE_BOOST)
  }));
}

// shared/weight.ts
var WEIGHT_CAP_DAYS = 30;
function computeWeights(items, opts = {}) {
  const now = opts.now ?? /* @__PURE__ */ new Date();
  return items.map((it) => {
    if (!it.lastPickedAt) {
      return { restaurantId: it.restaurantId, weight: 1 + WEIGHT_CAP_DAYS };
    }
    const days = (now.getTime() - it.lastPickedAt.getTime()) / 864e5;
    const clamped = Math.max(0, Math.min(WEIGHT_CAP_DAYS, days));
    return { restaurantId: it.restaurantId, weight: 1 + clamped };
  });
}
var CUISINE_FACTOR_MIN = 0.25;
var CUISINE_FACTOR_MAX = 3;
var CUISINE_NEUTRAL_DAYS = 3;
function cuisineFactor(cuisineId, lastPicked, now) {
  if (cuisineId == null) return 1;
  const last = lastPicked.get(cuisineId);
  if (!last) return CUISINE_FACTOR_MAX;
  const days = (now.getTime() - last.getTime()) / 864e5;
  return Math.max(CUISINE_FACTOR_MIN, Math.min(CUISINE_FACTOR_MAX, days / CUISINE_NEUTRAL_DAYS));
}
function applyCuisineRotation(base, items, cuisineLastPicked, opts = {}) {
  const now = opts.now ?? /* @__PURE__ */ new Date();
  const cuisineOf = new Map(items.map((i) => [i.restaurantId, i.cuisineId]));
  return base.map((w) => ({
    restaurantId: w.restaurantId,
    weight: w.weight * cuisineFactor(cuisineOf.get(w.restaurantId) ?? null, cuisineLastPicked, now)
  }));
}
function pickWeighted(weights, rng = Math.random) {
  if (weights.length === 0) throw new Error("pickWeighted requires at least one candidate");
  const total = weights.reduce((sum, w) => sum + Math.max(0, w.weight), 0);
  if (total <= 0) {
    return weights[Math.min(weights.length - 1, Math.floor(rng() * weights.length))].restaurantId;
  }
  let threshold = rng() * total;
  for (const w of weights) {
    threshold -= Math.max(0, w.weight);
    if (threshold < 0) return w.restaurantId;
  }
  return weights[weights.length - 1].restaurantId;
}

// shared/odds.ts
function placeWeights(input) {
  const { ids, fairness, rotate, lastLunchAt, cuisineOf, averages, now } = input;
  const fair = fairness ? computeWeights(ids.map((id) => ({ restaurantId: id, lastPickedAt: lastLunchAt.get(id) ?? null })), { now }) : ids.map((id) => ({ restaurantId: id, weight: 1 }));
  let rotated = fair;
  if (rotate) {
    const cuisineLast = /* @__PURE__ */ new Map();
    lastLunchAt.forEach((at, id) => {
      const cuisine = cuisineOf.get(id);
      if (cuisine == null) return;
      const known = cuisineLast.get(cuisine);
      if (!known || at > known) cuisineLast.set(cuisine, at);
    });
    rotated = applyCuisineRotation(
      fair,
      ids.map((id) => ({ restaurantId: id, cuisineId: cuisineOf.get(id) ?? null })),
      cuisineLast,
      { now }
    );
  }
  return applyStarWeights(rotated, new Map(averages)).map((w, i) => {
    const last = lastLunchAt.get(w.restaurantId);
    return {
      ...w,
      days: fairness ? last ? Math.max(0, Math.floor((now.getTime() - last.getTime()) / 864e5)) : null : void 0,
      cuisineLately: rotated[i].weight < fair[i].weight,
      average: averages.get(w.restaurantId)
    };
  });
}

// shared/tasteProfile.ts
var MIN_PLACE_COUNT = 2;
var MIN_CUISINE_COUNT = 3;
var MIN_TOTAL_FOR_CARD = 5;
var LEAN_AT = 3.5;
var COOL_AT = 2.5;
function buildTasteProfile(items) {
  const totalRatings = items.reduce((sum, i) => sum + i.count, 0);
  const overallAverage = totalRatings === 0 ? null : items.reduce((sum, i) => sum + i.average * i.count, 0) / totalRatings;
  const topPlaces = items.filter((i) => i.count >= MIN_PLACE_COUNT).sort((a, b) => b.average - a.average || b.count - a.count || a.restaurantId - b.restaurantId).slice(0, 3).map((i) => ({ restaurantId: i.restaurantId, name: i.name, average: i.average, count: i.count }));
  const byCuisine = /* @__PURE__ */ new Map();
  for (const i of items) {
    if (!i.cuisine) continue;
    const e = byCuisine.get(i.cuisine) ?? { weighted: 0, count: 0 };
    e.weighted += i.average * i.count;
    e.count += i.count;
    byCuisine.set(i.cuisine, e);
  }
  const cuisines = Array.from(byCuisine.entries()).filter(([, e]) => e.count >= MIN_CUISINE_COUNT).map(([cuisine, e]) => ({ cuisine, average: e.weighted / e.count, count: e.count }));
  const leans = cuisines.filter((c) => c.average >= LEAN_AT).sort((a, b) => b.average - a.average || b.count - a.count).slice(0, 3);
  const cools = cuisines.filter((c) => c.average <= COOL_AT).sort((a, b) => a.average - b.average || b.count - a.count).slice(0, 2);
  return {
    totalRatings,
    overallAverage,
    topPlaces,
    leans,
    cools,
    hasEnoughData: totalRatings >= MIN_TOTAL_FOR_CARD
  };
}

// shared/openHours.ts
var CLOSING_SOON_MINUTES = 30;
var MINUTES_PER_WEEK = 7 * 24 * 60;
function isValidMark(m) {
  if (!m || typeof m !== "object") return false;
  const { day, time } = m;
  return typeof day === "number" && day >= 0 && day <= 6 && typeof time === "string" && /^\d{4}$/.test(time);
}
function parsePeriods(raw) {
  const arr = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray(raw.periods) ? raw.periods : null;
  if (!arr || arr.length === 0) return null;
  const periods = arr.filter((p) => {
    if (!p || typeof p !== "object") return false;
    const { open, close } = p;
    if (!isValidMark(open)) return false;
    return close === void 0 || close === null || isValidMark(close);
  });
  return periods.length > 0 ? periods : null;
}
function localWeekMinutes(now, utcOffsetMinutes) {
  const local = new Date(now.getTime() + utcOffsetMinutes * 6e4);
  return local.getUTCDay() * 1440 + local.getUTCHours() * 60 + local.getUTCMinutes();
}
function markMinutes(m) {
  return m.day * 1440 + Number(m.time.slice(0, 2)) * 60 + Number(m.time.slice(2, 4));
}
function activeMinutesLeft(period, nowMinutes) {
  const start = markMinutes(period.open);
  if (!period.close) return Number.POSITIVE_INFINITY;
  let end = markMinutes(period.close);
  if (end <= start) end += MINUTES_PER_WEEK;
  for (const t2 of [nowMinutes, nowMinutes + MINUTES_PER_WEEK]) {
    if (t2 >= start && t2 < end) return end - t2;
  }
  return null;
}
function isOpenAt(periods, now, utcOffsetMinutes) {
  if (!periods || periods.length === 0) return null;
  const nowMinutes = localWeekMinutes(now, utcOffsetMinutes);
  return periods.some((p) => activeMinutesLeft(p, nowMinutes) !== null);
}
function minutesUntilClose(periods, now, utcOffsetMinutes) {
  if (!periods || periods.length === 0) return null;
  const nowMinutes = localWeekMinutes(now, utcOffsetMinutes);
  let best = null;
  for (const p of periods) {
    const left = activeMinutesLeft(p, nowMinutes);
    if (left === null || !Number.isFinite(left)) continue;
    if (best === null || left < best) best = left;
  }
  return best;
}
function openState(periods, now, utcOffsetMinutes) {
  const open = isOpenAt(periods, now, utcOffsetMinutes);
  if (open === null) return { status: "unknown", minutesUntilClose: null };
  if (!open) return { status: "closed", minutesUntilClose: null };
  const left = minutesUntilClose(periods, now, utcOffsetMinutes);
  if (left !== null && left <= CLOSING_SOON_MINUTES) {
    return { status: "closing_soon", minutesUntilClose: left };
  }
  return { status: "open", minutesUntilClose: left };
}
var TOO_LATE_BUFFER_MINUTES = 20;
function tooLateToGo({ minutesUntilClose: minutesUntilClose2, walkSeconds }, bufferMin = TOO_LATE_BUFFER_MINUTES) {
  if (minutesUntilClose2 == null) return false;
  return minutesUntilClose2 < (walkSeconds ?? 0) / 60 + bufferMin;
}
function closesAtLabel(periods, now, utcOffsetMinutes) {
  if (!periods || periods.length === 0) return null;
  const nowMinutes = localWeekMinutes(now, utcOffsetMinutes);
  let best = null;
  let bestLeft = Number.POSITIVE_INFINITY;
  for (const p of periods) {
    const left = activeMinutesLeft(p, nowMinutes);
    if (left === null || !Number.isFinite(left)) continue;
    if (left < bestLeft) {
      bestLeft = left;
      best = p;
    }
  }
  if (!best?.close) return null;
  return `${best.close.time.slice(0, 2)}:${best.close.time.slice(2, 4)}`;
}
function hoursView(rawOpenHours, utcOffsetMinutes, walkSeconds, now = /* @__PURE__ */ new Date()) {
  const periods = parsePeriods(rawOpenHours);
  const offset = utcOffsetMinutes ?? 0;
  const state = openState(periods, now, offset);
  return {
    openStatus: state.status,
    minutesUntilClose: state.minutesUntilClose,
    tooLate: state.status !== "closed" && tooLateToGo({ minutesUntilClose: state.minutesUntilClose, walkSeconds }),
    closesAt: closesAtLabel(periods, now, offset)
  };
}

// shared/wheelGeometry.ts
var SPIN_TIMELINE = {
  /** Disc counter-rotates slightly. `--ease-exit`. */
  windupMs: 100,
  /** The free spin after the wind-up, before the stop may begin. Then up to
   *  one more turn (MAX_ALIGN_MS) so the stop always starts the same distance
   *  from the winning pane. Wind-up + this + MAX_ALIGN_MS + decayMs is
   *  SPIN_TARGET_MS (pinned by a test), so an on-time reply lands at 1.95–2.1s
   *  from the TAP, whatever the network did.
   *
   *  2600 -> 1900 -> 600 -> 150 -> 750 -> 150. A reply that misses this point
   *  does not wait for it: the stop starts the moment it arrives
   *  (planLateLanding). */
  travelMs: 150,
  /** The stop. Fixed: every on-time spin decelerates over the same time and
   *  the same arc (DECAY_ARC_DEG), from the free spin's own speed, along
   *  EASE_DECAY. 700 -> 2000 -> 1700 (2026-11, the owner: first "two seconds
   *  more, it has no sense of slowing", then "back to the one-second spin, and
   *  one more second of slowing down"): at 0.7s the curve had no room to read
   *  as a curve; at 3s the whole spin was too long. */
  decayMs: 1700,
  /** The disc at rest with its pane lit, before anything covers it: the moment
   *  you see it stop on something. */
  beatMs: 420,
  /** The camera pulls back and the disc lifts clear of the result. */
  recedeMs: 320,
  /** The unroll starts partway into the recede — see SPIN_TOTAL_MS. */
  unrollDelayMs: 160,
  /** Winning pane becomes full-bleed display type. */
  unrollMs: 460,
  /** Camera push into the wheel. `--ease-zoom`. */
  zoomMs: 420,
  /** Reduced motion: no zoom, no blur, no unroll — same result, no theatre. */
  reducedMs: 400
};
var SPIN_TARGET_MS = 2100;
var SPIN_TOTAL_MS = SPIN_TIMELINE.windupMs + SPIN_TIMELINE.travelMs + SPIN_TIMELINE.decayMs + SPIN_TIMELINE.beatMs + SPIN_TIMELINE.unrollDelayMs + SPIN_TIMELINE.unrollMs;
var FREE_SPIN_SPEED = 2.4;
function cubicBezier(x1, y1, x2, y2) {
  const curve = (a, b, t2) => {
    const u = 1 - t2;
    return 3 * u * u * t2 * a + 3 * u * t2 * t2 * b + t2 * t2 * t2;
  };
  return (p) => {
    if (p <= 0) return 0;
    if (p >= 1) return 1;
    let lo = 0;
    let hi = 1;
    let t2 = p;
    for (let i = 0; i < 24; i++) {
      const x = curve(x1, x2, t2);
      if (Math.abs(x - p) < 1e-6) break;
      if (x < p) lo = t2;
      else hi = t2;
      t2 = (lo + hi) / 2;
    }
    return curve(y1, y2, t2);
  };
}
var EASE_STANDARD = cubicBezier(0.2, 0.9, 0.1, 1);
var EASE_EXIT = cubicBezier(0.4, 0, 1, 1);
var EASE_DECAY = cubicBezier(0.33, 1, 0.68, 1);
var DECAY_PEAK = 3.024;
var DECAY_ARC_DEG = FREE_SPIN_SPEED * SPIN_TIMELINE.decayMs / DECAY_PEAK;
var MAX_ALIGN_MS = 360 / FREE_SPIN_SPEED;
var REPLY_ALLOWANCE_MS = 500;
var SPIN_REVEAL_DELAY_MS = Math.ceil(
  REPLY_ALLOWANCE_MS + SPIN_TARGET_MS + SPIN_TIMELINE.beatMs + SPIN_TIMELINE.unrollDelayMs + SPIN_TIMELINE.unrollMs
);

// shared/bootstrap.ts
function resolveBootstrapWheelId(accessibleWheelIds, requestedWheelId, defaultWheelId) {
  const accessible = new Set(accessibleWheelIds);
  if (requestedWheelId != null && accessible.has(requestedWheelId)) return requestedWheelId;
  if (defaultWheelId != null && accessible.has(defaultWheelId)) return defaultWheelId;
  return accessibleWheelIds[0] ?? null;
}
function speculativeWheelId(requestedWheelId, defaultWheelId) {
  return requestedWheelId ?? defaultWheelId ?? null;
}

// shared/areaName.ts
var CONSENSUS = 0.5;
var MAX_WHEEL_NAME = 128;
var CJK = "\\u4e00-\\u9fff";
var DISTRICT_RE = new RegExp(`(?:^|[\u5E02\u7E23\\s0-9])([${CJK}]{2,3})([\u5340\u9109\u93AE])`);
var CITY_RE = new RegExp(`([${CJK}]{2,3})([\u5E02\u7E23])`);
function areaOf(address) {
  const trimmed = address.trim();
  if (!trimmed) return null;
  const district = DISTRICT_RE.exec(trimmed);
  if (district) return district[1] + district[2];
  const city = CITY_RE.exec(trimmed);
  if (city) return city[1] + city[2];
  const parts = trimmed.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const locality = parts[1].replace(/[\s,]*\d[\d\s-]*$/, "").trim();
  return locality.length >= 2 ? locality : null;
}
function deriveAreaName(addresses) {
  const areas = addresses.filter((a) => typeof a === "string" && a.trim().length > 0).map(areaOf).filter((a) => a !== null);
  if (areas.length === 0) return null;
  const counts = /* @__PURE__ */ new Map();
  for (const a of areas) counts.set(a, (counts.get(a) ?? 0) + 1);
  let best = null;
  let bestCount = 0;
  counts.forEach((count, area) => {
    if (count > bestCount) {
      best = area;
      bestCount = count;
    }
  });
  return bestCount / areas.length >= CONSENSUS ? best : null;
}
function wheelNameForArea(area, language = "en") {
  const name = language === "zh-TW" ? area ? `${area}\u7684\u5348\u9910` : "\u9644\u8FD1\u7684\u5348\u9910" : area ? `Lunch near ${area}` : "Lunch near me";
  return name.length > MAX_WHEEL_NAME ? name.slice(0, MAX_WHEEL_NAME) : name;
}

// shared/placesError.ts
var PLACES_QUOTA_MESSAGE = "Map search has hit its usage limit for now. Existing wheels and spins still work \u2014 you can add restaurants by name in the meantime.";
function scrub(message) {
  return message.replace(/\b(?:key=)?AIza[0-9A-Za-z_-]{10,}/g, "[redacted]");
}
function classifyPlacesStatus(status, errorMessage) {
  if (!status || status === "OK" || status === "ZERO_RESULTS") return null;
  const detail = errorMessage ? scrub(errorMessage) : null;
  switch (status) {
    // The key's quota (or its billing cap) is spent. Not retryable: another
    // request just spends another call to be told the same thing.
    case "OVER_QUERY_LIMIT":
    case "OVER_DAILY_LIMIT":
      return { code: "TOO_MANY_REQUESTS", message: PLACES_QUOTA_MESSAGE, quota: true, retryable: false };
    // Key invalid, API not enabled on it, referrer/IP restriction, or billing
    // not set up. An operator problem — Google's own text is the useful part.
    case "REQUEST_DENIED":
      return {
        code: "PRECONDITION_FAILED",
        message: detail ? `Map search is misconfigured on this server: ${detail}` : "Map search is misconfigured on this server.",
        quota: false,
        retryable: false
      };
    // We sent something malformed — our bug, not the provider's.
    case "INVALID_REQUEST":
    case "MAX_ELEMENTS_EXCEEDED":
    case "MAX_DIMENSIONS_EXCEEDED":
      return {
        code: "BAD_REQUEST",
        message: detail ? `Map search rejected that request: ${detail}` : "Map search rejected that request.",
        quota: false,
        retryable: false
      };
    // Google's own transient failure, and anything we don't recognise.
    default:
      return {
        code: "BAD_GATEWAY",
        message: detail ? `Map search is having trouble: ${detail}` : "Map search is having trouble right now. Try again in a moment.",
        quota: false,
        retryable: true
      };
  }
}

// shared/nearby.ts
var MIN_SEGMENTS = 6;
var MAX_SEGMENTS = 12;
var DEFAULT_RADIUS_M = 900;
var SOFT_FAIL = 0.12;
var CLOSED_FAIL = 0.05;
var CHAIN_DEMOTION = 0.5;
var WALK_METERS_PER_MIN = 80;
function estimateWalkMinutes(meters, metersPerMin = WALK_METERS_PER_MIN) {
  if (!(meters > 0)) return 0;
  return Math.max(1, Math.round(meters / metersPerMin));
}
function isLowDensity(count, min = MIN_SEGMENTS) {
  return count < min;
}
function dedupeChains(places) {
  const bestByChain = /* @__PURE__ */ new Map();
  const out = [];
  for (const p of places) {
    if (p.chain) {
      const cur = bestByChain.get(p.chain);
      if (!cur || p.walkMinutes < cur.walkMinutes) bestByChain.set(p.chain, p);
    } else {
      out.push(p);
    }
  }
  out.push(...Array.from(bestByChain.values()));
  return out.sort((a, b) => a.walkMinutes - b.walkMinutes || a.name.localeCompare(b.name));
}
function filterWeight(p, f = {}) {
  let w = 1;
  if (f.maxWalk != null && p.walkMinutes > f.maxWalk) w *= SOFT_FAIL;
  if (f.maxPrice != null && p.priceLevel != null && p.priceLevel > f.maxPrice) w *= SOFT_FAIL;
  if (f.openNow && p.open === false) w *= CLOSED_FAIL;
  return w;
}
function spinWeight(p, f = {}) {
  return filterWeight(p, f) * (p.chain ? CHAIN_DEMOTION : 1);
}
function rankNearby(places, filters = {}, opts = {}) {
  const min = opts.minSegments ?? MIN_SEGMENTS;
  const max = opts.maxSegments ?? MAX_SEGMENTS;
  const deduped = dedupeChains(places);
  const chainsGrouped = places.length - deduped.length;
  const segments = deduped.slice(0, max);
  const weights = segments.map((p) => spinWeight(p, filters));
  return { segments, weights, chainsGrouped, lowDensity: isLowDensity(segments.length, min) };
}

// shared/candidates.ts
var CANDIDATE_POOL = 20;
function isCandidate(p) {
  return p.permanentlyClosed !== true;
}

// shared/demoDraft.ts
var DEMO_DRAFT_TTL_MS = 24 * 60 * 60 * 1e3;
function normalizePlaceName(name) {
  return name.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}
function cleanNames(names, taken = []) {
  const seen = new Set(taken.map(normalizePlaceName));
  const out = [];
  for (const raw of names) {
    const name = raw.trim().replace(/\s+/g, " ");
    const key = normalizePlaceName(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}
function mergeExtraNames(extra, taken) {
  return cleanNames(extra, taken);
}

// shared/placeMapping.ts
var EARTH_RADIUS_M = 6371e3;
var toRad = (deg) => deg * Math.PI / 180;
function haversineMeters(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}
var TYPE_CUISINE = {
  japanese_restaurant: "Japanese",
  sushi_restaurant: "Japanese",
  ramen_restaurant: "Japanese",
  chinese_restaurant: "Chinese",
  korean_restaurant: "Korean",
  thai_restaurant: "Thai",
  vietnamese_restaurant: "Vietnamese",
  indian_restaurant: "Indian",
  italian_restaurant: "Italian",
  pizza_restaurant: "Pizza",
  mexican_restaurant: "Mexican",
  american_restaurant: "American",
  french_restaurant: "French",
  mediterranean_restaurant: "Mediterranean",
  greek_restaurant: "Greek",
  spanish_restaurant: "Spanish",
  turkish_restaurant: "Turkish",
  middle_eastern_restaurant: "Middle Eastern",
  seafood_restaurant: "Seafood",
  steak_house: "Steakhouse",
  barbecue_restaurant: "BBQ",
  hamburger_restaurant: "Burgers",
  fast_food_restaurant: "Fast Food",
  breakfast_restaurant: "Breakfast",
  brunch_restaurant: "Brunch",
  vegetarian_restaurant: "Vegetarian",
  vegan_restaurant: "Vegan",
  sandwich_shop: "Sandwiches",
  cafe: "Cafe",
  coffee_shop: "Cafe",
  bakery: "Bakery"
};
var PROVIDER_CUISINE_LABELS = Array.from(new Set(Object.values(TYPE_CUISINE)));
function cuisineFromTypes(types) {
  if (!types) return null;
  for (const t2 of types) {
    const c = TYPE_CUISINE[t2];
    if (c) return c;
  }
  return null;
}
function normalizePriceLevel(level) {
  if (level == null || Number.isNaN(level)) return null;
  return Math.min(4, Math.max(1, Math.round(level)));
}
function normalizeRating(rating) {
  if (rating == null || !Number.isFinite(rating)) return null;
  return rating >= 1 && rating <= 5 ? rating : null;
}
function normalizeRatingCount(count) {
  if (count == null || !Number.isFinite(count) || count < 0) return null;
  return Math.round(count);
}
function toNearbyPlace(raw, origin) {
  const loc = raw.geometry?.location ?? null;
  const distanceMeters = loc ? Math.round(haversineMeters(origin, loc)) : null;
  const walkMinutes = distanceMeters == null ? 0 : estimateWalkMinutes(distanceMeters);
  let open = raw.opening_hours?.open_now;
  if (raw.business_status && raw.business_status !== "OPERATIONAL") open = false;
  const placeId = raw.place_id ?? "";
  return {
    id: placeId,
    placeId,
    name: raw.name ?? "Unnamed place",
    walkMinutes,
    distanceMeters,
    cuisine: cuisineFromTypes(raw.types),
    priceLevel: normalizePriceLevel(raw.price_level),
    open,
    chain: null,
    lat: loc?.lat ?? null,
    lng: loc?.lng ?? null,
    address: raw.vicinity ?? raw.formatted_address ?? null,
    rating: normalizeRating(raw.rating),
    ratingCount: normalizeRatingCount(raw.user_ratings_total),
    permanentlyClosed: raw.business_status === "CLOSED_PERMANENTLY",
    temporarilyClosed: raw.business_status === "CLOSED_TEMPORARILY"
  };
}
function mapProviderResults(rows, origin) {
  return rows.filter((r) => r.place_id).map((r) => toNearbyPlace(r, origin));
}

// shared/cuisineTag.ts
var SYSTEM_TAG_NAMES = [
  "Japanese",
  "Chinese",
  "Korean",
  "Thai",
  "Vietnamese",
  "Indian",
  "Italian",
  "Mexican",
  "American",
  "French",
  "Mediterranean",
  "Greek",
  "Spanish",
  "Turkish",
  "Middle Eastern",
  "Pizza",
  "Burgers",
  "BBQ",
  "Seafood",
  "Steakhouse",
  "Sandwiches",
  "Fast Food",
  "Breakfast",
  "Brunch",
  "Vegetarian",
  "Vegan",
  "Noodles",
  "Salad",
  "Dessert",
  "Cafe",
  "Bakery"
];
var SYSTEM_TAGS = new Set(SYSTEM_TAG_NAMES);
var SYNONYMS = {
  barbecue: "bbq",
  burger: "burgers",
  sandwich: "sandwiches",
  "sandwich shop": "sandwiches",
  "coffee shop": "cafe",
  coffee: "cafe",
  veggie: "vegetarian"
};
function matchCuisineTag(label, tags2) {
  if (!label) return null;
  const raw = label.trim().toLowerCase();
  if (!raw) return null;
  const wanted = SYNONYMS[raw] ?? raw;
  let foodType = null;
  for (const t2 of tags2) {
    if (t2.category !== "cuisine" && t2.category !== "food_type") continue;
    if (t2.name.toLowerCase() !== wanted) continue;
    if (t2.category === "cuisine") return t2;
    foodType ??= t2;
  }
  return foodType;
}

// shared/cuisineGuess.ts
var RULES = [
  { cuisine: "Brunch", han: ["\u65E9\u5348\u9910"], latin: ["brunch"] },
  { cuisine: "Bakery", han: ["\u9EB5\u5305", "\u70D8\u7119"], latin: ["bakery", "boulangerie"] },
  { cuisine: "Korean", han: ["\u97D3\u5F0F", "\u97D3\u570B", "\u97D3"], latin: ["korean", "seoul", "bibimbap"] },
  {
    cuisine: "Japanese",
    han: ["\u62C9\u9EB5", "\u58FD\u53F8", "\u65E5\u5F0F", "\u65E5\u672C", "\u4E3C", "\u5C45\u9152\u5C4B", "\u70CF\u9F8D\u9EB5", "\u5B9A\u98DF"],
    latin: ["japanese", "sushi", "sushiro", "ramen", "udon", "izakaya", "donburi", "yoshinoya"]
  },
  { cuisine: "Thai", han: ["\u6CF0\u5F0F", "\u6CF0\u570B"], latin: ["thai"] },
  { cuisine: "Vietnamese", han: ["\u8D8A\u5357", "\u6CB3\u7C89"], latin: ["vietnamese", "pho", "banh"] },
  { cuisine: "Italian", han: ["\u7FA9\u5927\u5229", "\u7FA9\u5F0F"], latin: ["italian", "pasta", "trattoria"] },
  { cuisine: "Pizza", han: ["\u62AB\u85A9", "\u6BD4\u85A9"], latin: ["pizza", "pizzeria"] },
  { cuisine: "Burgers", han: ["\u6F22\u5821"], latin: ["burger", "burgers"] },
  { cuisine: "Indian", han: ["\u5370\u5EA6"], latin: ["indian"] },
  { cuisine: "Mexican", han: ["\u58A8\u897F\u54E5"], latin: ["mexican", "taco", "tacos", "burrito"] },
  { cuisine: "Steakhouse", han: ["\u725B\u6392"], latin: ["steak", "steakhouse"] },
  { cuisine: "Seafood", han: ["\u6D77\u9BAE"], latin: ["seafood"] },
  { cuisine: "Vegetarian", han: ["\u7D20\u98DF", "\u852C\u98DF"], latin: ["vegetarian"] },
  { cuisine: "Vegan", latin: ["vegan"] },
  { cuisine: "Salad", han: ["\u6C99\u62C9"], latin: ["salad", "salads"] },
  { cuisine: "Sandwiches", han: ["\u4E09\u660E\u6CBB"], latin: ["sandwich", "sandwiches", "subway"] },
  { cuisine: "Dessert", han: ["\u751C\u9EDE", "\u751C\u54C1"], latin: ["dessert", "desserts"] },
  { cuisine: "Cafe", han: ["\u5496\u5561"], latin: ["cafe", "caf\xE9", "coffee"] },
  { cuisine: "Breakfast", han: ["\u65E9\u9910"], latin: ["breakfast"] },
  { cuisine: "Noodles", han: ["\u9EB5"], latin: ["noodle", "noodles"] }
];
function guessCuisine(name) {
  const text2 = name.normalize("NFKC");
  const words = new Set(text2.toLowerCase().split(/[^a-zé]+/).filter(Boolean));
  for (const rule of RULES) {
    if (rule.han?.some((k) => text2.includes(k))) return rule.cuisine;
    if (rule.latin?.some((k) => words.has(k))) return rule.cuisine;
  }
  return null;
}

// shared/walkTime.ts
var hasCoords = (p) => p.lat != null && p.lng != null;
function routableCoords(places) {
  return places.filter(hasCoords).map((p) => `${p.lat},${p.lng}`);
}
function mergeWalkTimes(places, elements) {
  let cursor = 0;
  const merged = places.map((p) => {
    if (!hasCoords(p)) return { ...p, walkSource: "estimate" };
    const el = elements[cursor++];
    const seconds = el?.status === "OK" ? el.duration?.value : void 0;
    if (seconds == null) return { ...p, walkSource: "estimate" };
    return {
      ...p,
      walkMinutes: Math.max(1, Math.round(seconds / 60)),
      distanceMeters: el?.distance?.value ?? p.distanceMeters ?? null,
      walkSource: "route"
    };
  });
  return merged.sort((a, b) => a.walkMinutes - b.walkMinutes || a.name.localeCompare(b.name));
}

// shared/mapLink.ts
var SHORT_HOSTS = /(^|\.)(goo\.gl|maps\.app\.goo\.gl|g\.co)$/i;
var GOOGLE_HOST = /(^|\.)google\.[a-z.]+$|(^|\.)google\.com$|(^|\.)maps\.google\.[a-z.]+$/i;
var isLat = (n) => Number.isFinite(n) && Math.abs(n) <= 90;
var isLng = (n) => Number.isFinite(n) && Math.abs(n) <= 180;
function parseLatLng(s) {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(s);
  if (!m) return null;
  const lat = parseFloat(m[1]);
  const lng = parseFloat(m[2]);
  return isLat(lat) && isLng(lng) ? { lat, lng } : null;
}
function extractPlaceId(u) {
  const qpid = u.searchParams.get("query_place_id") || u.searchParams.get("place_id");
  if (qpid) return qpid;
  const q = u.searchParams.get("q") ?? "";
  const m = /^place_id:(.+)$/i.exec(q.trim());
  return m ? m[1] : null;
}
function extractCoords(u) {
  const at = /@(-?\d+\.\d+),(-?\d+\.\d+)/.exec(u.pathname + u.search);
  if (at) {
    const lat = parseFloat(at[1]);
    const lng = parseFloat(at[2]);
    if (isLat(lat) && isLng(lng)) return { lat, lng };
  }
  const data = /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/.exec(u.pathname + u.search);
  if (data) {
    const lat = parseFloat(data[1]);
    const lng = parseFloat(data[2]);
    if (isLat(lat) && isLng(lng)) return { lat, lng };
  }
  return null;
}
function extractPlaceName(u) {
  const m = /\/maps\/place\/([^/@]+)/.exec(u.pathname);
  if (!m) return null;
  try {
    const name = decodeURIComponent(m[1].replace(/\+/g, " ")).trim();
    return name && !parseLatLng(name) ? name : null;
  } catch {
    return null;
  }
}
function parseMapLink(input) {
  let u;
  try {
    u = new URL(input.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (SHORT_HOSTS.test(u.hostname)) return { kind: "short", url: u.toString() };
  if (!GOOGLE_HOST.test(u.hostname)) return null;
  const coords = extractCoords(u);
  const placeId = extractPlaceId(u);
  if (placeId) {
    return { kind: "placeId", placeId, name: extractPlaceName(u), lat: coords?.lat ?? null, lng: coords?.lng ?? null };
  }
  const nameFromPath = extractPlaceName(u);
  const qParam = (u.searchParams.get("q") || u.searchParams.get("query") || "").trim();
  const query = nameFromPath ?? (qParam && !parseLatLng(qParam) ? qParam : null);
  if (query) {
    return { kind: "text", query, lat: coords?.lat ?? null, lng: coords?.lng ?? null };
  }
  const qCoords = qParam ? parseLatLng(qParam) : null;
  const only = coords ?? qCoords;
  if (only) return { kind: "coords", lat: only.lat, lng: only.lng };
  return null;
}

// shared/nearbyQuery.ts
var DEFAULT_PLACES_LANGUAGE = "zh-TW";
function nearbySearchParams(q) {
  if (q.pageToken) return [["pagetoken", q.pageToken]];
  const out = [["location", `${q.lat},${q.lng}`]];
  if (q.rankBy === "distance") out.push(["rankby", "distance"]);
  else out.push(["radius", String(q.radius ?? DEFAULT_RADIUS_M)]);
  out.push(["type", "restaurant"]);
  const keyword = q.keyword?.trim();
  if (keyword) out.push(["keyword", keyword]);
  out.push(["language", q.language ?? DEFAULT_PLACES_LANGUAGE]);
  return out;
}

// server/places.ts
var TEXT_SEARCH_URL = "https://maps.googleapis.com/maps/api/place/textsearch/json";
var NEARBY_SEARCH_URL = "https://maps.googleapis.com/maps/api/place/nearbysearch/json";
var DISTANCE_MATRIX_URL = "https://maps.googleapis.com/maps/api/distancematrix/json";
var PLACE_DETAILS_URL = "https://maps.googleapis.com/maps/api/place/details/json";
var FIND_PLACE_URL = "https://maps.googleapis.com/maps/api/place/findplacefromtext/json";
var PLACE_FIELDS = "place_id,name,geometry,formatted_address,types";
function isPlacesConfigured() {
  return !!process.env.GOOGLE_MAPS_API_KEY;
}
async function searchPlacesByText(query, bias, language = DEFAULT_PLACES_LANGUAGE) {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) throw new Error("GOOGLE_MAPS_API_KEY not configured");
  const url = new URL(TEXT_SEARCH_URL);
  url.searchParams.set("key", apiKey);
  url.searchParams.set("query", query);
  url.searchParams.set("language", language);
  if (bias) url.searchParams.set("location", `${bias.lat},${bias.lng}`);
  if (bias) url.searchParams.set("radius", "50000");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8e3);
  try {
    const res = await fetch(url.toString(), { signal: ctl.signal });
    if (!res.ok) throw new Error(`Place text search failed (${res.status} ${res.statusText})`);
    const data = await res.json();
    const candidates = (data.results ?? []).flatMap((p) => {
      const loc = p.geometry?.location;
      if (!p.place_id || !p.name || typeof loc?.lat !== "number" || typeof loc?.lng !== "number") {
        return [];
      }
      return [{
        placeId: p.place_id,
        name: p.name,
        address: p.formatted_address ?? null,
        lat: loc.lat,
        lng: loc.lng
      }];
    });
    return { candidates, status: data.status, errorMessage: data.error_message ?? null };
  } finally {
    clearTimeout(timer);
  }
}
var PAGE_TOKEN_ATTEMPTS = 3;
async function searchNearbyRestaurants(query, opts = {}) {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) throw new Error("GOOGLE_MAPS_API_KEY not configured");
  const url = new URL(NEARBY_SEARCH_URL);
  url.searchParams.set("key", apiKey);
  for (const [k, v] of nearbySearchParams(query)) url.searchParams.set(k, v);
  const attempts = query.pageToken ? PAGE_TOKEN_ATTEMPTS : 1;
  const delay = opts.retryDelayMs ?? 1500;
  let data = {};
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, delay));
    const res = await fetch(url.toString());
    if (!res.ok) {
      throw new Error(`Google Places API request failed (${res.status} ${res.statusText})`);
    }
    data = await res.json();
    if (data.status !== "INVALID_REQUEST") break;
  }
  return data;
}
async function walkingMatrix(origin, destinations) {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) throw new Error("GOOGLE_MAPS_API_KEY not configured");
  if (destinations.length === 0) return [];
  const url = new URL(DISTANCE_MATRIX_URL);
  url.searchParams.set("key", apiKey);
  url.searchParams.set("origins", `${origin.lat},${origin.lng}`);
  url.searchParams.set("destinations", destinations.join("|"));
  url.searchParams.set("mode", "walking");
  url.searchParams.set("units", "metric");
  const res = await fetch(url.toString());
  if (!res.ok) {
    throw new Error(`Distance Matrix request failed (${res.status} ${res.statusText})`);
  }
  const data = await res.json();
  if (data.status !== "OK") {
    throw new Error(`Distance Matrix error: ${data.status ?? "unknown"}`);
  }
  return data.rows?.[0]?.elements ?? [];
}
var SHORT_HOSTS2 = /(^|\.)(goo\.gl|maps\.app\.goo\.gl|g\.co)$/i;
var GOOGLE_HOSTS = /(^|\.)(google\.[a-z.]+|maps\.google\.[a-z.]+)$/i;
function mapGooglePlace(p) {
  if (!p.name) return null;
  const loc = p.geometry?.location;
  return {
    placeId: p.place_id ?? null,
    name: p.name,
    lat: typeof loc?.lat === "number" ? loc.lat : null,
    lng: typeof loc?.lng === "number" ? loc.lng : null,
    address: p.formatted_address ?? null,
    cuisine: cuisineFromTypes(p.types)
  };
}
async function expandShortLink(url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return null;
  }
  if (!SHORT_HOSTS2.test(host)) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6e3);
  try {
    const res = await fetch(url, { redirect: "follow", signal: ctl.signal });
    const finalHost = new URL(res.url).hostname;
    if (!GOOGLE_HOSTS.test(finalHost)) return null;
    return res.url;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
async function placeDetails(placeId, apiKey, language) {
  const url = new URL(PLACE_DETAILS_URL);
  url.searchParams.set("key", apiKey);
  url.searchParams.set("place_id", placeId);
  url.searchParams.set("language", language);
  url.searchParams.set("fields", PLACE_FIELDS);
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Place Details failed (${res.status})`);
  const data = await res.json();
  if (data.status !== "OK" || !data.result) return null;
  return mapGooglePlace(data.result);
}
async function fetchPlaceHours(placeId, opts = {}) {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) throw new Error("GOOGLE_MAPS_API_KEY not configured");
  const url = new URL(PLACE_DETAILS_URL);
  url.searchParams.set("key", apiKey);
  url.searchParams.set("place_id", placeId);
  url.searchParams.set("fields", opts.withRating ? "opening_hours,utc_offset,rating,user_ratings_total" : "opening_hours,utc_offset");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6e3);
  try {
    const res = await fetch(url.toString(), { signal: ctl.signal });
    if (!res.ok) throw new Error(`Place Details (hours) failed (${res.status})`);
    const data = await res.json();
    if (data.status !== "OK" || !data.result) return null;
    const r = data.result;
    return {
      // No published hours stays null (= unknown, kept on the wheel).
      periods: r.opening_hours?.periods ?? null,
      utcOffsetMinutes: typeof r.utc_offset === "number" ? r.utc_offset : null,
      rating: typeof r.rating === "number" ? r.rating : null,
      ratingCount: typeof r.user_ratings_total === "number" ? r.user_ratings_total : null
    };
  } finally {
    clearTimeout(timer);
  }
}
async function findPlace(text2, bias, apiKey, language) {
  const url = new URL(FIND_PLACE_URL);
  url.searchParams.set("key", apiKey);
  url.searchParams.set("input", text2);
  url.searchParams.set("language", language);
  url.searchParams.set("inputtype", "textquery");
  url.searchParams.set("fields", PLACE_FIELDS);
  if (bias) url.searchParams.set("locationbias", `point:${bias.lat},${bias.lng}`);
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Find Place failed (${res.status})`);
  const data = await res.json();
  if (data.status !== "OK" || !data.candidates?.length) return null;
  return mapGooglePlace(data.candidates[0]);
}
async function resolvePlaceLink(rawUrl, language = DEFAULT_PLACES_LANGUAGE) {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) throw new Error("GOOGLE_MAPS_API_KEY not configured");
  let parsed = parseMapLink(rawUrl);
  if (parsed?.kind === "short") {
    const expanded = await expandShortLink(parsed.url);
    parsed = expanded ? parseMapLink(expanded) : null;
    if (parsed?.kind === "short") parsed = null;
  }
  if (!parsed) return null;
  if (parsed.kind === "placeId") {
    const byId = await placeDetails(parsed.placeId, apiKey, language);
    if (byId) return byId;
    if (parsed.name) {
      const bias = parsed.lat != null && parsed.lng != null ? { lat: parsed.lat, lng: parsed.lng } : null;
      return findPlace(parsed.name, bias, apiKey, language);
    }
    return null;
  }
  if (parsed.kind === "text") {
    const bias = parsed.lat != null && parsed.lng != null ? { lat: parsed.lat, lng: parsed.lng } : null;
    return findPlace(parsed.query, bias, apiKey, language);
  }
  return null;
}

// shared/wheelDistance.ts
function toNum(v) {
  if (v == null) return null;
  const n = typeof v === "number" ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
}
function partitionForDistance(restaurants2) {
  const ready = [];
  const needsGeocode = [];
  const unlocatable = [];
  for (const r of restaurants2) {
    const lat = toNum(r.lat);
    const lng = toNum(r.lng);
    if (lat != null && lng != null) {
      ready.push({ id: r.id, lat, lng });
    } else if (r.mapUrl) {
      needsGeocode.push({ id: r.id, mapUrl: r.mapUrl });
    } else {
      unlocatable.push(r.id);
    }
  }
  return { ready, needsGeocode, unlocatable };
}
function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
function extractWalkSeconds(elements) {
  return elements.map(
    (el) => el?.status === "OK" && el.duration?.value != null ? el.duration.value : null
  );
}

// server/distance.ts
var MATRIX_CHUNK_SIZE = 25;
async function activeOrigin(wheelId) {
  const wheel = await getWheelById(wheelId);
  if (!wheel || !wheel.distanceEnabled || wheel.originLat == null || wheel.originLng == null) return null;
  if (!isPlacesConfigured()) return null;
  return { lat: Number(wheel.originLat), lng: Number(wheel.originLng) };
}
async function recomputeWheelDistances(wheelId) {
  const origin = await activeOrigin(wheelId);
  if (!origin) return { computed: 0, unlocatable: 0, matrixFailed: false };
  return computeAgainstOrigin(origin, await getRestaurantsByWheel(wheelId));
}
async function computeDistancesFor(wheelId, restaurantIds) {
  if (restaurantIds.length === 0) return { computed: 0, unlocatable: 0, matrixFailed: false };
  const origin = await activeOrigin(wheelId);
  if (!origin) return { computed: 0, unlocatable: 0, matrixFailed: false };
  const wanted = new Set(restaurantIds);
  const all = await getRestaurantsByWheel(wheelId);
  return computeAgainstOrigin(origin, all.filter((r) => wanted.has(r.id)));
}
async function computeAgainstOrigin(origin, restaurants2) {
  const { ready, needsGeocode, unlocatable } = partitionForDistance(restaurants2);
  for (const r of needsGeocode) {
    try {
      const place = await resolvePlaceLink(r.mapUrl);
      if (place?.lat != null && place?.lng != null) {
        await setRestaurantCoords(r.id, place.lat, place.lng, place.address);
        ready.push({ id: r.id, lat: place.lat, lng: place.lng });
      } else {
        unlocatable.push(r.id);
      }
    } catch (error) {
      console.error(`[distance] geocode failed for restaurant ${r.id}:`, error instanceof Error ? error.message : error);
      unlocatable.push(r.id);
    }
  }
  for (const id of unlocatable) {
    await setRestaurantWalkSeconds(id, null);
  }
  let computed = 0;
  let matrixFailed = false;
  for (const batch of chunk(ready, MATRIX_CHUNK_SIZE)) {
    try {
      const elements = await walkingMatrix(origin, batch.map((r) => `${r.lat},${r.lng}`));
      const seconds = extractWalkSeconds(elements);
      for (let i = 0; i < batch.length; i++) {
        await setRestaurantWalkSeconds(batch[i].id, seconds[i] ?? null);
        if (seconds[i] != null) computed++;
      }
    } catch (error) {
      console.error(`[distance] walkingMatrix failed (${batch.length} destinations):`, error instanceof Error ? error.message : error);
      matrixFailed = true;
    }
  }
  return { computed, unlocatable: unlocatable.length, matrixFailed };
}
async function maybeComputeOneDistance(wheelId, restaurantId) {
  const origin = await activeOrigin(wheelId);
  if (!origin) return;
  const restaurant = await getRestaurantById(restaurantId);
  if (!restaurant) return;
  const { ready, needsGeocode } = partitionForDistance([restaurant]);
  let target = ready[0];
  if (!target && needsGeocode[0]) {
    try {
      const place = await resolvePlaceLink(needsGeocode[0].mapUrl);
      if (place?.lat != null && place?.lng != null) {
        await setRestaurantCoords(restaurantId, place.lat, place.lng, place.address);
        target = { id: restaurantId, lat: place.lat, lng: place.lng };
      }
    } catch (error) {
      console.error(`[distance] geocode failed for restaurant ${restaurantId}:`, error instanceof Error ? error.message : error);
    }
  }
  if (!target) return;
  try {
    const elements = await walkingMatrix(origin, [`${target.lat},${target.lng}`]);
    const [seconds] = extractWalkSeconds(elements);
    await setRestaurantWalkSeconds(restaurantId, seconds ?? null);
  } catch (error) {
    console.error(`[distance] walkingMatrix failed for restaurant ${restaurantId}:`, error instanceof Error ? error.message : error);
  }
}

// server/openHours.ts
var HOURS_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1e3;
var MAX_PER_RUN = 25;
async function refreshWheelHours(wheelId) {
  if (!isPlacesConfigured()) return { updated: 0, providerFailed: false };
  let targets;
  try {
    targets = (await getRestaurantsNeedingHours(wheelId, HOURS_STALE_AFTER_MS)).slice(0, MAX_PER_RUN);
  } catch (err) {
    console.error("[openHours] failed to list restaurants needing hours", err);
    return { updated: 0, providerFailed: false };
  }
  if (targets.length === 0) return { updated: 0, providerFailed: false };
  let updated = 0;
  let providerFailed = false;
  for (const t2 of targets) {
    try {
      let placeId = t2.placeId;
      if (!placeId && t2.mapUrl) {
        const resolved = await resolvePlaceLink(t2.mapUrl);
        if (resolved?.placeId) {
          placeId = resolved.placeId;
          await setRestaurantPlaceId(t2.id, placeId);
        }
      }
      if (!placeId) {
        await setRestaurantHours(t2.id, null, null);
        continue;
      }
      const hours = await fetchPlaceHours(placeId, { withRating: t2.googleRating == null });
      await setRestaurantHours(t2.id, hours?.periods ?? null, hours?.utcOffsetMinutes ?? null, hours);
      updated += 1;
    } catch (err) {
      providerFailed = true;
      console.error(`[openHours] refresh failed for restaurant ${t2.id}`, err);
    }
  }
  return { updated, providerFailed };
}
async function maybeFetchOneRestaurantHours(restaurantId, placeId, opts = {}) {
  if (!placeId || !isPlacesConfigured()) return;
  try {
    const hours = await fetchPlaceHours(placeId, opts);
    await setRestaurantHours(restaurantId, hours?.periods ?? null, hours?.utcOffsetMinutes ?? null, hours);
  } catch (err) {
    console.error(`[openHours] initial fetch failed for restaurant ${restaurantId}`, err);
  }
}

// server/routers.ts
function todayView(rows, now, viewerId) {
  const revealed = (r) => r.spunBy === viewerId || now.getTime() - r.spunAt.getTime() >= SPIN_REVEAL_DELAY_MS;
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
      mapUrl: r.mapUrl
    };
  });
  const last = rows.reduce((a, b) => !a || bySpinOrder(b, a) > 0 ? b : a, null);
  const latestSpin = last ? {
    id: last.id,
    restaurantId: last.restaurantId,
    restaurantName: last.restaurantName,
    spunBy: last.spunBy,
    spunByName: last.spunByName,
    spunAt: last.spunAt,
    ageMs: now.getTime() - last.spunAt.getTime()
  } : null;
  return { today, latestSpin };
}
var PRESENCE_TTL_MS = 25e3;
var placeLinkSchema = z2.string().max(512).nullable().optional().refine((v) => !v?.trim() || safePlaceLink(v) !== null, "Link must go to a known map or restaurant site").transform(safePlaceLink);
var nearbyPlaceSchema = z2.object({
  placeId: z2.string().min(1).max(256),
  name: z2.string().min(1).max(128),
  lat: z2.number().min(-90).max(90).nullable(),
  lng: z2.number().min(-180).max(180).nullable(),
  address: z2.string().max(512).nullable(),
  priceLevel: z2.number().int().min(1).max(4).nullable(),
  cuisine: z2.string().max(64).nullable(),
  mapUrl: placeLinkSchema,
  // Google's rating and review count from the same search result — stored for
  // display (the team's own stars are what weight a spin).
  rating: z2.number().min(1).max(5).nullable().optional(),
  ratingCount: z2.number().int().min(0).nullable().optional()
});
async function addNearbyPlaces(wheelId, userId, places) {
  const [existing, wheelTags] = await Promise.all([
    getWheelPlaceIds(wheelId),
    getTagsForWheel(wheelId)
  ]);
  const fresh = [];
  let duplicates = 0;
  for (const place of places) {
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
          ratingCount: place.ratingCount ?? null
        }
      };
    })
  );
  await Promise.allSettled([
    ...rows.map(
      (r) => maybeFetchOneRestaurantHours(r.id, r.placeId, {
        withRating: fresh.find((f) => f.placeId === r.placeId)?.rating == null
      })
    ),
    computeDistancesFor(wheelId, rows.map((r) => r.id))
  ]);
  return { added: rows.length, duplicates, ids: rows.map((r) => r.id) };
}
function wheelWeights(wheel, rests, ratingRows, spinFacts, ids, now) {
  const lastLunchAt = /* @__PURE__ */ new Map();
  if (spinFacts) lunchStats(spinFacts).byRestaurant.forEach((l, id) => lastLunchAt.set(id, l.lastLunchAt));
  return placeWeights({
    ids,
    fairness: wheel.fairnessMode,
    rotate: wheel.rotateCuisines,
    lastLunchAt,
    cuisineOf: new Map(rests.map((r) => [r.id, r.tags.find((t2) => t2.category === "cuisine")?.id ?? null])),
    averages: averageMapFromRows(ratingRows),
    now
  });
}
async function requireVoting(wheelId, userId) {
  const [wheel, isMember] = await Promise.all([getWheelById(wheelId), isWheelMember(wheelId, userId)]);
  if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
  if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
  if (!wheel.isShared || !wheel.votingEnabled) {
    throw new TRPCError3({ code: "PRECONDITION_FAILED", message: "Voting is off on this wheel" });
  }
}
var appRouter = router({
  system: systemRouter,
  auth: router({
    me: publicProcedure.query((opts) => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true };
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
      return { success: true, ...result };
    })
  }),
  // ─── Account ────────────────────────────────────────────────────────────────
  account: router({
    // Team wheels deleting this account would take away from teammates.
    ownedTeamWheels: protectedProcedure.query(async ({ ctx }) => getOwnedTeamWheels(ctx.user.id))
  }),
  // ─── Wheels ─────────────────────────────────────────────────────────────────
  wheels: router({
    // Give a wheel to one of its members — the owner only, and only to someone
    // already on it. How a team keeps its wheel when the owner deletes their account.
    transferOwnership: protectedProcedure.input(z2.object({ wheelId: z2.number(), toUserId: z2.number() })).mutation(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.wheelId);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      if (wheel.ownerId !== ctx.user.id) throw new TRPCError3({ code: "FORBIDDEN" });
      const ok = await transferWheelOwnership(input.wheelId, ctx.user.id, input.toUserId);
      if (!ok) throw new TRPCError3({ code: "BAD_REQUEST", message: "That person isn't on this wheel." });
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
    bootstrap: publicProcedure.input(z2.object({ wheelId: z2.number().nullable().optional() })).query(async ({ ctx, input }) => {
      const user = ctx.user;
      if (!user) {
        return { user: null, wheels: [], wheelId: null, wheel: null, restaurants: [], tags: [], ratings: [], today: [] };
      }
      const guessedWheelId = speculativeWheelId(input.wheelId, user.defaultWheelId);
      const [wheels2, guessedWheel] = await Promise.all([
        getUserWheels(user.id),
        guessedWheelId == null ? void 0 : getWheelById(guessedWheelId)
      ]);
      const wheelId = resolveBootstrapWheelId(
        wheels2.map((w) => w.id),
        input.wheelId,
        user.defaultWheelId
      );
      if (wheelId == null) {
        return { user, wheels: wheels2, wheelId: null, wheel: null, restaurants: [], tags: [], ratings: [], today: [] };
      }
      const wheel = wheelId === guessedWheelId ? guessedWheel : await getWheelById(wheelId);
      if (!wheel) {
        return { user, wheels: wheels2, wheelId, wheel: null, restaurants: [], tags: [], ratings: [], today: [] };
      }
      const now = /* @__PURE__ */ new Date();
      const [members, owner, rests, tagRows, ratingRows, exclusions, todayRows] = await Promise.all([
        getWheelMembers(wheelId),
        getUserById(wheel.ownerId),
        getRestaurantsByWheel(wheelId),
        getTagsForWheel(wheelId),
        getWheelRatingRows(wheelId),
        getExclusions(wheelId, wheel.exclusionDays),
        getSpinsSince(wheelId, startOfTaipeiDay(now))
      ]);
      const restaurants2 = rests.map((r) => ({
        ...r,
        isExcluded: exclusions.has(r.id),
        excludedUntil: exclusions.get(r.id) ?? null,
        ...hoursView(r.openHours, r.utcOffsetMinutes, r.walkSeconds, now)
      }));
      return {
        user,
        wheels: wheels2,
        wheelId,
        wheel: { ...wheel, members, owner },
        restaurants: restaurants2,
        tags: tagRows,
        ratings: summarizeRatings(ratingRows, user.id),
        // Whether lunch is already decided decides what the Wheel tab IS, so it
        // has to arrive with the entry payload — a second request would show a
        // wheel asking to be spun and then take it away.
        today: todayView(todayRows, now, user.id).today
      };
    }),
    // ── Guest (no sign-in) reads ──────────────────────────────────────────────
    // Public-safe wheel for the /w/:id guest view. Only public wheels resolve;
    // anything else is NOT_FOUND (a once-public wheel that went private reads the
    // same — the client shows a graceful "not available" state). Output is shaped
    // through `toPublicWheel` so no owner/member PII can leak.
    // Superseded by publicBootstrap below for the /w/:id page itself; kept as the
    // single-wheel read for callers that already have the restaurants.
    getPublic: publicProcedure.input(z2.object({ id: z2.number() })).query(async ({ input }) => {
      const wheel = await getWheelById(input.id);
      if (!wheel || !wheel.isPublic) throw new TRPCError3({ code: "NOT_FOUND" });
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
    publicBootstrap: publicProcedure.input(z2.object({ id: z2.number() })).query(async ({ input }) => {
      const [wheel, rests] = await Promise.all([
        getWheelById(input.id),
        getRestaurantsByWheel(input.id)
      ]);
      if (!wheel || !wheel.isPublic) throw new TRPCError3({ code: "NOT_FOUND" });
      return { wheel: toPublicWheel(wheel), restaurants: rests.map(toPublicRestaurant) };
    }),
    // Popular public wheels for the landing "try without signing in" section,
    // ranked by spin count. No PII; just id/name/counts.
    listPublic: publicProcedure.input(z2.object({ limit: z2.number().int().min(1).max(24).default(8) })).query(async ({ input }) => getPopularPublicWheels(input.limit)),
    get: protectedProcedure.input(z2.object({ id: z2.number() })).query(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.id);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      const isMember = await isWheelMember(input.id, ctx.user.id);
      if (!isMember && !wheel.isPublic) throw new TRPCError3({ code: "FORBIDDEN" });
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
    realtime: protectedProcedure.input(z2.object({ wheelId: z2.number() })).query(async ({ ctx, input }) => {
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      const now = /* @__PURE__ */ new Date();
      const [members, marks, spinsToday, dietary] = await Promise.all([
        getWheelMembers(input.wheelId),
        getRoundMarks(input.wheelId),
        getSpinsSince(input.wheelId, startOfTaipeiDay(now)),
        getPresentDietary(input.wheelId, startOfTaipeiDay(now), ctx.user.id)
      ]);
      const session = {
        ...buildSessionState(marks, now),
        dietary: dietaryForPresent(dietary.prefs, dietary.presentUserIds, ctx.user.id)
      };
      return { members, session, ...todayView(spinsToday, now, ctx.user.id) };
    }),
    create: protectedProcedure.input(z2.object({
      name: z2.string().min(1).max(128),
      isShared: z2.boolean(),
      isPublic: z2.boolean(),
      exclusionDays: z2.number().int().min(0).max(30).default(3),
      fairnessMode: z2.boolean().default(false),
      rotateCuisines: z2.boolean().default(false)
    })).mutation(async ({ ctx, input }) => {
      const inviteToken = input.isShared ? nanoid(16) : void 0;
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
    createFromNearby: protectedProcedure.input(
      z2.object({
        // Capped at the wheel's own segment ceiling — more than this can't be
        // rendered as a spinnable wheel anyway (shared/nearby).
        // The 1..MAX_SEGMENTS bound applies to places + extraNames together
        // (checked below): someone may keep only what they typed on the
        // landing page and untick every nearby place.
        places: z2.array(nearbyPlaceSchema).max(MAX_SEGMENTS),
        name: z2.string().min(1).max(128).optional(),
        // Places the visitor typed into the landing-page demo before signing
        // in (shared/demoDraft). Plain names: no placeId, no location.
        extraNames: z2.array(z2.string().trim().min(1).max(64)).max(MAX_SEGMENTS).optional(),
        // The first run's language, for the one string it names on the
        // user's behalf. Absent = English, the name this always had.
        language: z2.enum(["zh-TW", "en"]).optional(),
        // The point the user searched from, when they picked a place (their
        // office) rather than using raw geolocation. Persisted as the wheel's
        // distance origin so walking times work immediately and the office is
        // already filled in under wheel settings — the same thing they just
        // told us, not a second setup step.
        origin: z2.object({
          lat: z2.number().min(-90).max(90),
          lng: z2.number().min(-180).max(180),
          label: z2.string().min(1).max(64)
        }).nullable().optional()
      })
    ).mutation(async ({ ctx, input }) => {
      const extras = mergeExtraNames(
        input.extraNames ?? [],
        input.places.map((p) => p.name)
      );
      const total = input.places.length + extras.length;
      if (total < 1 || total > MAX_SEGMENTS) {
        throw new TRPCError3({
          code: "BAD_REQUEST",
          message: `A wheel needs 1 to ${MAX_SEGMENTS} places.`
        });
      }
      const name = input.name?.trim() || wheelNameForArea(
        deriveAreaName(input.places.map((p) => p.address)),
        input.language
      );
      const id = await createWheel(ctx.user.id, name, false, false);
      if (input.origin) {
        await setWheelOrigin(id, {
          distanceEnabled: true,
          originLat: input.origin.lat,
          originLng: input.origin.lng,
          originLabel: input.origin.label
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
    copy: protectedProcedure.input(z2.object({ id: z2.number(), name: z2.string().min(1).max(128).optional() })).mutation(async ({ ctx, input }) => {
      const source = await getWheelById(input.id);
      if (!source) throw new TRPCError3({ code: "NOT_FOUND" });
      const isMember = await isWheelMember(input.id, ctx.user.id);
      if (!isMember && !source.isPublic) throw new TRPCError3({ code: "FORBIDDEN" });
      const name = (input.name?.trim() || `${source.name} (copy)`).slice(0, 128);
      const newId = await createWheel(
        ctx.user.id,
        name,
        false,
        false,
        void 0,
        source.exclusionDays,
        source.fairnessMode,
        source.rotateCuisines
      );
      const sameOrigin = source.distanceEnabled && source.originLat != null && source.originLng != null;
      if (sameOrigin) {
        await setWheelOrigin(newId, {
          distanceEnabled: true,
          originLat: Number(source.originLat),
          originLng: Number(source.originLng),
          originLabel: source.originLabel ?? "Office"
        });
      }
      await updateWheel(newId, { sourceWheelId: input.id, votingEnabled: source.votingEnabled });
      const copied = await copyWheelRestaurants(input.id, newId, ctx.user.id, { copyWalkSeconds: sameOrigin });
      return { id: newId, name, restaurants: copied };
    }),
    // "12 teams started from this wheel" — social proof for the owner, and the
    // cheapest possible answer to it: one indexed COUNT, on its own query so the
    // wheel's hot reads never pay for it. Same visibility rule as wheels.get, so
    // the share panel can show it without a surprise FORBIDDEN.
    copyCount: protectedProcedure.input(z2.object({ id: z2.number() })).query(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.id);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      const isMember = await isWheelMember(input.id, ctx.user.id);
      if (!isMember && !wheel.isPublic) throw new TRPCError3({ code: "FORBIDDEN" });
      return { count: await getWheelCopyCount(input.id) };
    }),
    update: protectedProcedure.input(z2.object({
      id: z2.number(),
      name: z2.string().min(1).max(128).optional(),
      isPublic: z2.boolean().optional(),
      isShared: z2.boolean().optional(),
      exclusionDays: z2.number().int().min(0).max(30).optional(),
      fairnessMode: z2.boolean().optional(),
      rotateCuisines: z2.boolean().optional(),
      votingEnabled: z2.boolean().optional()
    })).mutation(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.id);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      if (wheel.ownerId !== ctx.user.id) throw new TRPCError3({ code: "FORBIDDEN" });
      const newInviteToken = input.isShared && !wheel.isShared && !wheel.inviteToken ? nanoid(16) : void 0;
      await updateWheel(input.id, {
        name: input.name,
        isPublic: input.isPublic,
        isShared: input.isShared,
        inviteToken: newInviteToken,
        exclusionDays: input.exclusionDays,
        fairnessMode: input.fairnessMode,
        rotateCuisines: input.rotateCuisines,
        votingEnabled: input.votingEnabled
      });
      return { success: true, inviteToken: newInviteToken ?? wheel.inviteToken ?? null };
    }),
    delete: protectedProcedure.input(z2.object({ id: z2.number() })).mutation(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.id);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      if (wheel.ownerId !== ctx.user.id) throw new TRPCError3({ code: "FORBIDDEN" });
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
    leave: protectedProcedure.input(z2.object({ id: z2.number() })).mutation(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.id);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      if (wheel.ownerId === ctx.user.id) {
        throw new TRPCError3({
          code: "BAD_REQUEST",
          message: "You own this wheel \u2014 delete it instead of leaving"
        });
      }
      const left = await leaveWheel(input.id, ctx.user.id);
      if (!left) throw new TRPCError3({ code: "FORBIDDEN" });
      return { success: true };
    }),
    regenerateInvite: protectedProcedure.input(z2.object({ id: z2.number() })).mutation(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.id);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      if (wheel.ownerId !== ctx.user.id) throw new TRPCError3({ code: "FORBIDDEN" });
      const inviteToken = nanoid(16);
      await updateWheel(input.id, { inviteToken });
      return { inviteToken };
    }),
    join: protectedProcedure.input(z2.object({ token: z2.string() })).mutation(async ({ ctx, input }) => {
      const wheel = await getWheelByInviteToken(input.token);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND", message: "Invalid invite link" });
      if (!wheel.isShared) throw new TRPCError3({ code: "FORBIDDEN", message: "This wheel is not shared" });
      await addWheelMember(wheel.id, ctx.user.id);
      console.log(`[join] user ${ctx.user.id} joined wheel ${wheel.id} ("${wheel.name}"), owner=${wheel.ownerId}, self=${wheel.ownerId === ctx.user.id}`);
      return { wheelId: wheel.id, wheelName: wheel.name };
    }),
    // Wheel auto-opened on entry. Pass null to unset (falls back to the first
    // wheel again). Membership-gated so you can't default to a wheel you can't
    // actually open.
    setDefault: protectedProcedure.input(z2.object({ wheelId: z2.number().nullable() })).mutation(async ({ ctx, input }) => {
      if (input.wheelId !== null) {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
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
    setDistanceOrigin: protectedProcedure.input(z2.object({
      id: z2.number(),
      enabled: z2.boolean(),
      originLat: z2.number().min(-90).max(90).nullable().optional(),
      originLng: z2.number().min(-180).max(180).nullable().optional(),
      originLabel: z2.string().min(1).max(64).optional()
    })).mutation(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.id);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      if (wheel.ownerId !== ctx.user.id) throw new TRPCError3({ code: "FORBIDDEN" });
      const lat = input.originLat !== void 0 ? input.originLat : wheel.originLat != null ? Number(wheel.originLat) : null;
      const lng = input.originLng !== void 0 ? input.originLng : wheel.originLng != null ? Number(wheel.originLng) : null;
      if (input.enabled && (lat == null || lng == null)) {
        throw new TRPCError3({ code: "BAD_REQUEST", message: "Set an origin location first." });
      }
      await setWheelOrigin(input.id, {
        distanceEnabled: input.enabled,
        originLat: lat,
        originLng: lng,
        originLabel: input.originLabel ?? wheel.originLabel ?? "Office"
      });
      const result = input.enabled ? await recomputeWheelDistances(input.id) : { computed: 0, unlocatable: 0, matrixFailed: false };
      return { success: true, ...result };
    }),
    // Manual re-run for the "Recompute" button — same computation as saving a
    // new origin, without changing it. Any member can trigger it (read-only
    // with respect to wheel settings; it only refreshes restaurant rows).
    recomputeDistances: protectedProcedure.input(z2.object({ id: z2.number() })).mutation(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.id);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      const isMember = await isWheelMember(input.id, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      if (!wheel.distanceEnabled) {
        throw new TRPCError3({ code: "PRECONDITION_FAILED", message: "Distance mode isn't on for this wheel." });
      }
      const result = await recomputeWheelDistances(input.id);
      return { success: true, ...result };
    })
  }),
  // ─── Tags ────────────────────────────────────────────────────────────────────
  tags: router({
    list: protectedProcedure.input(z2.object({ wheelId: z2.number() })).query(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.wheelId);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember && !wheel.isPublic) throw new TRPCError3({ code: "FORBIDDEN" });
      return getTagsForWheel(input.wheelId);
    }),
    createCustom: protectedProcedure.input(z2.object({
      name: z2.string().min(1).max(64),
      wheelId: z2.number(),
      category: z2.enum(["cuisine", "food_type", "custom"]).default("custom")
    })).mutation(async ({ ctx, input }) => {
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      const id = await createCustomTag(input.name, ctx.user.id, input.wheelId, input.category);
      return { id };
    })
  }),
  // ─── Restaurants ─────────────────────────────────────────────────────────────
  restaurants: router({
    list: protectedProcedure.input(z2.object({ wheelId: z2.number() })).query(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.wheelId);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember && !wheel.isPublic) throw new TRPCError3({ code: "FORBIDDEN" });
      const rests = await getRestaurantsByWheel(input.wheelId);
      const exclusions = await getExclusions(input.wheelId, wheel.exclusionDays);
      const now = /* @__PURE__ */ new Date();
      return rests.map((r) => ({
        ...r,
        isExcluded: exclusions.has(r.id),
        excludedUntil: exclusions.get(r.id) ?? null,
        ...hoursView(r.openHours, r.utcOffsetMinutes, r.walkSeconds, now)
      }));
    }),
    // The restaurant half of a public wheel (guests spin everything — no exclusion
    // state), public-safe fields only. The /w/:id page reads both halves through
    // wheels.publicBootstrap in one hop; this stays for callers that want just
    // the list.
    listPublic: publicProcedure.input(z2.object({ wheelId: z2.number() })).query(async ({ input }) => {
      const wheel = await getWheelById(input.wheelId);
      if (!wheel || !wheel.isPublic) throw new TRPCError3({ code: "NOT_FOUND" });
      const rests = await getRestaurantsByWheel(input.wheelId);
      return rests.map(toPublicRestaurant);
    }),
    add: protectedProcedure.input(z2.object({
      wheelId: z2.number(),
      name: z2.string().min(1).max(128),
      notes: z2.string().max(500).nullable(),
      tagIds: z2.array(z2.number()),
      mapUrl: placeLinkSchema,
      // When the name came from "Look up" on a pasted Maps link, the client
      // passes the resolved place id through. Storing it is what lets opening
      // hours (and later detail refreshes) work for hand-added restaurants —
      // without it every such row looked like a name-only entry.
      placeId: z2.string().max(256).nullable().optional()
    })).mutation(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.wheelId);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      const id = await addRestaurant(
        input.wheelId,
        ctx.user.id,
        input.name,
        input.notes,
        input.tagIds,
        input.mapUrl ?? null,
        input.placeId ? { placeId: input.placeId, lat: null, lng: null, address: null, priceLevel: null, cuisine: null } : null
      );
      try {
        await maybeComputeOneDistance(input.wheelId, id);
      } catch {
      }
      await maybeFetchOneRestaurantHours(id, input.placeId ?? null, { withRating: true });
      return { id };
    }),
    addBulk: protectedProcedure.input(z2.object({ wheelId: z2.number(), text: z2.string().max(1e4) })).mutation(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.wheelId);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      const existing = await getRestaurantsByWheel(input.wheelId);
      const { names, skipped } = parseRestaurantList(input.text, existing.map((r) => r.name));
      const added = await addRestaurants(input.wheelId, ctx.user.id, names);
      return { added, skipped };
    }),
    update: protectedProcedure.input(z2.object({ id: z2.number(), name: z2.string().min(1).max(128), notes: z2.string().max(500).nullable(), tagIds: z2.array(z2.number()), mapUrl: placeLinkSchema })).mutation(async ({ ctx, input }) => {
      const restaurant = await getRestaurantById(input.id);
      if (!restaurant) throw new TRPCError3({ code: "NOT_FOUND" });
      const wheel = await getWheelById(restaurant.wheelId);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      const isMember = await isWheelMember(restaurant.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN", message: "Only wheel members can edit restaurants" });
      await updateRestaurant(input.id, input.name, input.notes, input.tagIds, input.mapUrl ?? null);
      return { success: true };
    }),
    delete: protectedProcedure.input(z2.object({ id: z2.number() })).mutation(async ({ ctx, input }) => {
      const restaurant = await getRestaurantById(input.id);
      if (!restaurant) throw new TRPCError3({ code: "NOT_FOUND" });
      const wheel = await getWheelById(restaurant.wheelId);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      if (wheel.ownerId !== ctx.user.id) throw new TRPCError3({ code: "FORBIDDEN", message: "Only the wheel creator can delete restaurants" });
      await deleteRestaurant(input.id);
      return { success: true };
    }),
    // Refresh cached opening hours for this wheel's provider-sourced places.
    // Member-gated. Reports providerFailed separately so a misconfigured Places
    // key surfaces as an error instead of a silent "nothing happened".
    refreshHours: protectedProcedure.input(z2.object({ wheelId: z2.number() })).mutation(async ({ ctx, input }) => {
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      if (!isPlacesConfigured()) return { updated: 0, providerFailed: false, configured: false };
      const res = await refreshWheelHours(input.wheelId);
      return { ...res, configured: true };
    }),
    // ── Ratings (1–5 stars per member per place) ──────────────────────────────
    // Any member rates any place on the wheel; re-rating overwrites their star.
    rate: protectedProcedure.input(z2.object({ wheelId: z2.number(), restaurantId: z2.number(), stars: z2.number().int().min(1).max(5) })).mutation(async ({ ctx, input }) => {
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      const restaurant = await getRestaurantById(input.restaurantId);
      if (!restaurant || restaurant.wheelId !== input.wheelId) throw new TRPCError3({ code: "NOT_FOUND" });
      await upsertRestaurantRating(input.restaurantId, ctx.user.id, clampStars(input.stars));
      return { success: true };
    }),
    // Per-restaurant rollup for the wheel: team average + count + the caller's
    // own star. Aggregated by the pure shared/restaurantRating helper.
    ratings: protectedProcedure.input(z2.object({ wheelId: z2.number() })).query(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.wheelId);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember && !wheel.isPublic) throw new TRPCError3({ code: "FORBIDDEN" });
      const rows = await getWheelRatingRows(input.wheelId);
      return summarizeRatings(rows, ctx.user.id);
    })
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
    searchNearby: protectedProcedure.input(
      z2.object({
        // Null/absent = searching before a wheel exists, which is how
        // first-run works: pick the places, THEN the wheel gets built out of
        // them. Without a wheel there's nothing to be a member of and nothing
        // to mark as already-added; with one, both apply exactly as before.
        wheelId: z2.number().nullable().optional(),
        lat: z2.number().min(-90).max(90),
        lng: z2.number().min(-180).max(180),
        radius: z2.number().int().min(100).max(5e3).optional(),
        keyword: z2.string().max(120).optional(),
        // Absent = prominence, which is what ADD NEARBY and the name search
        // have always sent. First-run asks for distance (BACKLOG.md 1a);
        // distance takes no radius, so `radius` is ignored with it.
        rankBy: z2.enum(["prominence", "distance"]).optional(),
        // How many ranked places to return. Absent = one wheel's worth
        // (MAX_SEGMENTS). First-run asks for the whole page (CANDIDATE_POOL)
        // so it can filter on the client without another request (1b/1c).
        limit: z2.number().int().min(1).max(CANDIDATE_POOL).optional(),
        // `nextPageToken` from a previous response: the next 20 of the same
        // search, i.e. the next ring out when ranked by distance.
        pageToken: z2.string().min(1).max(2048).optional(),
        // Names and addresses in this language. Absent = zh-TW (see
        // shared/nearbyQuery), which is also what the ADD NEARBY dialog and
        // the name search get until they pass the UI language themselves.
        language: z2.enum(["zh-TW", "en"]).optional()
      })
    ).mutation(async ({ ctx, input }) => {
      if (input.wheelId != null) {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      }
      if (!isPlacesConfigured()) {
        throw new TRPCError3({
          code: "PRECONDITION_FAILED",
          message: "Nearby search isn't configured on this server."
        });
      }
      const rankBy = input.rankBy ?? "prominence";
      const radius = rankBy === "distance" ? null : input.radius ?? DEFAULT_RADIUS_M;
      let res;
      try {
        res = await searchNearbyRestaurants({
          lat: input.lat,
          lng: input.lng,
          rankBy,
          radius,
          keyword: input.keyword,
          pageToken: input.pageToken,
          language: input.language
        });
      } catch {
        throw new TRPCError3({
          code: "BAD_GATEWAY",
          message: "Couldn't reach the place provider. Try again in a moment."
        });
      }
      const failure = classifyPlacesStatus(res.status, res.error_message);
      if (failure) {
        if (failure.quota) {
          console.error(`[places] QUOTA EXHAUSTED on searchNearby (status=${res.status})`);
        }
        throw new TRPCError3({ code: failure.code, message: failure.message });
      }
      const origin = { lat: input.lat, lng: input.lng };
      const mapped = mapProviderResults(res.results ?? [], origin).filter(isCandidate);
      const ranked = rankNearby(mapped, {}, { maxSegments: input.limit });
      let segments = mergeWalkTimes(ranked.segments, []);
      try {
        const elements = await walkingMatrix(origin, routableCoords(ranked.segments));
        segments = mergeWalkTimes(ranked.segments, elements);
      } catch {
      }
      const existing = input.wheelId == null ? /* @__PURE__ */ new Set() : await getWheelPlaceIds(input.wheelId);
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
        alreadyAdded: existing.has(p.placeId)
      }));
      return {
        places,
        chainsGrouped: ranked.chainsGrouped,
        lowDensity: ranked.lowDensity,
        radius,
        nextPageToken: res.next_page_token ?? null
      };
    }),
    // Persist a chosen nearby place onto the wheel as a provider-sourced
    // restaurant. De-duplicated by placeId so the same physical spot can't be
    // added twice. Reuses `restaurants.add`'s ownership model (any member adds).
    addNearby: protectedProcedure.input(
      z2.object({
        wheelId: z2.number(),
        place: nearbyPlaceSchema
      })
    ).mutation(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.wheelId);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      const existing = await getWheelPlaceIds(input.wheelId);
      if (existing.has(input.place.placeId)) {
        return { id: null, duplicate: true };
      }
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
          ratingCount: input.place.ratingCount ?? null
        }
      );
      try {
        await maybeComputeOneDistance(input.wheelId, id);
      } catch {
      }
      await maybeFetchOneRestaurantHours(id, input.place.placeId, { withRating: input.place.rating == null });
      return { id, duplicate: false, taggedAs: cuisineTag?.name ?? null };
    }),
    // Batch of the above. The dialog lets you tick several spots and add them
    // together, which used to be one mutation — and one cold round trip — per
    // row. Same de-dup, tagging and enrichment contract as addNearby; see
    // `addNearbyPlaces`.
    addNearbyBulk: protectedProcedure.input(
      z2.object({
        wheelId: z2.number(),
        places: z2.array(nearbyPlaceSchema).min(1).max(MAX_SEGMENTS)
      })
    ).mutation(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.wheelId);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      const { added, duplicates } = await addNearbyPlaces(
        input.wheelId,
        ctx.user.id,
        input.places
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
    searchPlaces: protectedProcedure.input(
      z2.object({
        query: z2.string().min(1).max(200),
        // Optional bias toward a known position, when we have one.
        lat: z2.number().min(-90).max(90).nullable().optional(),
        lng: z2.number().min(-180).max(180).nullable().optional(),
        language: z2.enum(["zh-TW", "en"]).optional()
      })
    ).mutation(async ({ input }) => {
      if (!isPlacesConfigured()) {
        throw new TRPCError3({
          code: "PRECONDITION_FAILED",
          message: "Place search isn't configured on this server."
        });
      }
      let res;
      try {
        const bias = input.lat != null && input.lng != null ? { lat: input.lat, lng: input.lng } : null;
        res = await searchPlacesByText(input.query, bias, input.language);
      } catch {
        throw new TRPCError3({
          code: "BAD_GATEWAY",
          message: "Couldn't reach the place provider. Try again in a moment."
        });
      }
      const failure = classifyPlacesStatus(res.status, res.errorMessage);
      if (failure) {
        if (failure.quota) {
          console.error(`[places] QUOTA EXHAUSTED on searchPlaces (status=${res.status})`);
        }
        throw new TRPCError3({ code: failure.code, message: failure.message });
      }
      return { places: res.candidates.slice(0, 8) };
    }),
    // Resolve a pasted Google Maps link into a nameable place (Place Details /
    // Find Place, expanding short links). Read-only proposal — the client
    // prefills the add form and the user confirms; the write still goes through
    // restaurants.add. Member-gated; degrades like searchNearby when unconfigured.
    resolveLink: protectedProcedure.input(
      z2.object({
        // Nullable for the same reason as searchNearby: the location picker
        // resolves links during first run, before any wheel exists. With a
        // wheel, the membership check is unchanged.
        wheelId: z2.number().nullable().optional(),
        url: z2.string().min(1).max(2048),
        language: z2.enum(["zh-TW", "en"]).optional()
      })
    ).mutation(async ({ ctx, input }) => {
      if (input.wheelId != null) {
        const isMember = await isWheelMember(input.wheelId, ctx.user.id);
        if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      }
      if (!isPlacesConfigured()) {
        throw new TRPCError3({
          code: "PRECONDITION_FAILED",
          message: "Place lookup isn't configured on this server."
        });
      }
      let place;
      try {
        place = await resolvePlaceLink(input.url, input.language);
      } catch {
        throw new TRPCError3({
          code: "BAD_GATEWAY",
          message: "Couldn't reach the place provider. Try again in a moment."
        });
      }
      if (!place) {
        throw new TRPCError3({
          code: "NOT_FOUND",
          message: "Couldn't find a place in that link. Paste a Google Maps place link."
        });
      }
      return { place };
    })
  }),
  // ─── Spins ───────────────────────────────────────────────────────────────────
  spins: router({
    // What each place weighs before today's votes, and why, for the "This round"
    // panel. Every place on the wheel: which of them are in play, and the votes,
    // change under the panel while it is open, and it works those in itself
    // (shared/odds `roundOdds`). Asked for only when the panel opens.
    weights: protectedProcedure.input(z2.object({ wheelId: z2.number() })).query(async ({ ctx, input }) => {
      const [wheel, isMember] = await Promise.all([
        getWheelById(input.wheelId),
        isWheelMember(input.wheelId, ctx.user.id)
      ]);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      const [rests, ratingRows, spinFacts] = await Promise.all([
        getRestaurantsByWheel(input.wheelId),
        getWheelRatingRows(input.wheelId),
        wheel.fairnessMode || wheel.rotateCuisines ? getSpinFacts(input.wheelId) : void 0
      ]);
      return wheelWeights(wheel, rests, ratingRows, spinFacts, rests.map((r) => r.id), /* @__PURE__ */ new Date());
    }),
    // Server-authoritative spin: the server picks the winner among the eligible
    // restaurants and records it, so a shared wheel can't be tampered with from
    // the client. The candidate ids are the restaurants currently on the
    // caller's wheel (after their tag filter); the server re-validates them
    // against the wheel and the live exclusion window before choosing.
    create: protectedProcedure.input(
      z2.object({
        wheelId: z2.number(),
        candidateIds: z2.array(z2.number()).min(1),
        // The caller's own announced decision this spin takes the place of.
        replacesSpinId: z2.number().optional()
      })
    ).mutation(async ({ ctx, input }) => {
      const [wheel, isMember] = await Promise.all([
        getWheelById(input.wheelId),
        isWheelMember(input.wheelId, ctx.user.id)
      ]);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      const now = /* @__PURE__ */ new Date();
      const [rests, exclusions, roundMarks2, ratingRows, spinFacts, dietary] = await Promise.all([
        getRestaurantsByWheel(input.wheelId),
        getExclusions(input.wheelId, wheel.exclusionDays),
        getRoundMarks(input.wheelId),
        getWheelRatingRows(input.wheelId),
        wheel.fairnessMode || wheel.rotateCuisines ? getSpinFacts(input.wheelId) : void 0,
        getPresentDietary(input.wheelId, startOfTaipeiDay(now), ctx.user.id)
      ]);
      const valid = new Set(rests.map((r) => r.id));
      const session = {
        ...buildSessionState(roundMarks2, now),
        dietary: dietaryForPresent(dietary.prefs, dietary.presentUserIds, ctx.user.id)
      };
      const vetoed = new Set(vetoedIds(session));
      const avoidedTags = new Set(excludedDietaryTagIds(session));
      const dietaryBlocked = new Set(
        avoidedTags.size === 0 ? [] : rests.filter((r) => r.tags.some((t2) => avoidedTags.has(t2.id))).map((r) => r.id)
      );
      const closedNow = new Set(
        rests.filter((r) => {
          const h = hoursView(r.openHours, r.utcOffsetMinutes, r.walkSeconds, now);
          return h.openStatus === "closed" || h.tooLate;
        }).map((r) => r.id)
      );
      const eligible = input.candidateIds.filter(
        (id2) => valid.has(id2) && !exclusions.has(id2) && !vetoed.has(id2) && !dietaryBlocked.has(id2) && !closedNow.has(id2)
      );
      if (eligible.length === 0) {
        const blockedOnlyByHours = input.candidateIds.some(
          (id2) => valid.has(id2) && !exclusions.has(id2) && !vetoed.has(id2) && !dietaryBlocked.has(id2)
        );
        throw new TRPCError3({
          code: "BAD_REQUEST",
          message: blockedOnlyByHours ? "Every restaurant on this wheel is closed right now." : "No eligible restaurants to spin"
        });
      }
      const base = wheelWeights(wheel, rests, ratingRows, spinFacts, eligible, now);
      const restaurantId = pickWeighted(applyVoteWeights(base, voteCounts(session)));
      const [id] = await Promise.all([
        recordSpin(input.wheelId, restaurantId, ctx.user.id),
        clearRoundVotes(input.wheelId),
        input.replacesSpinId == null ? void 0 : releaseAcceptedSpin(input.replacesSpinId, input.wheelId, ctx.user.id)
      ]);
      return { id, restaurantId };
    }),
    history: protectedProcedure.input(z2.object({ wheelId: z2.number() })).query(async ({ ctx, input }) => {
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      return getSpinHistory(input.wheelId);
    }),
    // The today card on a personal wheel. Shared wheels get the same rows from
    // wheels.realtime, which they already poll — they never call this.
    today: protectedProcedure.input(z2.object({ wheelId: z2.number() })).query(async ({ ctx, input }) => {
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      const now = /* @__PURE__ */ new Date();
      return todayView(await getSpinsSince(input.wheelId, startOfTaipeiDay(now)), now, ctx.user.id).today;
    }),
    // ACCEPT — "we're eating here". Flips this spin to the full-window exclusion
    // tier and, on a shared wheel, notifies the rest of the team. Idempotent:
    // acceptSpin no-ops (and creates no duplicate notification) if it's already
    // accepted or isn't the caller's own spin.
    accept: protectedProcedure.input(z2.object({ wheelId: z2.number(), spinId: z2.number() })).mutation(async ({ ctx, input }) => {
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      const result = await acceptSpin(input.spinId, input.wheelId, ctx.user.id);
      return { success: result != null };
    }),
    // "We didn't go." Only the person who spun it can say so — it changes what
    // the whole team is excluded from and what History counts.
    markSkipped: protectedProcedure.input(z2.object({ wheelId: z2.number(), spinId: z2.number() })).mutation(async ({ ctx, input }) => {
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      const ok = await markSpinSkipped(input.spinId, input.wheelId, ctx.user.id);
      if (!ok) throw new TRPCError3({ code: "NOT_FOUND" });
      return { success: true };
    }),
    reenable: protectedProcedure.input(z2.object({ wheelId: z2.number(), restaurantId: z2.number() })).mutation(async ({ ctx, input }) => {
      const wheel = await getWheelById(input.wheelId);
      if (!wheel) throw new TRPCError3({ code: "NOT_FOUND" });
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      await reenableRestaurant(input.wheelId, input.restaurantId, wheel.exclusionDays);
      return { success: true };
    })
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
    })
  }),
  // ─── Presence ────────────────────────────────────────────────────────────────
  presence: router({
    // "Who's here right now" for a shared wheel. Joining/leaving is driven by the
    // lifetime of this SSE subscription; the server ref-counts connections so a
    // user with multiple tabs shows once and disappears only when all close.
    // Heartbeat + roster in one call: the client polls this (~10s); a user is
    // "online" while their last ping is within the TTL. Multiple tabs collapse
    // to one row (keyed by user), and stale rows simply age out.
    ping: protectedProcedure.input(z2.object({ wheelId: z2.number() })).mutation(async ({ ctx, input }) => {
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      await pingPresence(input.wheelId, ctx.user.id, ctx.user.name);
      const now = Date.now();
      const rows = await getActivePresence(input.wheelId, new Date(now - PRESENCE_TTL_MS));
      return activePresence(rows, now, PRESENCE_TTL_MS);
    })
  }),
  // ─── Session (vetoes & votes) ─────────────────────────────────────────────────
  session: router({
    // `on` says what the person asked for — this mark on, or off — rather than
    // "the other way round from whatever you have". The panel answers a tap
    // before the server does, so a toggle would turn a retry, or a mark already
    // changed on their other phone, into the opposite of what they are looking
    // at. Left out only by a page loaded before `on` existed: those toggle.
    veto: protectedProcedure.input(z2.object({ wheelId: z2.number(), restaurantId: z2.number(), on: z2.boolean().optional() })).mutation(async ({ ctx, input }) => {
      await requireVoting(input.wheelId, ctx.user.id);
      await setRoundMark(input.wheelId, "veto", input.restaurantId, ctx.user.id, input.on);
      return { success: true };
    }),
    vote: protectedProcedure.input(z2.object({ wheelId: z2.number(), restaurantId: z2.number(), on: z2.boolean().optional() })).mutation(async ({ ctx, input }) => {
      await requireVoting(input.wheelId, ctx.user.id);
      await setRoundMark(input.wheelId, "vote", input.restaurantId, ctx.user.id, input.on);
      return { success: true };
    }),
    // Today's votes and vetoes only. Anyone's "I don't eat" is theirs, and a
    // teammate pressing Clear used to wipe it.
    clear: protectedProcedure.input(z2.object({ wheelId: z2.number() })).mutation(async ({ ctx, input }) => {
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      await clearRoundMarks(input.wheelId);
      return { success: true };
    })
  }),
  // ─── The signed-in person's own settings ─────────────────────────────────────
  me: router({
    // "I don't eat": set once, applies on every wheel, but only on the days
    // this person opens that wheel (shared/session `dietaryForPresent`).
    dietary: protectedProcedure.query(({ ctx }) => getUserDietary(ctx.user.id)),
    setDietary: protectedProcedure.input(z2.object({ tagIds: z2.array(z2.number().int().positive()).max(64) })).mutation(async ({ ctx, input }) => {
      await setUserDietary(ctx.user.id, input.tagIds);
      return { tagIds: Array.from(new Set(input.tagIds)) };
    })
  }),
  // ─── Statistics ─────────────────────────────────────────────────────────────
  stats: router({
    getRestaurantStats: protectedProcedure.input(z2.object({ wheelId: z2.number() })).query(async ({ ctx, input }) => {
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      return getRestaurantStats(input.wheelId);
    }),
    // Team taste: aggregate the wheel's star ratings into overall mood +
    // crowd-favourite places + cuisines the team leans toward / cools on.
    tasteProfile: protectedProcedure.input(z2.object({ wheelId: z2.number() })).query(async ({ ctx, input }) => {
      const isMember = await isWheelMember(input.wheelId, ctx.user.id);
      if (!isMember) throw new TRPCError3({ code: "FORBIDDEN" });
      const summaries = summarizeRatings(await getWheelRatingRows(input.wheelId), ctx.user.id);
      const rests = await getRestaurantsByWheel(input.wheelId);
      const metaById = new Map(rests.map((r) => [r.id, r]));
      const items = summaries.map((s) => {
        const r = metaById.get(s.restaurantId);
        const cuisine = r?.tags.find((t2) => t2.category === "cuisine")?.name ?? r?.cuisine ?? null;
        return { restaurantId: s.restaurantId, name: r?.name ?? "Unknown", cuisine, average: s.average, count: s.count };
      });
      return buildTasteProfile(items);
    })
  })
});

// server/_core/context.ts
async function createContext(opts) {
  let user = null;
  try {
    user = await sdk.authenticateRequest(opts.req);
  } catch (error) {
    user = null;
  }
  return {
    req: opts.req,
    res: opts.res,
    user
  };
}

// server/_core/app.ts
function createApp() {
  const app2 = express();
  app2.use(express.json({ limit: "50mb" }));
  app2.use(express.urlencoded({ limit: "50mb", extended: true }));
  app2.get(["/healthz", "/api/healthz"], (_req, res) => res.status(200).json({ ok: true }));
  registerOAuthRoutes(app2);
  registerGoogleAuthRoutes(app2);
  app2.use(
    "/api/trpc",
    createExpressMiddleware({ router: appRouter, createContext })
  );
  app2.use((req, res, next) => {
    if (!req.path.startsWith("/api")) return next();
    res.status(404).json({ error: "Not found", path: req.url, originalUrl: req.originalUrl });
  });
  return app2;
}

// server/_core/vercelHandler.ts
var app = createApp();
function handler(req, res) {
  const url = req.url ?? "/";
  if (!url.startsWith("/api")) {
    req.url = "/api" + (url.startsWith("/") ? url : "/" + url);
  }
  return app(req, res);
}
export {
  handler as default
};
