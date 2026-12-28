import { useAuth } from "@/_core/hooks/useAuth";
import { getLoginUrl } from "@/const";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { cachedUserId, clearBootCache, readBootCache, saveBootCache } from "@/lib/bootCache";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useParams } from "wouter";
import SpinWheel, { WheelSegment } from "@/components/SpinWheel";
import WinnerSurface from "@/components/WinnerSurface";
import StillWheel, { WaitingHub } from "@/components/StillWheel";
import TodayAnswer, { type TodayEntry } from "@/components/TodayAnswer";
import RecentLunchPrompt from "@/components/RecentLunchPrompt";
import { labelTier, SPIN_REVEAL_DELAY_MS } from "@shared/wheelGeometry";
import { useReducedMotion } from "@/hooks/useReducedMotion";
import { useRoundMarks } from "@/hooks/useRoundMarks";
import RestaurantTab from "@/components/RestaurantTab";
import FilterBar, { FilterTrigger } from "@/components/FilterBar";
import { SpinWheelIcon } from "@/components/SpinWheelIcon";
import BrandLoader from "@/components/BrandLoader";
import HistoryTab from "@/components/HistoryTab";
import OnboardingFlow from "@/components/OnboardingFlow";
import WheelSelector from "@/components/WheelSelector";
import WheelMembers from "@/components/WheelMembers";
import { TabRail, type TabRailItem } from "@/components/TabRail";
import RoundPanel from "@/components/RoundPanel";
import { toast } from "sonner";
import { X, AlertTriangle, MapPin, Clock, Clock3, RefreshCw, Plus, Utensils, History, ChevronDown, LogOut, Star, Sun, Moon, Footprints, Settings, Bell, Trash2, Languages, Send } from "lucide-react";
import { filterRestaurantsByDistance, filterRestaurantsByTags } from "@shared/filter";
import { applyDietary, applyRoundOps, EMPTY_SESSION, excludedDietaryTagIds, vetoedIds, type SessionState } from "@shared/session";
import { isFirstRun } from "@shared/onboarding";
import { nextWheelToOpen } from "@shared/bootstrap";
import { replacesMine, todaysAnswer, withOwnSpin } from "@shared/todaysAnswer";
import { diagnoseSpinBlock } from "@shared/spinBlock";
import { copyIntentUrl, readCopyIntent } from "@shared/copyIntent";
import { segmentColor } from "@/lib/palette";
import { primaryTag } from "@shared/primaryTag";
import { ErrorChip } from "@/components/StatusChip";
import ConfirmDangerDialog from "@/components/ConfirmDangerDialog";
import TeamWheelHandover, { type Handover } from "@/components/TeamWheelHandover";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { shareText } from "@/lib/shareText";
import { useTheme } from "@/contexts/ThemeContext";
import { useLang } from "@/i18n";
import { userError } from "@/lib/userError";
import { timeLeftLabel, walkLabel } from "@/lib/timeLabels";
import { originLabelText } from "@/lib/tagLabel";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

type Tab = "wheel" | "restaurants" | "history";

/** How many spins this browser has completed — drives the one-time exclusion tip. */
const SPINS_SEEN_KEY = "lw:spinsSeen";
/** Show the exclusion explainer on this many spins, then retire it. */
const EXPLAINER_SPINS = 2;
/** A teammate's spin seen within this long of happening was watched live: hold
 *  the answer back and offer the replay. Older than that, the viewer was away
 *  and came back to find out what lunch is — so just show it. One realtime poll
 *  (3s) past the reveal, plus slack for a slow one. */
const LIVE_SPIN_MS = SPIN_REVEAL_DELAY_MS + 5_000;

