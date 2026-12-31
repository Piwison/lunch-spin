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
  varchar,
} from "drizzle-orm/mysql-core";

export const users = mysqlTable("users", {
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
  lastReadNotificationAt: timestamp("lastReadNotificationAt"),
});

export type User = typeof users.$inferSelect;
export type InsertUser = typeof users.$inferInsert;

// ─── Wheels ───────────────────────────────────────────────────────────────────

export const wheels = mysqlTable("wheels", {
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
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  // getWheelList reads owned wheels by ownerId; join-by-invite looks up inviteToken.
  ownerIdx: index("wheels_owner_idx").on(t.ownerId),
  inviteTokenIdx: index("wheels_invite_token_idx").on(t.inviteToken),
  // "How many wheels came from this one" — a plain count on a non-unique column.
  sourceIdx: index("wheels_source_idx").on(t.sourceWheelId),
}));

export type Wheel = typeof wheels.$inferSelect;
export type InsertWheel = typeof wheels.$inferInsert;

// ─── Wheel Members (for shared wheels) ────────────────────────────────────────

export const wheelMembers = mysqlTable("wheel_members", {
  id: int("id").autoincrement().primaryKey(),
  wheelId: int("wheelId").notNull(),
  userId: int("userId").notNull(),
  joinedAt: timestamp("joinedAt").defaultNow().notNull(),
}, (t) => ({
  // isWheelMember (WHERE wheelId AND userId) runs on every shared-wheel poll;
  // getWheelList reads a user's memberships (WHERE userId).
  wheelUserIdx: index("wheel_members_wheel_user_idx").on(t.wheelId, t.userId),
  userIdx: index("wheel_members_user_idx").on(t.userId),
}));

export type WheelMember = typeof wheelMembers.$inferSelect;

// ─── Tags ─────────────────────────────────────────────────────────────────────

export const tags = mysqlTable("tags", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 64 }).notNull(),
  category: mysqlEnum("category", ["cuisine", "food_type", "custom"]).notNull(),
  color: varchar("color", { length: 32 }).notNull().default("#6366f1"),
  createdBy: int("createdBy"), // null = predefined system tag
  wheelId: int("wheelId"), // null = global/system tag; otherwise scoped to one wheel
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  // getTagsForWheel filters by wheelId (plus the null/global set).
  wheelIdx: index("tags_wheel_idx").on(t.wheelId),
}));

export type Tag = typeof tags.$inferSelect;
export type InsertTag = typeof tags.$inferInsert;

// ─── Restaurants ──────────────────────────────────────────────────────────────

export const restaurants = mysqlTable("restaurants", {
  id: int("id").autoincrement().primaryKey(),
  wheelId: int("wheelId").notNull(),
  name: varchar("name", { length: 128 }).notNull(),
  notes: text("notes"),
  mapUrl: varchar("mapUrl", { length: 512 }), // optional Google Maps link for DIRECTIONS
  addedBy: int("addedBy").notNull(),
  primaryTagId: int("primaryTagId"), // determines wheel segment color
  // ── Located-place fields (P0 "located wheel"). placeId null + source="user"
  //    preserves the original user-typed restaurant as a subtype. ──
  placeId: varchar("placeId", { length: 256 }), // provider place id; null = user-typed
  lat: decimal("lat", { precision: 9, scale: 6 }),
  lng: decimal("lng", { precision: 9, scale: 6 }),
  address: varchar("address", { length: 512 }),
  priceLevel: int("priceLevel"), // 1..4 (nullable)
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
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  // restaurants.list / stats / distance all scope by wheelId.
  wheelIdx: index("restaurants_wheel_idx").on(t.wheelId),
}));

export type Restaurant = typeof restaurants.$inferSelect;
export type InsertRestaurant = typeof restaurants.$inferInsert;

// ─── Restaurant ↔ Tag join ────────────────────────────────────────────────────

export const restaurantTags = mysqlTable("restaurant_tags", {
  id: int("id").autoincrement().primaryKey(),
  restaurantId: int("restaurantId").notNull(),
  tagId: int("tagId").notNull(),
}, (t) => ({
  // The tag join loads all tags for a wheel's restaurants (WHERE restaurantId IN …);
  // tag filtering looks up rows by tagId.
  restaurantIdx: index("restaurant_tags_restaurant_idx").on(t.restaurantId),
  tagIdx: index("restaurant_tags_tag_idx").on(t.tagId),
}));