/** Where "Directions" goes: the restaurant's saved map link, else a name search. */
const mapUrlFor = (name: string, saved: string | null | undefined) =>
  saved?.trim() || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name)}`;

/* `ComponentType`, not `typeof Utensils`: the Wheel tab's icon is drawn in this
   repo rather than borrowed from lucide, and TabRail only ever asks an icon for
   a `size`. */
/** The one-hop entry payload (server: wheels.bootstrap). */
type BootstrapPayload = RouterOutputs["wheels"]["bootstrap"];

/**
 * Fan a bootstrap payload out into the individual query caches every consumer
 * already reads (WheelSelector, RestaurantTab, HistoryTab), so they render warm
 * instead of re-fetching. Shared by the fresh response and the persisted cache so
 * the two paths can never seed different things.
 */
function seedFromBootstrap(utils: ReturnType<typeof trpc.useUtils>, data: BootstrapPayload) {
  // The user goes in FIRST, and it is the one that makes the persisted-cache
  // path actually fast. Everything below only warms data queries, but the
  // render gate waits on `useAuth().loading` — i.e. on auth.me — so seeding
  // every wheel query and not this one left a returning user staring at
  // "Warming up your wheel" for a full round trip anyway, cache or no cache.
  utils.auth.me.setData(undefined, data.user);
  utils.wheels.list.setData(undefined, data.wheels);
  if (data.wheel && data.wheelId != null) {
    utils.wheels.get.setData({ id: data.wheelId }, data.wheel);
    utils.restaurants.list.setData({ wheelId: data.wheelId }, data.restaurants);
    utils.tags.list.setData({ wheelId: data.wheelId }, data.tags);
    utils.restaurants.ratings.setData({ wheelId: data.wheelId }, data.ratings);
    // Shared wheels read today from wheels.realtime, but fall back to this until
    // that first poll answers — so nobody sees a wheel asking to be spun, and
    // then the answer. Absent from a payload cached before this field existed.
    if (data.today) utils.spins.today.setData({ wheelId: data.wheelId }, data.today);
  }
}

export default function WheelApp() {
  const { user, loading, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const { t, toggleLang } = useLang();
  const tabConfig: TabRailItem<Tab>[] = [
    { id: "wheel", label: t("app.tabs.wheel"), icon: SpinWheelIcon },
    { id: "restaurants", label: t("app.tabs.places"), icon: Utensils },
    { id: "history", label: t("app.tabs.history"), icon: History },
  ];
  const formatTimeAgo = (d: Date): string => {
    const seconds = Math.floor((Date.now() - d.getTime()) / 1000);
    if (seconds < 60) return t("app.time.now");
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return t("app.time.minutes", { n: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return t("app.time.hours", { n: hours });
    return t("app.time.days", { n: Math.floor(hours / 24) });
  };
  const [, navigate] = useLocation();
  const params = useParams<{ wheelId?: string }>();
  const [activeTab, setActiveTab] = useState<Tab>("wheel");
  const [selectedWheelId, setSelectedWheelId] = useState<number | null>(
    params.wheelId ? parseInt(params.wheelId) : null
  );
  const [selectedTagIds, setSelectedTagIds] = useState<number[]>([]);
  const [maxWalkMinutes, setMaxWalkMinutes] = useState<number | null>(null);
  const [showFilters, setShowFilters] = useState(false);
  const [showExcluded, setShowExcluded] = useState(false);
  const [isSpinning, setIsSpinning] = useState(false);
  const [spinResult, setSpinResult] = useState<WheelSegment | null>(null);
  const [showResult, setShowResult] = useState(false);
  // "New wheel" when one already exists: the first-run flow again, in place of
  // the tabs, until a wheel is made or the person goes back (see onNewWheel).
  const [creatingWheel, setCreatingWheel] = useState(false);
  const prefersReducedMotion = useReducedMotion();
  const [spinId, setSpinId] = useState<number | null>(null);
  const [targetId, setTargetId] = useState<number | null>(null);
  // Replaying a teammate's spin on this wheel: the server already chose, so this
  // only animates to their result. Null for every spin of your own.
  const [replay, setReplay] = useState<{ restaurantId: number; name: string; by: string } | null>(null);
  /** The wheel this viewer asked to see again although today is decided ("pick
   *  another"). Keyed by wheel, so switching wheels drops it. */
  const [choosingOn, setChoosingOn] = useState<number | null>(null);
  /** My spin that has landed but is not in the server's list yet, and the
   *  announced decision of mine it replaced (shared/todaysAnswer.ts). */
  const [ownSpin, setOwnSpin] = useState<{ wheelId: number; entry: TodayEntry; replaced: number | null } | null>(null);
  const replacingRef = useRef<number | null>(null);
  /** A teammate's spin being offered as a replay: kept off the page until the
   *  viewer has had the chance to watch it. */
  const [heldSpinId, setHeldSpinId] = useState<number | null>(null);
  const releaseHeld = useCallback((id: number) => setHeldSpinId((cur) => (cur === id ? null : cur)), []);
  const [sharing, setSharing] = useState(false);
  /** Spins whose message has left from here. On a shared wheel an announced spin
   *  says so by itself (`accepted`); this covers the moment before the server
   *  answers, a teammate's pick passed on, and personal wheels. */
  const [sentSpinIds, setSentSpinIds] = useState<ReadonlySet<number>>(new Set());
  const [notifOpen, setNotifOpen] = useState(false);
  const [presentUserIds, setPresentUserIds] = useState<number[]>([]);
  const [sharedText, setSharedText] = useState<string | null>(null);
  const [spinError, setSpinError] = useState<string | null>(null);
  const [confirmDeleteAccount, setConfirmDeleteAccount] = useState(false);
  const [handover, setHandover] = useState<Handover>({});
  // Spins completed in this browser, read once. The exclusion explainer is for
  // people who have never seen it; after a couple of spins it's noise.
  const [spinsSeen, setSpinsSeen] = useState(() => {
    try {
      return Number(localStorage.getItem(SPINS_SEEN_KEY) || 0);
    } catch {
      return 0;
    }
  });
  const isEarlySpin = spinsSeen <= EXPLAINER_SPINS;

  // PWA share-target
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    const shared = (p.get("text") || p.get("title") || p.get("url") || "").trim();
    if (shared) {
      setSharedText(shared);
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, []);

  /**
   * "Copy this wheel" arriving from a shared link (/w/:id -> /app?copyFrom=N).
   *
   * Read ONCE, like initialWheelId: the intent belongs to this arrival, and the
   * URL is rewritten as soon as the copy lands so a reload cannot copy twice.
   * `copyPending` starts true whenever an intent is present, because everything
   * that decides which wheel to open has to agree to wait for it — see the
   * auto-open effect and `decidingWheel` below. Two effects writing
   * selectedWheelId from different sources is how the delete loop happened; this
   * one is a single fact both of them read.
   */
  const [copyFromId] = useState(() => readCopyIntent(window.location.search));
  const [copyPending, setCopyPending] = useState(copyFromId != null);
  const copyStarted = useRef(false);

  useEffect(() => {
    if (loading || user) return;
    // An anonymous visitor normally belongs on the landing page. But one who
    // arrived holding a copy intent came from someone's shared wheel and asked
    // for a specific thing, so send them through sign-in and back to it — the
    // landing page would silently drop what they clicked.
    if (copyFromId != null) {
      window.location.href = getLoginUrl(copyIntentUrl(copyFromId));
      return;
    }
    navigate("/");
  }, [user, loading, navigate, copyFromId]);

  // Keep the selected wheel in sync with the URL so browser back/forward (and
  // direct links) actually switch wheels — state alone only captures the first
  // render's params.
  useEffect(() => {
    const parsed = params.wheelId ? parseInt(params.wheelId) : NaN;
    const fromUrl = Number.isFinite(parsed) ? parsed : null;
    setSelectedWheelId((current) => (current === fromUrl ? current : fromUrl));
  }, [params.wheelId]);

  // ── One-hop entry load ────────────────────────────────────────────────────
  // Entering the app used to cost three serial round trips (auth.me →
  // wheels.list → the selected wheel's data), because deciding *which* wheel to
  // open required wheels.list first. wheels.bootstrap resolves that server-side
  // (it knows defaultWheelId) and returns the wheel list, the wheel, its
  // restaurants, tags and ratings together. We then seed each per-query cache so
  // every existing consumer reads warm data, and gate those queries until the
  // seeding has happened so they don't duplicate the same fetch.
  // Frozen to the wheel in the URL on first render: bootstrap serves *entry* only.
  // If its input tracked the URL, switching wheels would change the query key —
  // re-triggering the entry loader and racing the per-wheel queries that already
  // handle switching perfectly well.
  const [initialWheelId] = useState(() => {
    const parsed = params.wheelId ? parseInt(params.wheelId) : NaN;
    return Number.isFinite(parsed) ? parsed : null;
  });

  // Issued immediately — NOT gated on auth resolving. bootstrap is a public
  // procedure that returns `user` itself, so this fires in the same tick as
  // useAuth's auth.me and httpBatchLink coalesces both into ONE request. Waiting
  // for auth first is what made a reload two serial serverless round trips.
  // Declared here (not further down) because the cache seeding below runs inside
  // a useState initializer, i.e. during the first render.
  const utils = trpc.useUtils();

  const bootstrapQuery = trpc.wheels.bootstrap.useQuery(
    { wheelId: initialWheelId },
    { staleTime: 30_000 },
  );

  // Seed the query caches from the persisted payload *during the first render*,
  // before paint — a reload then shows the real app immediately instead of a
  // spinner, while the request above revalidates in the background. useState's
  // initializer is the synchronous hook that runs early enough to do this.
  const [seeded, setSeeded] = useState(() => {
    // Two sources, checked in freshness order. The query cache wins: Home issues
    // this exact query on "/" (same key), so arriving via the landing-page
    // redirect brings the real payload with us — seeding from it here, during
    // the first render, is what stops the app flashing an empty state for a
    // frame before the effect below runs. Otherwise fall back to the payload
    // persisted from last session.
    const fresh = utils.wheels.bootstrap.getData({ wheelId: initialWheelId });
    const payload = fresh?.user ? fresh : readBootCache<BootstrapPayload>();
    if (!payload?.user) return false;
    seedFromBootstrap(utils, payload);
    // Seed the bootstrap query ITSELF, not just the queries it fans out into.
    // `decidingWheel` gates the "Finding your wheel" screen on
    // bootstrapQuery.isLoading, so warming auth.me and every data query while
    // leaving this one pending meant a returning user still watched the spinner
    // for the whole cold round trip — the cache bought the header and nothing
    // else. Same shape as the auth.me miss recorded in seedFromBootstrap, one
    // level up.
    //
    // Only on the persisted path: on the fresh path this query IS the data, and
    // seedFromBootstrap also runs from an effect keyed on bootstrapQuery.data,
    // where writing to it would be a loop waiting to happen.
    //
    // updatedAt: 0 marks it stale on arrival. Without it setData stamps the
    // payload as fetched NOW, the 30s staleTime suppresses the refetch, and the
    // entry goes from too slow to silently showing last session's wheel.
    if (!fresh?.user) {
      utils.wheels.bootstrap.setData({ wheelId: initialWheelId }, payload, { updatedAt: 0 });
    }
    return true;
  });

  useEffect(() => {
    const data = bootstrapQuery.data;
    if (!data) return;
    // An anonymous visitor gets user: null — seed nothing, drop any stale cache
    // (the effect above sends them to the landing page).
    if (!data.user) {
      clearBootCache();
      setSeeded(true);
      return;
    }
    // The persisted payload we seeded from may have belonged to a DIFFERENT
    // account (sign in as someone else on the same browser without signing out
    // first). Seeding auth.me from it means the app briefly renders as that
    // other user — wrong identity, and ownership checks like the settings gear
    // fail. The fresh payload is authoritative, so drop the stale copy the
    // moment the ids disagree; seedFromBootstrap below then overwrites every
    // seeded query with this user's real data.
    if (cachedUserId() !== data.user.id) clearBootCache();
    seedFromBootstrap(utils, data);
    saveBootCache(data);
    setSeeded(true);
    // utils is a stable tRPC helper; seeding must run once per bootstrap payload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bootstrapQuery.data]);

  // A bootstrap failure must not strand the app: fall through to the individual
  // queries (the pre-bootstrap behaviour) instead of waiting forever.
  useEffect(() => {
    if (bootstrapQuery.isError) setSeeded(true);
  }, [bootstrapQuery.isError]);

  // The History tab's data isn't part of bootstrap (it's only needed once you go
  // there), which made the first visit to that tab pay a full cold round trip.
  // Warm it in the background as soon as we know the wheel, so switching tabs is
  // instant. Fire-and-forget: failures just mean the tab loads normally.
  useEffect(() => {
    if (!seeded || !user || !selectedWheelId) return;
    void utils.spins.history.prefetch({ wheelId: selectedWheelId });
    void utils.stats.getRestaurantStats.prefetch({ wheelId: selectedWheelId });
    void utils.stats.tasteProfile.prefetch({ wheelId: selectedWheelId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seeded, user, selectedWheelId]);

  const { data: tags } = trpc.tags.list.useQuery(
    { wheelId: selectedWheelId! },
    { enabled: !!selectedWheelId && seeded && !!user }
  );
  const {
    data: restaurants,
    isLoading: restaurantsLoading,
    error: restaurantsError,
    refetch: refetchRestaurants,
  } = trpc.restaurants.list.useQuery(
    { wheelId: selectedWheelId! },
    {
      enabled: !!selectedWheelId && seeded && !!user,
      // Same guard as `wheels.get` below, and for the same reason: losing access
      // to a wheel is a final answer, not a blip. Without it, leaving a wheel and
      // then opening it again retried three times and landed on "Couldn't load
      // restaurants" with a Retry button that could only ever fail.
      retry: (count, err) =>
        err.data?.code !== "NOT_FOUND" && err.data?.code !== "FORBIDDEN" && count < 2,
    }
  );
  const { data: wheelData, error: wheelError } = trpc.wheels.get.useQuery(
    { id: selectedWheelId! },
    {
      enabled: !!selectedWheelId && seeded && !!user,
      retry: (count, err) =>
        err.data?.code !== "NOT_FOUND" && err.data?.code !== "FORBIDDEN" && count < 2,
      // Loaded once for the wheel's config + owner. The live member roster (which
      // changes when someone joins) now rides on the consolidated wheels.realtime
      // poll below, so this query no longer polls every 3s.
    }
  );

  /** Wheels this session has proven are gone — deleted, or access revoked. Both
   *  the eject effect below and the auto-open effect further down read it, so
   *  they can't hold opposite opinions about the same wheel (see
   *  `nextWheelToOpen`). A ref, not state: it only ever gates an effect that a
   *  setState in the same tick already re-runs. */
  const unavailableWheelIds = useRef<Set<number>>(new Set());

  /**
   * A wheel that definitively can't be loaded — deleted, a stale link, or one
   * you just left — would strand the app on erroring queries, so fall back to
   * the picker. Transient/network errors are retried above and don't eject.
   *
   * BOTH queries count. This used to watch `wheels.get` alone, and the two do
   * not fail together: leaving a wheel revokes access to its restaurants as
   * well, and whichever of the two lost the race rendered its own error surface
   * — the restaurant list's "Retry" screen, which is what a member saw after
   * leaving and reopening a wheel. One fact, read from either query, rather than
   * one effect per query holding separate opinions about the same wheel.
   */
  const accessDeniedCode =
    [wheelError?.data?.code, restaurantsError?.data?.code].find(
      (code) => code === "NOT_FOUND" || code === "FORBIDDEN",
    ) ?? null;

  useEffect(() => {
    if (!accessDeniedCode) return;
    // Record it BEFORE dropping the selection: the entry payload still names
    // this wheel, and without this the auto-open effect hands it straight back.
    if (selectedWheelId != null) unavailableWheelIds.current.add(selectedWheelId);
    toast.error(t("app.wheelUnavailable"));
    setSelectedWheelId(null);
    navigate("/app", { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accessDeniedCode]);

  // Erasing the account invalidates this browser's session too — the server
  // clears the cookie in the same response — so wipe every local trace before
  // leaving. A hard navigation, not navigate(): the in-memory React Query caches
  // still hold the deleted user's wheels, and the persisted boot cache would
  // otherwise seed them straight back on the landing page.
  // Team wheels the account owns: each needs a new owner or a "delete it too"
  // before the account can go (plan A10).
  const teamWheelsQuery = trpc.account.ownedTeamWheels.useQuery(undefined, { enabled: confirmDeleteAccount });
  const teamWheels = teamWheelsQuery.data ?? [];
  const handoverPending = !teamWheelsQuery.data || teamWheels.some((w) => handover[w.id] === undefined);
  const transferOwnership = trpc.wheels.transferOwnership.useMutation();
  const deleteAccountWithHandover = async () => {
    try {
      for (const w of teamWheels) {
        const choice = handover[w.id];
        if (typeof choice === "number") await transferOwnership.mutateAsync({ wheelId: w.id, toUserId: choice });
      }
    } catch (e) {
      toast.error(t("app.account.handoverError", { message: userError(e as Parameters<typeof userError>[0], t) }));
      teamWheelsQuery.refetch();
      return;
    }
    deleteAccount.mutate();
  };
  const deleteAccount = trpc.auth.deleteAccount.useMutation({
    onSuccess: () => {
      clearBootCache();
      utils.auth.me.setData(undefined, null);
      setConfirmDeleteAccount(false);
      window.location.href = "/";
    },
    onError: (e) => toast.error(t("app.account.deleteError", { message: userError(e, t) })),
  });

  const createSpin = trpc.spins.create.useMutation();
  /**
   * Bring a resting place back onto the wheel, from the Wheel tab.
   *
   * The control existed only in History, so the one screen that TELLS you a
   * place is being skipped — the "Skipping (picked recently)" list right under
   * the wheel — was the one screen that could not act on it. Same mutation and
   * the same refetches as HistoryTab's button; a second opinion about what
   * re-enabling means is how the two drift.
   */
  const reenableRestaurant = trpc.spins.reenable.useMutation({
    onSuccess: () => {
      refetchRestaurants();
      utils.spins.history.invalidate();
      toast.success(t("app.reenabled"));
    },
    onError: (e) => toast.error(userError(e, t)),
  });
  const acceptSpin = trpc.spins.accept.useMutation({
    onSuccess: () => {
      // Accepting pins this lunch (a later respin no longer replaces it), which
      // changes the today card's offer to decide again.
      refetchRestaurants();
      utils.spins.history.invalidate();
      utils.spins.today.invalidate();
      utils.wheels.realtime.invalidate();
    },
  });
  const isShared = !!wheelData?.isShared;

  // ── Notifications (team accepts, aggregated across all shared wheels) ──────
  // Polled for the header bell's red dot + panel. Opening the panel marks read.
  const notificationsQuery = trpc.notifications.list.useQuery(undefined, {
    // Deliberately NOT part of the entry batch. httpBatchLink coalesces whatever
    // is issued in the same tick, so firing this alongside bootstrap made the
    // entry response wait on the bell's queries too — and nothing on the first
    // screen depends on it. Gating on `seeded` lets the wheel paint first and the
    // bell fill in a moment later.
    enabled: seeded && !!user,
    refetchInterval: 15_000,
    refetchOnWindowFocus: true,
  });
  const notifications = useMemo(() => notificationsQuery.data ?? [], [notificationsQuery.data]);
  const unreadCount = notifications.filter((n) => n.unread).length;
  const markNotificationsRead = trpc.notifications.markRead.useMutation({
    onSuccess: () => notificationsQuery.refetch(),
  });

  // Open a notification's restaurant in Google Maps — mirrors the result modal's
  // DIRECTIONS: saved mapUrl if present, else a name search.
  const openNotificationMap = (n: { mapUrl: string | null; restaurantName: string }) => {
    window.open(mapUrlFor(n.restaurantName, n.mapUrl), "_blank", "noopener,noreferrer");
  };

  // On app entry, surface the single newest unread notification as a toast —
  // once per mount, and never re-toast the same one across reloads (localStorage
  // high-water mark). While the app stays open, new accepts only light the red
  // dot; they don't interrupt with a toast.
  const toastedNotifRef = useRef(false);
  useEffect(() => {
    if (toastedNotifRef.current || notifications.length === 0) return;
    toastedNotifRef.current = true;
    const latest = notifications[0]!; // newest first
    if (!latest.unread) return;
    const KEY = "lw:lastToastedNotifId";
    if (latest.id <= Number(localStorage.getItem(KEY) || 0)) return;
    localStorage.setItem(KEY, String(latest.id));
    // The page behind the toast is already this answer.
    if (
      activeTabRef.current === "wheel" &&
      latest.wheelId === selectedWheelId &&
      todayEntries.some((e) => e.restaurantId === latest.restaurantId)
    )
      return;
    toast(t("app.notification.toast", { actor: latest.actorName || t("app.someone"), restaurant: latest.restaurantName }), {
      description: t("app.notification.desc", { wheel: latest.wheelName }),
      action: { label: t("app.directions"), onClick: () => openNotificationMap(latest) },
    });
     
  }, [notifications, t]);

  // Wheel count drives the first-run experience. Same query key as WheelSelector's
  // list and seeded by bootstrap, so this is a cache read — no extra request.
  const { data: wheels, isLoading: wheelsLoading } = trpc.wheels.list.useQuery(undefined, {
    // `!!user` matters here: bootstrap now resolves for anonymous visitors too, so
    // without it this protected query would fire, throw UNAUTHORIZED, and trip the
    // global redirect-to-login instead of letting them land on "/".
    enabled: seeded && !!user,
  });
  const firstRun = seeded && !wheelsLoading && isFirstRun(wheels?.length ?? 0);

  /**
   * True while the app still does not know WHICH wheel to open.
   *
   * `wheelsLoading` is not that question. `wheels.list` shares its key with the
   * bootstrap payload and is seeded from cache, so it reports "loaded" almost
   * immediately — while `wheels.bootstrap`, which is what actually names the
   * wheel to open, is still in flight. In that gap the app had a selection of
   * null, no loading flag, and wheels in the list, so it rendered "No wheel
   * selected" — an empty state, shown to someone whose wheel was seconds from
   * arriving, for as long as the round trip took.
   *
   * The third clause covers the frame AFTER bootstrap resolves and BEFORE the
   * auto-open effect runs: bootstrap has named a wheel, so we are about to open
   * one, and flashing the empty state in between is the same lie one tick later.
   */
  const decidingWheel =
    !selectedWheelId &&
    !params.wheelId &&
    (copyPending ||
      wheelsLoading ||
      bootstrapQuery.isLoading ||
      nextWheelToOpen(bootstrapQuery.data?.wheelId, unavailableWheelIds.current) != null);

  const copyWheel = trpc.wheels.copy.useMutation({
    onSuccess: ({ id, name }) => {
      utils.wheels.list.invalidate();
      utils.wheels.bootstrap.invalidate();
      setSelectedWheelId(id);
      // `replace`, and without the query string: the intent is spent, so a
      // reload or a back-button must not copy the same wheel a second time.
      navigate(`/app/${id}`, { replace: true });
      setCopyPending(false);
      toast.success(t("app.copy.success", { name }));
    },
    onError: () => {
      // Release the gate before anything else: leaving copyPending true would
      // hold the "Finding your wheel" loader forever on a wheel that has since
      // gone private or been deleted.
      setCopyPending(false);
      toast.error(t("app.copy.error"));
    },
  });

  /**
   * Fire the copy exactly once per arrival.
   *
   * Guarded by a ref, not by the mutation's own pending state: effects run twice
   * under StrictMode in development, and the second run would hand the user two
   * copies of someone else's wheel.
   */
  useEffect(() => {
    if (copyFromId == null || !user || copyStarted.current) return;
    copyStarted.current = true;
    copyWheel.mutate({ id: copyFromId });
    // copyWheel is recreated every render; the ref above is the real guard.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [copyFromId, user]);

  // On arriving without a wheel in the URL, open the wheel bootstrap already
  // resolved for us (the user's starred default, else their first). The server
  // decided this in the same response that carried the wheel's data, so there's
  // no extra round trip to find out which wheel to show. First-run users (zero
  // wheels) still get the guided create card.
  // The payload is a snapshot, so it can still name a wheel that has since been
  // deleted — nextWheelToOpen drops those instead of re-opening a dead wheel the
  // eject effect above would immediately close again (React #185).
  useEffect(() => {
    // A pending copy owns the choice of wheel. Without this the default wheel
    // opens first and is replaced a moment later by the copy — the user watches
    // someone else's lunch list flash past on the way to their own.
    if (params.wheelId || selectedWheelId || copyPending) return;
    const resolved = nextWheelToOpen(bootstrapQuery.data?.wheelId, unavailableWheelIds.current);
    if (resolved == null) return;
    setSelectedWheelId(resolved);
    navigate(`/app/${resolved}`, { replace: true });
  }, [params.wheelId, selectedWheelId, copyPending, bootstrapQuery.data?.wheelId, navigate]);

  // WheelSelector registers its create-dialog opener here so the first-run card
  // can launch it. Ref keeps the callback identity stable.
  // Relies on WheelSelector rendering (and registering) before the first-run card
  // becomes interactive — it's an always-mounted sibling above the tab content, so
  // the ref is populated by the time a button can be clicked. Keep that ordering if
  // WheelSelector ever becomes conditionally rendered.
  const createOpenerRef = useRef<(() => void) | null>(null);
  const registerCreateOpener = useCallback(
    (open: () => void) => {
      createOpenerRef.current = open;
    },
    [],
  );

  // Same imperative-opener pattern, for the Wheel tab's settings gear icon —
  // reuses WheelSelector's settings dialog/state instead of a second copy.
  /** Where WheelSelector puts the wheel's name in the header, below xl. */
  const [pickerSlot, setPickerSlot] = useState<HTMLDivElement | null>(null);
  const settingsOpenerRef = useRef<((wheelId: number) => void) | null>(null);
  const registerSettingsOpener = useCallback(
    (open: (wheelId: number) => void) => {
      settingsOpenerRef.current = open;
    },
    [],
  );

  // ── Shared-wheel realtime via polling (serverless-friendly) ───────────────
  // Presence: heartbeat + roster ~10s, paused when the tab is hidden.
  const presencePing = trpc.presence.ping.useMutation();
  useEffect(() => {
    if (!selectedWheelId || !isShared) {
      setPresentUserIds([]);
      return;
    }
    let active = true;
    const tick = async () => {
      if (document.hidden) return;
      try {
        const list = await presencePing.mutateAsync({ wheelId: selectedWheelId });
        if (active) setPresentUserIds(list.map((u) => u.userId));
      } catch {
        if (active) setPresentUserIds([]);
      }
    };
    tick();
    const iv = setInterval(tick, 10_000);
    // Coming back to the tab pings immediately instead of waiting out the rest
    // of the current 10s slot. The interval keeps running while hidden — its
    // ticks are skipped, not cancelled — so on return the next one lands
    // wherever the cycle happens to be: measured 2.2s in one run, up to 10s.
    // That matters because this ping is what other members see: presence ages
    // out after PRESENCE_TTL_MS (25s), so someone away for half a minute stays
    // marked offline for up to 10s AFTER they are back and looking at the
    // wheel, while `wheels.realtime` beside it resumes in 0.4s and the two
    // disagree about who is here. Costs no extra polling — it only moves a
    // tick that was already scheduled.
    const onVisibility = () => { if (!document.hidden) tick(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      clearInterval(iv);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedWheelId, isShared]);

  // Consolidated shared-wheel realtime: one ~3s poll returns the live member
  // roster, the current round (veto/vote/dietary), and the latest spin — one
  // membership check + one round-trip, replacing three separate 3s polls.
  const realtimeQuery = trpc.wheels.realtime.useQuery(
    { wheelId: selectedWheelId! },
    {
      enabled: !!selectedWheelId && isShared,
      // Paused while a spin is on screen. Everything this poll feeds — the live
      // roster, the round's vetoes and votes — is either hidden behind the
      // camera or already settled for this spin, so a response landing mid-flight
      // buys nothing and costs a render (plus the parse and the state churn)
      // during the one animation in the app that has a frame budget. It resumes
      // on the tick after the result is dismissed.
      refetchInterval: isSpinning || showResult ? false : 3000,
    }
  );
  // My standing "I don't eat" (user_dietary). On a shared wheel the realtime
  // session already carries it, with everyone else's who is here today; on a
  // personal wheel it is the only one, and spins.create applies it either way,
  // so the wheel has to drop the same places or it shows ones that can't win.
  const myDietaryQuery = trpc.me.dietary.useQuery(undefined, { enabled: !!user });
  const myDietary = useMemo(() => myDietaryQuery.data ?? [], [myDietaryQuery.data]);
  const setDietary = trpc.me.setDietary.useMutation({
    onSuccess: (res) => {
      utils.me.dietary.setData(undefined, res.tagIds);
      if (selectedWheelId) utils.wheels.realtime.invalidate({ wheelId: selectedWheelId });
    },
    onError: (e) => toast.error(userError(e, t)),
  });
  const toggleMyDietary = (tagId: number) =>
    setDietary.mutate({ tagIds: myDietary.includes(tagId) ? myDietary.filter((id) => id !== tagId) : [...myDietary, tagId] });
  const roundMarks = useRoundMarks(selectedWheelId, (e) => toast.error(userError(e, t)));
  const session: SessionState = useMemo(
    () =>
      isShared
        ? applyRoundOps(realtimeQuery.data?.session ?? EMPTY_SESSION, user?.id ?? 0, roundMarks.ops)
        : { ...EMPTY_SESSION, dietary: user && myDietary.length > 0 ? [{ userId: user.id, tagIds: myDietary }] : [] },
    [isShared, realtimeQuery.data?.session, roundMarks.ops, myDietary, user],
  );

  // Today's lunches. A shared wheel already polls wheels.realtime, which carries
  // them; a personal wheel has nobody else spinning, so it reads once and
  // refreshes after its own spins (the pending refresh below).
  const todayQuery = trpc.spins.today.useQuery(
    { wheelId: selectedWheelId! },
    { enabled: !!selectedWheelId && !isShared && seeded && !!user },
  );
  // `todayQuery.data` for a shared wheel is the entry payload's copy: the query
  // itself never runs there, it is only read until the first poll answers.
  const todayRows: TodayEntry[] | undefined = (isShared ? realtimeQuery.data?.today : undefined) ?? todayQuery.data;
  // The persisted entry payload predates a decision made since. Keep its copy of
  // today current, or reloading after lunch is settled paints a wheel asking to
  // be spun and swaps it for the answer a round trip later.
  useEffect(() => {
    if (!todayRows || !user || !selectedWheelId) return;
    const cached = readBootCache<BootstrapPayload>(user.id);
    if (cached?.wheelId === selectedWheelId) saveBootCache({ ...cached, today: todayRows });
  }, [todayRows, user, selectedWheelId]);
  /** Still asking whether lunch is decided. Hold the loader rather than show a
   *  wheel that may be taken away a moment later. */
  const todayPending = !todayRows && (isShared ? realtimeQuery.isLoading : todayQuery.isLoading);
  const todayEntries = useMemo(
    () =>
      withOwnSpin(
        todayRows ?? [],
        ownSpin && ownSpin.wheelId === selectedWheelId ? ownSpin.entry : null,
        ownSpin?.replaced ?? null,
      ),
    [todayRows, ownSpin, selectedWheelId],
  );
  const answer = user ? todaysAnswer(todayEntries, user.id, new Date(), heldSpinId) : null;
  const choosing = choosingOn != null && choosingOn === selectedWheelId;
  /** The Wheel tab is one of two things: a wheel, or today's answer. */
  const showAnswer =
    !!answer && !choosing && !isSpinning && !showResult && !createSpin.isPending;

  // Latest spin: surface a teammate's spin (skip our own) — but only once their
  // own wheel has landed. The toast names who, never what; the answer is theirs
  // to see first (plan 7d), and [See result] replays it here.
  const lastSpinIdRef = useRef<number | null>(null);
  const revealTimers = useRef<number[]>([]);
  useEffect(() => {
    lastSpinIdRef.current = null;
    return () => {
      revealTimers.current.forEach((id) => window.clearTimeout(id));
      revealTimers.current = [];
      setHeldSpinId(null);
    };
  }, [selectedWheelId]);
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  /** Always the current render's replay starter, for toast actions that fire later. */
  const startReplayRef = useRef<(r: { restaurantId: number; name: string; by: string }) => void>(() => {});
  useEffect(() => {
    if (!realtimeQuery.data) return;
    const latest = realtimeQuery.data.latestSpin;
    // Baseline on the first load, even when nobody has spun yet today (latest is
    // null) — otherwise the day's first spin would become the baseline and never
    // be announced. 0 is never a spin id.
    if (lastSpinIdRef.current === null) {
      lastSpinIdRef.current = latest?.id ?? 0;
      return;
    }
    if (!latest) return;
    if (latest.id !== lastSpinIdRef.current) {
      lastSpinIdRef.current = latest.id;
      if (user && latest.spunBy !== user.id) {
        const by = latest.spunByName ?? t("app.teammate");
        const target = { restaurantId: latest.restaurantId, name: latest.restaurantName, by };
        // ageMs is the server's own measure of how old the spin is, so a phone
        // whose clock is off by seconds still waits the right amount.
        const wait = Math.max(0, SPIN_REVEAL_DELAY_MS - latest.ageMs);
        const live = latest.ageMs < LIVE_SPIN_MS;
        const { id } = latest;
        if (live) setHeldSpinId(id);
        const timer = window.setTimeout(() => {
          // Back from another app with the answer already on the page: a toast
          // offering to show it would only cover it up.
          if (live || activeTabRef.current !== "wheel") {
            toast(t("app.realtime.spun", { name: by }), {
              icon: "🎡",
              // Long enough to reach for: the button is the point of this toast.
              duration: 12_000,
              action: {
                label: t("app.realtime.see"),
                onClick: () => {
                  startReplayRef.current(target);
                  releaseHeld(id);
                },
              },
              // Not watched: the page turns into the answer when the offer ends.
              onAutoClose: () => releaseHeld(id),
              onDismiss: () => releaseHeld(id),
            });
          }
          // Deferred with the toast: the refetch drops the winner off this
          // wheel, and a pane vanishing is the answer too.
          refetchRestaurants();
        }, wait);
        revealTimers.current.push(timer);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [realtimeQuery.data?.latestSpin, user]);

  // The viewer's own stars, for the "how was it?" prompt (which never asks about
  // a place you have already rated).
  const { data: ratingSummaries } = trpc.restaurants.ratings.useQuery(
    { wheelId: selectedWheelId! },
    { enabled: !!selectedWheelId && seeded && !!user },
  );
  const rateRestaurant = trpc.restaurants.rate.useMutation({
    onSuccess: () => {
      if (selectedWheelId) {
        utils.restaurants.ratings.invalidate({ wheelId: selectedWheelId });
        utils.stats.tasteProfile.invalidate({ wheelId: selectedWheelId });
      }
    },
    onError: (e) => toast.error(userError(e, t)),
  });
  const teamRatings = useMemo(
    () => new Map((ratingSummaries ?? []).map((s) => [s.restaurantId, s.average])),
    [ratingSummaries],
  );
  const ratedRestaurantIds = useMemo(
    () => new Set((ratingSummaries ?? []).filter((s) => s.myStars != null).map((s) => s.restaurantId)),
    [ratingSummaries],
  );
  // The history the "how was it?" prompt reads (already prefetched on entry).
  const { data: spinHistory } = trpc.spins.history.useQuery(
    { wheelId: selectedWheelId! },
    { enabled: !!selectedWheelId && seeded && !!user },
  );
  const markSkipped = trpc.spins.markSkipped.useMutation({
    onSuccess: () => {
      // A skipped spin stops excluding its place and drops out of every count.
      refetchRestaurants();
      utils.spins.history.invalidate();
      utils.stats.getRestaurantStats.invalidate();
      utils.spins.today.invalidate();
      utils.wheels.realtime.invalidate();
      toast.success(t("app.skipped"));
    },
    onError: (e) => toast.error(userError(e, t)),
  });

  const addShared = trpc.restaurants.addBulk.useMutation({
    onSuccess: (res) => {
      setSharedText(null);
      refetchRestaurants();
      toast.success(t(res.added === 1 ? "app.shared.added.one" : "app.shared.added.other", { n: res.added }));
    },
    onError: (e) => toast.error(userError(e, t)),
  });

  // Closed-right-now restaurants, and ones that close before you'd get there with
  // time to eat, come off the wheel entirely (the server enforces the same rule
  // in spins.create — this just keeps the visual honest). Unknown hours stay on:
  // most wheels have hand-typed places with no provider hours.
  const roundCandidates = useMemo(
    () => filterRestaurantsByDistance(
      filterRestaurantsByTags(restaurants ?? [], selectedTagIds),
      maxWalkMinutes,
    ).filter((r) => r.openStatus !== "closed" && !r.tooLate),
    [restaurants, selectedTagIds, maxWalkMinutes]
  );

  // How many were hidden purely because they're shut — worth telling the user,
  // otherwise the wheel silently shrinks and looks broken.
  const closedCount = useMemo(
    () => filterRestaurantsByTags(restaurants ?? [], selectedTagIds)
      .filter((r) => r.openStatus === "closed").length,
    [restaurants, selectedTagIds]
  );
  const closingSoonCount = useMemo(
    () => filterRestaurantsByTags(restaurants ?? [], selectedTagIds)
      .filter((r) => r.openStatus !== "closed" && r.tooLate).length,
    [restaurants, selectedTagIds]
  );

  const filteredRestaurants = useMemo(() => {
    const vetoed = new Set(vetoedIds(session));
    const notVetoed = roundCandidates.filter((r) => !vetoed.has(r.id));
    return applyDietary(notVetoed, excludedDietaryTagIds(session));
  }, [roundCandidates, session]);

  /**
   * When the wheel comes up empty, WHY — and what one thing to undo.
   *
   * Six constraints can empty it and the user can see none of them from the
   * wheel. This tab used to print one fixed sentence naming three of them
   * ("excluded or vetoed", plus "filtered out or" when a tag was set), so a
   * walk-limit or a closed-for-the-night wheel was reported as excluded and
   * vetoed — both false — with nothing to act on. The server has always told
   * the truth about the closed case; this is the client catching up.
   */
  const spinBlock = useMemo(
    () =>
      diagnoseSpinBlock({
        restaurants: restaurants ?? [],
        selectedTagIds,
        maxWalkMinutes,
        vetoedIds: vetoedIds(session),
        dietaryTagIds: excludedDietaryTagIds(session),
      }),
    [restaurants, selectedTagIds, maxWalkMinutes, session],
  );

  const wheelSegments: WheelSegment[] = useMemo(() => {
    const segs = filteredRestaurants.map((r, i) => ({
      id: r.id,
      label: r.name,
      color: segmentColor(primaryTag(r)?.color, i),
    }));
    // A replayed winner is already excluded — picking it excluded it — so it is
    // not on this wheel any more. Put it back for the replay, or the disc would
    // have no pane to land on (failure mode 51). SpinWheel freezes this list for
    // as long as the replay is on screen.
    if (replay && !segs.some((s) => s.id === replay.restaurantId)) {
      const r = restaurants?.find((x) => x.id === replay.restaurantId);
      segs.push({
        id: replay.restaurantId,
        label: replay.name,
        color: segmentColor(r ? primaryTag(r)?.color : undefined, segs.length),
      });
    }
    return segs;
  }, [filteredRestaurants, replay, restaurants]);

  /** A restaurant refresh that is owed but must wait for the camera to pull out
   *  — see handleSpinEnd. Every exit from the result (accept, Respin, [x],
   *  Esc, backdrop) lands in the effect below, so none of them needs to
   *  remember to do this for itself. */
  const pendingRestaurantRefresh = useRef(false);
  const resultOnScreen = isSpinning || showResult;
  useEffect(() => {
    if (resultOnScreen || !pendingRestaurantRefresh.current) return;
    pendingRestaurantRefresh.current = false;
    refetchRestaurants();
    if (selectedWheelId) {
      const refreshed = isShared
        ? utils.wheels.realtime.invalidate({ wheelId: selectedWheelId })
        : utils.spins.today.invalidate({ wheelId: selectedWheelId });
      // The server's list is the truth from here on: my copy only bridged the
      // round trip, and kept any longer it would resurrect a spin since undone.
      void refreshed.then(() => setOwnSpin((cur) => (cur === ownSpin ? null : cur)));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resultOnScreen]);

  /** The spin stands as today's lunch the moment it is made (shared/lunch.ts), so
   *  the tab can turn into the answer as soon as the result is out of the way. */
  const settleOwnSpin = (id: number, segment: WheelSegment) => {
    if (!user || !selectedWheelId) return;
    const r = restaurants?.find((x) => x.id === segment.id);
    setOwnSpin({
      wheelId: selectedWheelId,
      replaced: replacingRef.current,
      entry: {
        spinId: id,
        restaurantId: segment.id,
        name: segment.label,
        spunBy: user.id,
        spunByName: user.name,
        spunAt: new Date(),
        accepted: false,
        walkSeconds: r?.walkSeconds ?? null,
        openStatus: r?.openStatus ?? "unknown",
        closesAt: r?.closesAt ?? null,
        mapUrl: r?.mapUrl ?? null,
      },
    });
  };

  const handleSpinEnd = (segment: WheelSegment) => {
    setIsSpinning(false);
    setSpinResult(segment);
    setShowResult(true);
    setChoosingOn(null);
    if (!replay && spinId != null) settleOwnSpin(spinId, segment);
    // The counter that retires the one-time exclusion explainer. A replay is not
    // your spin and shows no explainer.
    if (!replay) setSpinsSeen((n) => {
      const next = n + 1;
      try {
        localStorage.setItem(SPINS_SEEN_KEY, String(next));
      } catch {
        // private mode — the tip just shows a couple more times
      }
      return next;
    });
    setTargetId(null);
    // NOT refetched here. The spin has just excluded the winner, so the response
    // to this refetch drops it from the list — which re-lays the disc out from N
    // panes to N-1 while the result surface is still naming it, and takes the
    // winner's persimmon wash off the disc with it (`winnerIndex` can no longer
    // find a segment that is gone). Measured: the wash vanished outright, and
    // the disc — which sits at 0.72 opacity behind the sheet, not hidden — was
    // re-drawing underneath. This is the same rule the realtime poll above
    // already follows for the same reason; the wheel's own list was the one
    // thing still changing inside the frame budget. Deferred to the camera
    // pulling out.
    pendingRestaurantRefresh.current = true;
  };

  const handleSpin = async () => {
    setReplay(null);
    if (wheelSegments.length === 0) {
      setSpinError(t("app.spin.noRestaurants"));
      return;
    }
    if (!selectedWheelId || createSpin.isPending || isSpinning) return;
    setShowResult(false);
    setSpinResult(null);
    setSpinId(null);
    setSpinError(null);
    // Start the wheel spinning immediately for instant feedback; it free-spins
    // while the server picks the winner, then decelerates onto it. This hides
    // the server round-trip (serverless cold start) instead of dead-waiting.
    setTargetId(null);
    setIsSpinning(true);
    replacingRef.current = user ? replacesMine(todayEntries, user.id, new Date()) : null;
    try {
      // A vote shows on screen before the server has it, so a spin right behind
      // one waits its turn: what the panel says is what gets weighed.
      await roundMarks.heard();
      const { id, restaurantId } = await createSpin.mutateAsync({
        wheelId: selectedWheelId,
        candidateIds: wheelSegments.map((s) => s.id),
        replacesSpinId: replacingRef.current ?? undefined,
      });
      setSpinId(id);
      setTargetId(restaurantId);
    } catch (e) {
      setIsSpinning(false);
      setTargetId(null);
      // BAD_REQUEST is spins.create finding nothing it may pick right now (every
      // place closed, resting or vetoed) — "try again" would not help, so say so.
      const code = (e as { data?: { code?: string } | null } | null)?.data?.code;
      setSpinError(t(code === "BAD_REQUEST" ? "app.block.default" : "app.spin.failed"));
    }
  };

  /**
   * First run ends in a spin (plan C4): "Spin these 8" builds the wheel and
   * spins it, with no second tap on a Spin button. The wheel id is recorded when
   * OnboardingFlow reports the wheel created; the spin waits until that wheel's
   * own list has loaded and nothing else is on screen, then fires once.
   * One ref, cleared before firing, so a re-render or a later wheel switch can
   * never spin again (failure modes 14, 51).
   */
  const autoSpinFor = useRef<number | null>(null);
  /** A tab is a way out of the "New wheel" flow, like the picker is. */
  const switchTab = (tab: Tab) => {
    setCreatingWheel(false);
    setActiveTab(tab);
  };
  /** OnboardingFlow built a wheel — first run or a later "New wheel". */
  const handleFlowCreated = (wheelId: number) => {
    autoSpinFor.current = wheelId;
    utils.wheels.list.invalidate();
    utils.wheels.bootstrap.invalidate();
    setCreatingWheel(false);
    setSelectedWheelId(wheelId);
    setActiveTab("wheel");
    navigate(`/app/${wheelId}`, { replace: true });
  };
  useEffect(() => {
    const id = autoSpinFor.current;
    if (id == null || selectedWheelId !== id) return;
    if (restaurantsLoading || !restaurants || wheelSegments.length === 0) return;
    if (isSpinning || showResult || createSpin.isPending) return;
    autoSpinFor.current = null;
    void handleSpin();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedWheelId, restaurantsLoading, restaurants, wheelSegments.length, isSpinning, showResult]);

  /** Play a teammate's spin on this wheel, landing where theirs did. The server
   *  decided it already — this only animates; spins.create is never called. */
  const startReplay = (r: { restaurantId: number; name: string; by: string }) => {
    if (isSpinning || showResult || createSpin.isPending) return;
    setActiveTab("wheel");
    setShowResult(false);
    setSpinResult(null);
    setSpinId(null);
    setSpinError(null);
    setReplay(r);
    setTargetId(r.restaurantId);
    setIsSpinning(true);
  };
  startReplayRef.current = startReplay;

  /**
   * One place left: no wheel to spin, just the decision. Still recorded through
   * spins.create — the server re-validates and picks from a list of one, so the
   * lunch rule, exclusion and History treat it like any other spin — but the
   * result comes up without a one-pane wheel pretending to be random.
   */
  const handleGoThere = async () => {
    const only = wheelSegments[0];
    if (!selectedWheelId || !only || createSpin.isPending || isSpinning) return;
    setReplay(null);
    setSpinError(null);
    replacingRef.current = user ? replacesMine(todayEntries, user.id, new Date()) : null;
    try {
      const { id } = await createSpin.mutateAsync({
        wheelId: selectedWheelId,
        candidateIds: [only.id],
        replacesSpinId: replacingRef.current ?? undefined,
      });
      setSpinId(id);
      setSpinResult(only);
      setShowResult(true);
      setChoosingOn(null);
      settleOwnSpin(id, only);
      pendingRestaurantRefresh.current = true;
    } catch (e) {
      const code = (e as { data?: { code?: string } | null } | null)?.data?.code;
      setSpinError(t(code === "BAD_REQUEST" ? "app.block.default" : "app.spin.failed"));
    }
  };

  const handleReSpin = () => {
    // Stay on the wheel: the spin being replaced is today's answer until the new
    // one starts, and one frame of the answer page would unmount the disc.
    setChoosingOn(selectedWheelId);
    setShowResult(false);
    setSpinResult(null);
    setSpinId(null);
    requestAnimationFrame(() => handleSpin());
  };

  /**
   * Send today's answer to the group chat, where the people waiting for it are.
   *
   * On a shared wheel, sending my own decision also announces it in the app
   * (spins.accept): teammates get the bell, and the decision is pinned so that
   * playing with the wheel afterwards cannot undo what they were told. Only once
   * the message actually left — closing the share sheet announces nothing.
   *
   * Returns whether it went out.
   */
  const sendToGroup = async (entry: Pick<TodayEntry, "spinId" | "name" | "mapUrl" | "walkSeconds" | "openStatus" | "closesAt">, announceSpinId: number | null) => {
    if (sharing) return false;
    const facts = [
      wheelData?.distanceEnabled && entry.walkSeconds != null ? walkLabel(t, entry.walkSeconds / 60) : null,
      entry.openStatus !== "closed" && entry.closesAt ? t("wheel.today.openTill", { time: entry.closesAt }) : null,
    ].filter(Boolean);
    const text = [
      t("wheel.share.headline", { name: entry.name }),
      facts.join(" · "),
      mapUrlFor(entry.name, entry.mapUrl),
    ].filter(Boolean).join("\n");
    setSharing(true);
    const outcome = await shareText(text);
    setSharing(false);
    if (outcome === "cancelled") return false;
    if (outcome === "failed") {
      toast.error(t("wheel.share.failed"), {
        description: <span className="whitespace-pre-line break-all select-text">{text}</span>,
        duration: 15_000,
      });
      return false;
    }
    if (outcome === "copied") toast.success(t("wheel.share.copied"));
    setSentSpinIds((ids) => new Set(ids).add(entry.spinId));
    if (isShared && announceSpinId != null && selectedWheelId) {
      acceptSpin.mutate({ wheelId: selectedWheelId, spinId: announceSpinId });
    }
    return true;
  };

  // The result's one primary action. On a shared wheel it sends the answer to
  // the group; on a personal one there may be nobody to send it to, so it is
  // "Sounds good" and sending is offered on the answer page. Closing the result
  // any other way already leaves this spin as today's lunch (shared/lunch.ts:
  // the last spin of the day counts).
  const handleAccept = async () => {
    if (!isShared) {
      if (selectedWheelId && spinId != null) acceptSpin.mutate({ wheelId: selectedWheelId, spinId });
      setShowResult(false);
      return;
    }
    if (ownSpin && (await sendToGroup(ownSpin.entry, spinId))) setShowResult(false);
  };

  const openDirections = (name: string, saved: string | null | undefined) =>
    window.open(mapUrlFor(name, saved), "_blank", "noopener,noreferrer");

  const toggleTag = (tagId: number) => {
    setSelectedTagIds((prev) =>
      prev.includes(tagId) ? prev.filter((id) => id !== tagId) : [...prev, tagId]
    );
  };

  /** The result is put away, however that happened. The replay goes with it: it
   *  is what keeps a teammate's (already excluded) pick on this wheel. */
  const closeResult = () => {
    setShowResult(false);
    setReplay(null);
  };

  // Result overlay is a hand-rolled dialog (not a Radix primitive), so wire up
  // Escape-to-close ourselves to keep it keyboard-dismissable.
  useEffect(() => {
    if (!showResult) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeResult(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showResult]);

  // Only offer tags that at least one restaurant on the wheel actually carries —
  // the predefined catalog is large (15 cuisines + 16 food types), so showing
  // every one turns the filter into a wall of mostly-useless chips.
  const usedTagIds = useMemo(
    () => new Set((restaurants ?? []).flatMap((r) => r.tags.map((t) => t.id))),
    [restaurants],
  );
  // The camera is in from the first frame of the spin until the result clears.
  // Reduced motion never pushes in, so the chrome never recedes either.
  const cameraIn = (isSpinning || showResult) && !prefersReducedMotion;
  /** Everything except the wheel recedes while the camera is pushed in. The
   *  header has carried this since item 7; on the tablet layout the supporting
   *  column sits *beside* the wheel, where a 1.9x disc overlaps it, so it
   *  recedes on the same curve rather than staying sharp under the zoom. */
  const recedeStyle: React.CSSProperties = {
    transform: cameraIn ? "translateY(-12px)" : "none",
    filter: cameraIn ? "blur(1.6px)" : "none",
    opacity: cameraIn ? 0.5 : 1,
    transition:
      "transform var(--dur-windup) var(--ease-standard), filter var(--dur-windup) var(--ease-standard), opacity var(--dur-windup) var(--ease-standard)",
    pointerEvents: cameraIn ? "none" : undefined,
  };

  /** The stack under the wheel leaves altogether: the zoomed disc is there. */
  const goneStyle: React.CSSProperties = { ...recedeStyle, opacity: cameraIn ? 0 : 1 };
  /** The panels that follow the wheel on a phone and stand beside it from 768 up:
   *  gone where the zoomed disc covers them, merely receded where it does not. */
  const goneOnPhone = cameraIn && "max-md:opacity-0!";

  /** The Wheel tab has nothing to show yet: no places, or no word on whether
   *  lunch is decided. Never under a spin or its result. */
  const wheelPending = restaurantsLoading || (todayPending && !isSpinning && !showResult);
  /** Today's answer is what is on the screen, and it fills it. */
  const answerUp = activeTab === "wheel" && showAnswer && !!selectedWheelId && !creatingWheel;
  const excludedPlaces = restaurants?.filter((r) => r.isExcluded) ?? [];

  /** What a new spin would do to today's decision, said before the tap. */
  const myDecision = todayEntries.filter((e) => e.spunBy === user?.id).at(-1);

  /* One sentence per cause, and the single tap that lifts it. "Closed" has no
     undo — the honest answer is when they open again, not a button that would
     do nothing. */
  const spinBlockMessage = (() => {
    const { reason, counts } = spinBlock;
    switch (reason) {
      case "round":
        return t("app.block.round", { n: counts.round });
      case "diet":
        return t("app.block.diet", { n: counts.diet });
      case "filters":
        return maxWalkMinutes != null && selectedTagIds.length === 0
          ? t("app.block.distance", { n: maxWalkMinutes })
          : t("app.block.filters");
      case "closed":
        return t("app.block.closed", { n: counts.closed });
      case "closingSoon":
        return t("app.block.closingSoon", { n: counts.closingSoon });
      case "excluded":
        return t("app.block.excluded", { n: counts.excluded });
      default:
        return t("app.block.default");
    }
  })();

  const spinBlockAction: { label: string; run: () => void } | null = (() => {
    switch (spinBlock.reason) {
      case "round":
        return {
          label: t("app.block.clearRound"),
          run: roundMarks.clear,
        };
      case "filters":
        return {
          label: t("app.block.clearFilters"),
          run: () => {
            setSelectedTagIds([]);
            setMaxWalkMinutes(null);
          },
        };
      case "excluded":
        // Re-enabling lives in History, next to the spin that caused it.
        return { label: t("app.block.restore"), run: () => setActiveTab("history") };
      default:
        return null;
    }
  })();

  const pointerTier = labelTier(Math.max(wheelSegments.length, 1));
  const spinDisabled = isSpinning || createSpin.isPending || wheelSegments.length === 0;

  const cuisineTags = (tags ?? []).filter((t) => t.category === "cuisine" && usedTagIds.has(t.id));
  const foodTypeTags = (tags ?? []).filter((t) => t.category === "food_type" && usedTagIds.has(t.id));
  const customTags = (tags ?? []).filter((t) => t.category === "custom" && usedTagIds.has(t.id));
  /* What the filter button shows on its badge, and whether it is worth showing
     at all. Mirrors FilterBar's own two rules: nothing to filter by means no
     button, and the badge counts tags plus the distance limit as one each. */
  const canFilter =
    (restaurants?.length ?? 0) > 0 &&
    (cuisineTags.length + foodTypeTags.length + customTags.length > 0 || !!wheelData?.distanceEnabled);
  const filterActiveCount = selectedTagIds.length + (maxWalkMinutes != null ? 1 : 0);

  // Hold the same brand loader until the one-hop bootstrap has seeded the caches,
  // so the children (WheelSelector, RestaurantTab, HistoryTab) mount against warm
  // data rather than firing their own copies of the same queries. Gated on
  // `!seeded` so this only covers first entry — `seeded` latches true, so nothing
  // later can bounce the whole app back to a fullscreen loader. `isLoading` is
  // false while the query is disabled or errored, so this can't hang either.
  if (!seeded && (loading || bootstrapQuery.isLoading)) {
    // Only reached on a cold load. With a persisted payload `seeded` is already
    // true on the first render — and since seeding now includes auth.me,
    // `loading` is false there too — so the real app paints straight away.
    // `loading` must stay INSIDE the `!seeded` guard: gating on it separately is
    // what used to make the persisted cache worthless.
    return <BrandLoader fullscreen label={t("app.loading.warming")} />;
  }

  if (!user) return null;

  const isOwner = wheelData?.ownerId === user.id;
  const defaultWheel = wheels?.find((w) => w.id === user.defaultWheelId);

  return (
    /* No ground of its own: the body's is behind all of it, and a second copy
       sized to this box ends where the box does. `svh`, so a page that fits the
       screen does not scroll by the height of the browser's toolbar. */
    <div className="min-h-svh flex flex-col">
      {/* ── HEADER ── one row. Below xl the wheel's name is its title. */}
      <header
        className="app-header pl-4 pr-2.5 py-1.5 flex items-center gap-1"
        style={{
          // Everything except the wheel recedes while the camera is pushed in.
          // It dims where it stands: blurred and lifted, it was a smeared strip
          // with hard edges, and in Safari half of it slid under the status bar.
          opacity: cameraIn ? 0.32 : 1,
          transition: "opacity var(--dur-windup) var(--ease-standard)",
          pointerEvents: cameraIn ? "none" : undefined,
        }}
      >
        <div className={cn("flex-1 items-center gap-3", firstRun ? "flex" : "hidden xl:flex")}>
          <div className="w-7 h-7 orb-wheel flex-shrink-0" />
          <span className="type-section" style={{ fontSize: 17, color: "var(--ink-warm)" }}>
            {t("app.brand")}
          </span>
        </div>
        <div ref={setPickerSlot} className={cn("flex-1 items-center", firstRun ? "hidden" : "flex xl:hidden")} />

        <div className="flex flex-shrink-0 items-center">
          <DropdownMenu
            open={notifOpen}
            onOpenChange={(open) => {
              setNotifOpen(open);
              // Opening the panel is "seen" — advance the read marker so the red
              // dot clears (only when there's something unread to mark).
              if (open && unreadCount > 0) markNotificationsRead.mutate();
            }}
          >
            <DropdownMenuTrigger asChild>
              <button
                aria-label={unreadCount > 0 ? t("app.notifications.unread", { n: unreadCount }) : t("app.notifications.label")}
                className="relative w-11 h-11 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-white/10 transition-colors flex-shrink-0"
              >
                <Bell size={18} />
                {unreadCount > 0 && (
                  <span
                    className="absolute top-0.5 right-0.5 w-2 h-2 rounded-full"
                    style={{ background: "var(--brand)", boxShadow: "0 0 0 2px var(--background)" }}
                  />
                )}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="glass-card w-80 p-0 overflow-hidden">
              <DropdownMenuLabel className="px-3 py-2.5 text-sm">{t("app.notifications.label")}</DropdownMenuLabel>
              <DropdownMenuSeparator className="my-0" />
              <div className="max-h-[60vh] overflow-y-auto">
                {notifications.length === 0 ? (
                  <div className="px-3 py-6 text-center type-meta text-muted-foreground">
                    {t("app.notifications.empty")}
                  </div>
                ) : (
                  notifications.map((n) => (
                    <button
                      key={n.id}
                      onClick={() => openNotificationMap(n)}
                      className="w-full text-left px-3 py-2.5 hover:bg-white/5 transition-colors flex flex-col gap-0.5 border-b border-border/20 last:border-0"
                    >
                      <span className="text-sm leading-snug">
                        {n.unread && (
                          <span className="inline-block w-1.5 h-1.5 rounded-full mr-1.5 align-middle" style={{ background: "var(--brand)" }} />
                        )}
                        {t("app.notifications.accepted", { actor: n.actorName || t("app.someone"), restaurant: n.restaurantName })}
                      </span>
                      <span className="type-meta text-muted-foreground">
                        {n.wheelName} · {formatTimeAgo(new Date(n.createdAt))}
                      </span>
                      <span className="type-meta flex items-center gap-1 mt-0.5" style={{ color: "var(--brand-text)" }}>
                        <MapPin size={11} /> {t("app.notifications.maps")}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </DropdownMenuContent>
          </DropdownMenu>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                aria-label={t("app.account.menu")}
                className="size-11 flex items-center justify-center flex-shrink-0 transition-transform active:scale-[var(--press-scale)]"
              >
                {/* Quiet on purpose. A persimmon disc up here was the loudest
                    thing on every screen, louder than the action the screen is
                    for, and all it says is who you are. */}
                <span className="size-8 rounded-full flex items-center justify-center bg-muted text-ink-warm text-[0.8125rem] font-semibold">
                  {user.name?.charAt(0).toUpperCase() ?? "?"}
                </span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="glass-card w-56">
              <DropdownMenuLabel className="flex flex-col gap-0.5">
                <span className="text-sm font-semibold truncate">{user.name || "-"}</span>
                <span className="type-meta text-muted-foreground font-normal truncate">{user.email || "-"}</span>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              {defaultWheel ? (
                <DropdownMenuItem onClick={() => { setSelectedWheelId(defaultWheel.id); navigate(`/app/${defaultWheel.id}`); }} className="gap-2.5">
                  <Star size={14} fill="var(--brand)" style={{ color: "var(--brand-text)" }} />
                  <span className="flex flex-col">
                    <span>{t("app.account.default")}</span>
                    <span className="type-meta text-muted-foreground truncate max-w-40">{defaultWheel.name}</span>
                  </span>
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem disabled className="gap-2.5">
                  <Star size={14} />
                  <span className="type-meta">{t("app.account.noDefault")}</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={toggleTheme} className="gap-2.5">
                {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
                {theme === "dark" ? t("app.theme.light") : t("app.theme.dark")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={toggleLang} className="gap-2.5">
                <Languages size={14} />
                {t("lang.switch")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {/* Neutral, not destructive. Signing out is routine and reversible;
                  painting it the same red as account deletion made the everyday
                  action look dangerous AND made the dangerous one look ordinary. */}
              <DropdownMenuItem
                onClick={() => logout().then(() => navigate("/"))}
                className="gap-2.5"
              >
                <LogOut size={14} /> {t("app.account.signOut")}
              </DropdownMenuItem>
              {/* Its own rule and an extra gap below Sign out: this is the only
                  action in the app with no undo, and on a phone it otherwise sits
                  a thumb-width under the button people press every day. Quiet by
                  design — smaller, dimmer, firming up only on hover/focus — so the
                  common actions stay the visual centre of the menu. */}
              <DropdownMenuSeparator className="mt-1.5" />
              <DropdownMenuItem
                onClick={() => setConfirmDeleteAccount(true)}
                variant="destructive"
                className="gap-2.5 mt-0.5 type-meta opacity-65 transition-opacity focus:opacity-100 [&_svg]:size-3.5"
              >
                <Trash2 /> {t("app.account.delete")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>

      <ConfirmDangerDialog
        open={confirmDeleteAccount}
        onOpenChange={(open) => {
          if (!open && !deleteAccount.isPending && !transferOwnership.isPending) {
            setConfirmDeleteAccount(false);
            setHandover({});
          }
        }}
        title={t("app.account.deleteTitle")}
        confirmWord={t("app.account.deleteWord")}
        confirmLabel={t("app.account.deleteConfirm")}
        pending={deleteAccount.isPending || transferOwnership.isPending}
        blocked={handoverPending}
        onConfirm={() => void deleteAccountWithHandover()}
        body={
          <>
            <p>{t("app.account.deleteBody", { account: user.email || user.name || "" })}</p>
            <TeamWheelHandover
              wheels={teamWheels}
              choices={handover}
              disabled={transferOwnership.isPending || deleteAccount.isPending}
              onChoose={(wheelId, choice) => setHandover((h) => ({ ...h, [wheelId]: choice }))}
            />
            <p>{t("app.account.deleteInvited")}</p>
            <p style={{ color: "var(--destructive)" }}>{t("app.irreversible")}</p>
          </>
        }
      />

      <div className="flex flex-col xl:flex-row flex-1 overflow-hidden">
        {/* ── WHEEL SWITCHER (desktop rail · mobile pill+sheet) ── */}
        <WheelSelector
          selectedWheelId={selectedWheelId}
          onSelect={(id: number) => { setCreatingWheel(false); setSelectedWheelId(id); navigate(`/app/${id}`); }}
          onDeleted={(id: number) => {
            // Mark it dead before releasing the selection: the refreshed entry
            // payload may not have landed yet, and the auto-open effect would
            // otherwise re-open the wheel that was just deleted.
            unavailableWheelIds.current.add(id);
            if (id !== selectedWheelId) return;
            setSelectedWheelId(null);
            navigate("/app", { replace: true });
          }}
          registerCreateOpener={registerCreateOpener}
          onNewWheel={() => {
            // A wheel mid-spin is not abandoned for a new one; the button is
            // also behind the winner sheet while a result is up.
            if (isSpinning) return;
            setShowResult(false);
            setCreatingWheel(true);
          }}
          registerSettingsOpener={registerSettingsOpener}
          slot={pickerSlot}
          pickerHidden={firstRun}
          /* The Wheel tab spends this slot on the filter instead of the gear.
             Two rows come off the top of the most important screen: the filter
             stops being a full-width bar, and the duplicate wheel-name title
             below it is gone (the picker already says which wheel you are on).
             That is what gets Spin above the fold on a 390x844 phone. */
          trailing={
            activeTab === "wheel" && selectedWheelId && !creatingWheel && !showAnswer ? (
              <FilterBar
                variant="sheet"
                open={showFilters}
                onOpenChange={setShowFilters}
                tagGroups={[
                  { label: t("app.filter.cuisine"), items: cuisineTags },
                  { label: t("app.filter.foodType"), items: foodTypeTags },
                  { label: t("app.filter.custom"), items: customTags },
                ]}
                selectedTagIds={selectedTagIds}
                onToggleTag={toggleTag}
                distanceEnabled={!!wheelData?.distanceEnabled}
                maxWalkMinutes={maxWalkMinutes}
                onChangeMaxWalkMinutes={setMaxWalkMinutes}
                matchCount={filteredRestaurants.length}
                totalCount={restaurants?.length ?? 0}
                emptyMessage={t("app.filter.empty")}
              />
            ) : undefined
          }
        />

        {/* ── MAIN CONTENT ── */}
        <main className="flex-1 flex flex-col overflow-hidden">
          {/* The page's one h1, for screen readers: the wheel's name. The
              visible title was dropped on purpose (the picker already shows
              it), and first run renders its own h1 in this same region. */}
          {!firstRun && !creatingWheel && <h1 className="sr-only">{wheelData?.name ?? t("app.brand")}</h1>}

          {/* ── VIEW TABS (desktop) — floating glass segmented control ──
              Ember: one glass bar, solid persimmon on the active segment (no
              gradient, no glow — persimmon is the only saturated colour and it
              is flat), and 56px of height like every other control. */}
          <div className="hidden md:flex px-4 py-2.5 flex-shrink-0 md:justify-center xl:justify-start">
            <TabRail items={tabConfig} value={activeTab} onChange={switchTab} variant="rail" />
          </div>

          {/* ── SHARED TEXT BANNER ── */}
          {sharedText && (
            <div
              className="px-4 py-2.5 flex items-center gap-3 border-b flex-shrink-0"
              style={{ background: "oklch(from var(--brand-2) l c h / 0.10)", borderColor: "oklch(from var(--brand-2) l c h / 0.25)" }}
            >
              <MapPin size={14} className="flex-shrink-0" style={{ color: "var(--brand-2)" }} />
              <span className="text-sm flex-1 min-w-0 truncate">
                {t("app.shared.prompt", { name: sharedText })}{selectedWheelId ? "" : ` — ${t("app.shared.pickFirst")}`}
              </span>
              <Button
                size="md"
                onClick={() => selectedWheelId && addShared.mutate({ wheelId: selectedWheelId, text: sharedText })}
                disabled={!selectedWheelId || addShared.isPending}
              >
                {addShared.isPending ? t("app.shared.adding") : t("app.shared.add")}
              </Button>
              <button onClick={() => setSharedText(null)} className="p-1 rounded text-muted-foreground hover:text-foreground flex-shrink-0">
                <X size={14} />
              </button>
            </div>
          )}

          {/* ── TAB CONTENT ── (`pb-dock` reserves the fixed nav's REAL height,
                safe area included — see --dock-height in index.css) */}
          {/* `flex flex-col` only while no wheel is open, where this scroller has
              exactly one child that is supposed to fill it. Those children used
              `h-full`, i.e. a PERCENTAGE height, which needs a containing block
              with a definite height — and this scroller has none: its 580px is a
              used value produced by `flex-1`, not a specified one. So `h-full`
              silently resolved to auto and the loader sat under the wheel picker
              instead of centring. It only ever worked at xl, where the parent
              switches to `flex-row` and stretch gives the scroller a real
              height. Growing the child instead of measuring the parent works in
              both directions. */}
          <div
            className={`flex-1 overflow-y-auto overflow-x-clip pb-dock${
              !selectedWheelId || creatingWheel || answerUp ? " flex flex-col" : ""
            }`}
          >
            {creatingWheel && !firstRun ? (
              /* "New wheel" with wheels already made: the same nearby flow as
                 first run, so a second wheel takes one tap and a list, not
                 the seven-field dialog. That dialog is still "I'll add places
                 myself". */
              <OnboardingFlow
                another
                onCreated={handleFlowCreated}
                onManualCreate={() => createOpenerRef.current?.()}
                onCancel={() => setCreatingWheel(false)}
              />
            ) : !selectedWheelId ? (
              decidingWheel ? (
                /* Held until the app knows which wheel to open — see
                   `decidingWheel`. Labelled, like the wheel-switch loader: an
                   unlabelled orb on an otherwise empty screen reads as a page
                   that failed rather than one that is working. */
                <div className="flex grow items-center justify-center p-8">
                  <BrandLoader label={copyPending ? t("app.loading.copying") : t("app.loading.finding")} size={64} />
                </div>
              ) : firstRun ? (
                /* First-run — no wheels yet. Nearby search IS the onboarding:
                   locate, pick real places, spin. The old card's two buttons both
                   opened the seven-field create dialog, and its "fast" path seeded
                   fictional restaurants — see OnboardingFlow. Anyone who declines
                   to share their location falls through to that same dialog. */
                <OnboardingFlow
                  onCreated={handleFlowCreated}
                  onManualCreate={() => createOpenerRef.current?.()}
                />
              ) : (
                /* Empty state — has wheels, none selected */
                <div className="flex grow flex-col items-center justify-center gap-6 p-8 text-center">
                  <div className="w-20 h-20 orb-wheel opacity-20" />
                  <div>
                    <p className="type-section mb-1.5" style={{ color: "var(--ink-warm)" }}>
                      {t("app.noWheel.title")}
                    </p>
                    <p className="text-sm text-muted-foreground">{t("app.noWheel.body")}</p>
                  </div>
                </div>
              )
            ) : (
              /* No transform on the Wheel tab's entrance: a transformed ancestor
                 becomes the containing block of `position: fixed`, so the docked
                 Spin would slide in with the page and then jump (failure mode
                 68). It fades; the other tabs keep the 8px rise. */
              <div
                key={activeTab}
                className={cn(activeTab === "wheel" ? "fade-in" : "tab-enter", answerUp && "grow flex flex-col")}
              >

                {/* ══ TAB 1: WHEEL — or, once lunch is decided, the answer ══ */}
                {answerUp && answer && (
                  <TodayAnswer
                    answer={answer}
                    currentUserId={user.id}
                    isShared={isShared}
                    showWalk={!!wheelData?.distanceEnabled}
                    ratings={teamRatings}
                    placesInPlay={wheelSegments.length}
                    onDirections={(e) => openDirections(e.name, e.mapUrl)}
                    onShare={(e) => void sendToGroup(e, e.spunBy === user.id && !e.accepted ? e.spinId : null)}
                    sharing={sharing}
                    sent={sentSpinIds.has(answer.main.spinId) || (isShared && answer.main.accepted)}
                    onAnother={() => setChoosingOn(selectedWheelId)}
                  >
                    {spinHistory && selectedWheelId && (
                      <RecentLunchPrompt
                        spins={spinHistory}
                        ratedRestaurantIds={ratedRestaurantIds}
                        currentUserId={user.id}
                        isShared={isShared}
                        busy={rateRestaurant.isPending || markSkipped.isPending}
                        onRate={(restaurantId, stars) =>
                          rateRestaurant.mutateAsync({ wheelId: selectedWheelId, restaurantId, stars })
                        }
                        onSkipped={(spinId) => markSkipped.mutateAsync({ wheelId: selectedWheelId, spinId })}
                      />
                    )}
                  </TodayAnswer>
                )}
                {activeTab === "wheel" && !showAnswer && (
                  /* Two columns from 768 up: the wheel and Spin on the left,
                     everything that supports them (settings, team, votes, the
                     skipped list) stacked on the right. Desktop used to be the
                     phone's single column, which put Spin below the fold at
                     1280x800. On a phone the wheel comes first and the rest
                     follows it, under a Spin docked above the nav. */
                  <div
                    data-strip={!!answer && choosing}
                    className={cn(
                      "flex flex-col items-center gap-4 px-4 pt-4 max-w-2xl mx-auto md:pb-8",
                      "md:grid md:max-w-4xl md:items-start md:gap-6 md:grid-cols-[minmax(0,1fr)_340px] lg:grid-cols-[minmax(0,1fr)_380px]",
                      wheelPending || wheelSegments.length > 0 ? "pb-spin-bar" : "pb-8",
                    )}
                  >

                    {/* ── WHEEL + SPIN CTA ── */}
                    {wheelPending ? (
                      /* The wheel before its names: the disc, the line under it
                         and Spin are all standing where they will be, so what
                         arrives is the content and nothing moves. It used to be
                         a 72px loader and a grey pill half way down the page. */
                      <div className="w-full flex flex-col items-center gap-5 md:col-start-1 md:row-start-1 md:row-span-5">
                        <StillWheel places={wheelSegments.length || 8} className="w-full">
                          <WaitingHub />
                        </StillWheel>
                        <div className="w-full max-w-sm spin-bar">
                          <Button disabled className="w-full bg-none bg-muted text-muted-foreground">
                            {t("app.wheel.spin")}
                          </Button>
                        </div>
                        <p role="status" className="type-meta text-center" style={{ color: "var(--muted-foreground)" }}>
                          {t("app.loading.warming")}
                        </p>
                      </div>
                    ) : restaurantsError && !accessDeniedCode ? (
                      <div className="flex flex-col items-center gap-4 py-12 text-center">
                        <AlertTriangle size={32} className="text-amber-500/60" />
                        <p className="text-sm text-muted-foreground">{t("app.loadRestaurants", { message: userError(restaurantsError, t) })}</p>
                        <button
                          onClick={() => refetchRestaurants()}
                          className="glass-chip flex items-center gap-2 px-6 transition-colors active:scale-[var(--press-scale)]"
                          style={{ minHeight: 56, color: "var(--ink-warm)", fontSize: 15, fontWeight: 500 }}
                        >
                          <RefreshCw size={15} /> {t("app.retry")}
                        </button>
                      </div>
                    ) : (
                      <div className="w-full flex flex-col items-center gap-5 md:col-start-1 md:row-start-1 md:row-span-5">
                        {/* The wheel. The camera holds its zoom from the moment
                            the spin starts until Lock it in or Respin clears the
                            result — one owner for that fact, passed down, rather
                            than the wheel inferring it from its own state. */}
                        <SpinWheel
                          segments={wheelSegments}
                          onSpinEnd={handleSpinEnd}
                          isSpinning={isSpinning}
                          onSpinStart={handleSpin}
                          targetId={targetId}
                          zoomed={isSpinning || showResult}
                          winnerId={spinResult?.id ?? null}
                          receded={showResult}
                          emptyHint={
                            (restaurants?.length ?? 0) > 0 ? (
                              t("app.wheel.empty")
                            ) : undefined
                          }
                        />

                        {(restaurants?.length ?? 0) === 0 ? (
                          /* First run CTA */
                          <div className="flex flex-col items-center gap-3 text-center">
                            <Button onClick={() => setActiveTab("restaurants")} className="group gap-2.5 px-8">
                              <Plus size={17} /> {t("app.wheel.add")}
                            </Button>
                            <p className="type-meta text-muted-foreground">{t("app.wheel.addHelp")}</p>
                          </div>
                        ) : (
                          /* Gone while the camera is in, not merely receded.
                             The zoomed disc runs past this stack, so the wheel is
                             what occupies this space — and a half-faded Spin
                             button showing through the middle of it reads as a
                             rendering fault, not a state. */
                          <>
                            {/* Above 16 places the disc carries indices, so say
                                where the names are before the user looks for them. */}
                            {(pointerTier.indexOnly || (wheelSegments.length === 1 && !isSpinning)) && (
                              <p className="type-meta text-center w-full max-w-sm" style={{ color: "var(--body)", ...goneStyle }}>
                                {pointerTier.indexOnly
                                  ? t("app.wheel.indexHelp")
                                  : t("app.wheel.onlyOne", { name: wheelSegments[0]!.label })}
                              </p>
                            )}

                            {/* Spin. Docked above the nav on a phone, so it is on
                                screen at any height and any scroll position; in the
                                flow from 768 up. A sibling of the stacks around it,
                                never a child: they transform while the camera
                                moves, and a transformed ancestor captures a fixed
                                child. With nothing to spin it stays in the flow,
                                next to the reason and the way out. */}
                            <div
                              className={cn("w-full max-w-sm flex flex-col gap-3", wheelSegments.length > 0 && "spin-bar")}
                              style={goneStyle}
                            >
                              <ErrorChip error={spinError} onDismiss={() => setSpinError(null)} />
                              {/* Lunch is decided and this viewer asked for the
                                  wheel again: what this button would do to that
                                  decision, and the way back to it. */}
                              {answer && choosing && (
                                <div className="flex items-center justify-between gap-3">
                                  <p className="type-meta min-w-0 text-balance" style={{ color: "var(--body)" }}>
                                    {myDecision
                                      ? t("wheel.today.willReplace", { name: myDecision.name })
                                      : t("wheel.today.willStay", {
                                          name: answer.main.name,
                                          who: answer.main.spunByName?.trim() || t("app.teammate"),
                                        })}
                                  </p>
                                  <Button
                                    variant="secondary"
                                    size="md"
                                    className="flex-shrink-0"
                                    onClick={() => setChoosingOn(null)}
                                  >
                                    {t(myDecision ? "wheel.today.keep" : "wheel.today.back")}
                                  </Button>
                                </div>
                              )}
                              {/* A spent or empty Spin goes grey, not pale persimmon —
                                  the same state override GuestWheel's Spin carries. */}
                              <Button
                                onClick={wheelSegments.length === 1 && !isSpinning ? handleGoThere : handleSpin}
                                disabled={spinDisabled}
                                className={cn("w-full", spinDisabled && "bg-none bg-muted text-muted-foreground")}
                              >
                                {isSpinning || createSpin.isPending
                                  ? t("app.wheel.spinning")
                                  : wheelSegments.length === 1
                                    ? t("app.wheel.goThere")
                                    : /* Always "Spin", even when it would replace
                                         today's decision (2026-11, the owner): the
                                         label is the product's one verb, and the
                                         line above it says what it does. */
                                      t("app.wheel.spin")}
                              </Button>
                            </div>

                            <div className="w-full max-w-sm flex flex-col" style={goneStyle}>
                              {/* The muted line under the stack: how many are on the
                                  wheel, and why the count is lower than the list —
                                  the closed count answers that, so it belongs here
                                  rather than floating somewhere else on the tab. */}
                              {wheelSegments.length === 0 ? (
                                /* Name the constraint that is actually holding the
                                   wheel, and put the undo for it right here — a
                                   dead end with a disabled button is the one place
                                   in this app a user cannot reason their way out
                                   of, because none of the six causes is visible
                                   from the wheel. `spinBlock` picks the cheapest
                                   one to lift; the button below undoes exactly it. */
                                <div
                                  className="glass-chip flex flex-col gap-2.5 px-4 py-3 w-full"
                                  style={{ color: "var(--ink-warm)" }}
                                >
                                  <span className="type-meta flex items-start gap-2">
                                    <AlertTriangle
                                      size={14}
                                      className="flex-shrink-0 mt-0.5"
                                      style={{ color: "var(--destructive)" }}
                                    />
                                    <span>{spinBlockMessage}</span>
                                  </span>
                                  {spinBlockAction && (
                                    <Button size="md" onClick={spinBlockAction.run} className="self-start">
                                      {spinBlockAction.label}
                                    </Button>
                                  )}
                                </div>
                              ) : (
                                <p className="type-meta text-center" style={{ color: "var(--muted-foreground)" }}>
                                  {t(filteredRestaurants.length === 1 ? "app.wheel.count.one" : "app.wheel.count.other", { n: filteredRestaurants.length })}
                                  {closedCount > 0 && (
                                    <>
                                      {" · "}
                                      <span className="inline-flex items-center gap-1">
                                        <Clock3 size={12} className="flex-shrink-0" />
                                        {t("app.wheel.closed", { n: closedCount })}
                                      </span>
                                    </>
                                  )}
                                  {closingSoonCount > 0 && (
                                    <>
                                      {" · "}
                                      <span className="inline-flex items-center gap-1">
                                        <Clock3 size={12} className="flex-shrink-0" />
                                        {t("app.wheel.closingSoon", { n: closingSoonCount })}
                                      </span>
                                    </>
                                  )}
                                </p>
                              )}
                            </div>
                          </>
                        )}

                      </div>
                    )}

                    {/* Settings shortcut — same dialog as the sidebar's kebab menu
                        (registerSettingsOpener), just faster once you're already
                        on the wheel. Open to members too, same as that menu item:
                        the dialog itself is read-only for them.
                        xl only: below it the wheel-picker row carries both this
                        gear and the filter (WheelSelector.tsx), and a second
                        gear 160px under the first is just a duplicate. */}
                    {selectedWheelId && (
                      <div className="hidden xl:flex w-full justify-end items-center gap-2 -mb-2 md:col-start-2" style={recedeStyle}>
                        {/* Filter, xl and up only. Below xl it already sits in
                            the wheel-picker row; at xl that row collapses to the
                            rail and takes the only filter button in the app with
                            it, which left every wide-screen user — and anyone on
                            a wheel they had joined rather than created, since
                            that is who noticed — with no way to reach the
                            filters at all. This is a second TRIGGER, not a
                            second FilterBar: one sheet, two buttons. */}
                        {canFilter && (
                          <FilterTrigger
                            activeCount={filterActiveCount}
                            onClick={() => setShowFilters(true)}
                          />
                        )}
                        <button
                          onClick={() => settingsOpenerRef.current?.(selectedWheelId)}
                          aria-label={t("app.settings.aria")}
                          title={isOwner ? t("app.settings.title") : t("app.settings.viewOnly")}
                          className="flex items-center justify-center h-11 w-11 rounded-full text-muted-foreground hover:text-foreground hover:bg-white/10 transition-colors active:scale-90"
                        >
                          <Settings size={16} />
                        </button>
                      </div>
                    )}

                    {/* Who's here, today's votes, and what is sitting out: collapsed
                        headers of one kind that read as one block, so the
                        column's gap does not open up between them. Not while the
                        wheel is getting ready — they may be on their way out. */}
                    {!wheelPending && (isShared || excludedPlaces.length > 0) && (
                      <div className={cn("w-full flex flex-col md:col-start-2", goneOnPhone)} style={recedeStyle}>
                        {isShared && wheelData && (
                          <WheelMembers
                            ownerId={wheelData.ownerId}
                            owner={wheelData.owner}
                            members={realtimeQuery.data?.members ?? wheelData.members}
                            currentUserId={user.id}
                            presentUserIds={presentUserIds}
                            collapsible
                          />
                        )}
                        {isShared && <RoundPanel
                          restaurants={roundCandidates.map((r) => ({ id: r.id, name: r.name, tagIds: r.tags.map((tag) => tag.id) }))}
                          tags={(tags ?? []).map((t) => ({ id: t.id, name: t.name, color: t.color, category: t.category }))}
                          session={session}
                          currentUserId={user.id}
                          people={[
                            ...(wheelData?.owner ? [{ userId: wheelData.owner.id, name: wheelData.owner.name, email: wheelData.owner.email }] : []),
                            ...(realtimeQuery.data?.members ?? wheelData?.members ?? []),
                          ]}
                          onAddCuisines={() => setActiveTab("restaurants")}
                          onVote={roundMarks.vote}
                          onVeto={roundMarks.veto}
                          myDietary={myDietary}
                          onToggleDietary={toggleMyDietary}
                          onClear={roundMarks.clear}
                          collapsible
                        />}
                        {excludedPlaces.length > 0 && (
                          <div className="w-full max-w-2xl flex flex-col">
                            <button
                              onClick={() => setShowExcluded((s) => !s)}
                              aria-expanded={showExcluded}
                              className="flex items-center justify-between gap-2 min-h-11 text-left"
                            >
                              <span className="type-eyebrow flex items-center gap-2" style={{ color: "var(--ink-warm)" }}>
                                <Clock size={12} /> {t("app.excluded.title")}
                                <span style={{ color: "var(--body-warm)" }}>· {excludedPlaces.length}</span>
                              </span>
                              <ChevronDown
                                size={14}
                                className="text-muted-foreground transition-transform duration-200"
                                style={{ transform: showExcluded ? "rotate(180deg)" : "none" }}
                              />
                            </button>
                            {showExcluded && (
                              <ul className="flex flex-col gap-1.5 pb-2">
                                {excludedPlaces.map((r) => (
                                  <li key={r.id} className="flex items-center justify-between gap-2 type-meta">
                                    <span className="truncate text-muted-foreground">{r.name}</span>
                                    <span className="flex items-center gap-1.5 flex-shrink-0">
                                      {r.excludedUntil && (
                                        <span
                                          className="px-2 py-0.5 rounded-full type-meta"
                                          style={{
                                            background: "oklch(from var(--destructive) l c h / 0.12)",
                                            color: "var(--brand-text)",
                                          }}
                                        >
                                          {t("app.excluded.backIn", { time: timeLeftLabel(t, new Date(r.excludedUntil)) ?? t("common.left.none") })}
                                        </span>
                                      )}
                                      {/* 44px, not the row's own height: this is a
                                          real tap target on a phone, and the app's
                                          floor for one is 44 (failure mode 35). */}
                                      <Button
                                        onClick={() =>
                                          selectedWheelId &&
                                          reenableRestaurant.mutate({ wheelId: selectedWheelId, restaurantId: r.id })
                                        }
                                        disabled={reenableRestaurant.isPending}
                                        aria-label={t("app.excluded.restoreAria", { name: r.name })}
                                        variant="positive"
                                        size="md"
                                        className="gap-1.5 px-3"
                                      >
                                        <RefreshCw size={11} /> {t("app.excluded.now")}
                                      </Button>
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* ══ TAB 2: RESTAURANTS ══ */}
                {activeTab === "restaurants" && (
                  <RestaurantTab
                    wheelId={selectedWheelId}
                    isOwner={isOwner}
                    onRestaurantsChange={refetchRestaurants}
                    distanceEnabled={wheelData?.distanceEnabled}
                    originLabel={wheelData?.originLabel}
                  />
                )}

                {/* ══ TAB 3: HISTORY ══ */}
                {activeTab === "history" && (
                  <HistoryTab
                    wheelId={selectedWheelId}
                    onReenabled={refetchRestaurants}
                    onGoToWheel={() => setActiveTab("wheel")}
                  />
                )}
              </div>
            )}
          </div>

          {/* ── MOBILE BOTTOM TAB BAR — docked Liquid Glass capsule, fixed to the
                viewport so it's reachable at any scroll position ── */}
          <div aria-hidden="true" className="wheel-floor md:hidden" style={{ opacity: cameraIn ? 1 : 0 }} />
          <nav
            className="md:hidden fixed bottom-0 left-0 right-0 z-40 flex justify-center px-3"
            style={{
              // Both gutters come from the same tokens the content reserves, so
              // the dock's height and the space kept clear for it are one fact.
              paddingTop: "var(--dock-lift)",
              paddingBottom: "var(--dock-floor)",
              // The result stands over the dock, and it is glass: the active
              // tab came through it as an orange stain behind Respin.
              opacity: showResult ? 0 : 1,
              transition: "opacity var(--dur-view) var(--ease-standard)",
            }}
            aria-label={t("app.views")}
          >
            {/* No scrim. This wrapper used to paint
                `linear-gradient(to top, var(--background) 55%, transparent)` to
                fade content out under the dock — which put flat paper directly
                behind the glass and left it nothing to refract or blur. A
                blurred flat gradient is the same flat gradient, so the dock
                could only ever read as a slightly paler rectangle. The list
                running under it IS the material. */}
            <TabRail items={tabConfig} value={activeTab} onChange={switchTab} variant="dock" />
          </nav>
        </main>
      </div>

      {/* ── RESULT ──
          No modal and no card: the camera is still holding its zoom on the wheel
          behind this, and the winning pane unrolls in place into display type.
          Everything the old overlay carried survives — closing-soon from the real
          openStatus, the one-time exclusion explainer, the rating capture, and
          the quiet dismiss that means "not this one, not now" without respinning. */}
      {showResult && spinResult && (() => {
        const win = restaurants?.find((r) => r.id === spinResult.id);
        const walkSeconds = wheelData?.distanceEnabled ? win?.walkSeconds : null;
        return (
          <WinnerSurface
            name={spinResult.label}
            restaurantId={spinResult.id}
            isClosingSoon={win?.openStatus === "closing_soon"}
            closingSoonMinutes={win?.minutesUntilClose ?? null}
            meta={
              walkSeconds != null ? (
                <span className="flex items-center gap-1.5">
                  <Footprints size={14} className="flex-shrink-0" />
                  {walkLabel(t, walkSeconds / 60)}・{t("app.result.from", { name: originLabelText(wheelData?.originLabel, t) })}
                </span>
              ) : null
            }
            onAccept={() => void handleAccept()}
            acceptLabel={t(isShared ? "wheel.share.toGroup" : "wheel.result.soundsGood")}
            acceptIcon={isShared ? <Send size={17} /> : undefined}
            acceptPending={sharing}
            readOnly={!!replay}
            eyebrow={replay ? t("app.realtime.theirPick", { name: replay.by }) : undefined}
            onRespin={handleReSpin}
            respinDisabled={wheelSegments.length === 0}
            onDirections={() => openDirections(spinResult.label, win?.mapUrl)}
            onDismiss={closeResult}
          >
            {!replay && isEarlySpin && wheelData && wheelData.exclusionDays > 0 && (
              <div className="glass-chip flex items-start gap-2.5 px-4 py-3 w-full text-left">
                <Clock size={14} className="flex-shrink-0 mt-0.5" style={{ color: "var(--brand-text)" }} />
                <span className="type-meta" style={{ color: "var(--body)" }}>
                  {t(wheelData.exclusionDays === 1 ? "app.result.exclusion.one" : "app.result.exclusion.other", {
                    name: spinResult.label,
                    n: wheelData.exclusionDays,
                  })}
                </span>
              </div>
            )}
          </WinnerSurface>
        );
      })()}
    </div>
  );
}