export type RestaurantTag = typeof restaurantTags.$inferSelect;

// ─── Restaurant ratings ───────────────────────────────────────────────────────
// A 1–5 star verdict per member per place (shared/restaurantRating.ts). One
// upsert-able row per (restaurant, user); a place's team rating is the average.
// Supersedes the old per-spin loved/ok/never enum on spin_history. The composite
// PK is restaurantId-first, so per-restaurant aggregate reads use it directly.
export const restaurantRatings = mysqlTable("restaurant_ratings", {
  restaurantId: int("restaurantId").notNull(),
  userId: int("userId").notNull(),
  stars: int("stars").notNull(), // 1..5, enforced in shared/restaurantRating.ts
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.restaurantId, t.userId] }) }));

export type RestaurantRating = typeof restaurantRatings.$inferSelect;

// ─── Spin History ─────────────────────────────────────────────────────────────

export const spinHistory = mysqlTable("spin_history", {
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
  skipped: boolean("skipped").default(false).notNull(),
}, (t) => ({
  // The hottest table: the latest spin (WHERE wheelId ORDER BY spunAt DESC, now
  // served by wheels.realtime), history, and exclusion all scope by wheelId +
  // recency; per-restaurant lookups go through restaurantIdx.
  wheelSpunAtIdx: index("spin_history_wheel_spun_at_idx").on(t.wheelId, t.spunAt),
  restaurantIdx: index("spin_history_restaurant_idx").on(t.restaurantId),
}));

export type SpinHistory = typeof spinHistory.$inferSelect;
export type InsertSpinHistory = typeof spinHistory.$inferInsert;

// ─── Notifications ────────────────────────────────────────────────────────────
// One row per ACCEPT on a shared wheel, fanned out to the whole team via the
// bell. The actor (who accepted) is recorded so we never notify them of their
// own choice; read/unread is per-user via users.lastReadNotificationAt.

export const notifications = mysqlTable("notifications", {
  id: int("id").autoincrement().primaryKey(),
  wheelId: int("wheelId").notNull(),
  spinId: int("spinId").notNull(),
  restaurantId: int("restaurantId").notNull(),
  actorUserId: int("actorUserId").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  // The bell polls notifications per wheel, newest first.
  wheelCreatedIdx: index("notifications_wheel_created_idx").on(t.wheelId, t.createdAt),
}));

export type Notification = typeof notifications.$inferSelect;
export type InsertNotification = typeof notifications.$inferInsert;

// ─── Serverless realtime (polling-backed) ────────────────────────────────────
// Presence: a heartbeat row per (wheel, user); "online" = recent lastSeen.
export const wheelPresence = mysqlTable("wheel_presence", {
  wheelId: int("wheelId").notNull(),
  userId: int("userId").notNull(),
  name: text("name"),
  lastSeen: timestamp("lastSeen").defaultNow().notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.wheelId, t.userId] }) }));

// Round marks: per-wheel veto/vote (refId = restaurantId) selections. A mark
// counts only on the Taipei day it was made (createdAt, shared/realtimeState.ts);
// older rows are ignored rather than deleted. `dietary` rows are no longer read —
// dietary is a personal setting now (user_dietary) — and stay for history.
export const roundMarks = mysqlTable("round_marks", {
  wheelId: int("wheelId").notNull(),
  kind: mysqlEnum("kind", ["veto", "vote", "dietary"]).notNull(),
  refId: int("refId").notNull(),
  userId: int("userId").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.wheelId, t.kind, t.refId, t.userId] }) }));

// ─── Personal dietary ("I don't eat X") ───────────────────────────────────────
// One row per (user, tag), independent of any wheel. Applied to a spin only for
// people who opened that wheel today, plus the spinner (shared/session.ts).
// No foreign keys, as everywhere in this schema: deleteUserAccount removes a
// user's rows explicitly.
export const userDietary = mysqlTable("user_dietary", {
  userId: int("userId").notNull(),
  tagId: int("tagId").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.userId, t.tagId] }) }));
