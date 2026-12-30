/**
 * Landing page (`/`): hero, the playable demo wheel, the three steps, features,
 * popular public wheels and the closing call to action.
 *
 * Owner: whoever is working on the landing page. See ./README.md for how the
 * namespaces fit together and why each file may only use its own prefixes.
 */

export const zh = {
  // ── Hero ────────────────────────────────────────────────────────────────
  "hero.eyebrow": "免費 · 免安裝 · 不用登入就能先轉",
  "hero.title": "中午吃什麼？",
  "hero.subtitle": "選擇障礙？交給轉盤，10 秒決定午餐。",
  "hero.tryHint": "改成你公司樓下的店，直接試轉",
  "hero.cta": "免費開始",
  "hero.signIn": "登入",

  // ── Demo wheel ──────────────────────────────────────────────────────────
  "demo.spin": "開轉",
  "demo.spinning": "轉動中…",
  "demo.again": "再轉一次",
  "demo.skipping.one": "轉到過的 1 家先跳過",
  "demo.skipping.other": "轉到過的 {n} 家先跳過",
  "demo.skipped": "（已轉到，先跳過）",
  "demo.putBack": "放回輪盤",
  "demo.winner": "今天就吃",
  "demo.addPlaceholder": "加一家店…",
  "demo.add": "加入",
  "demo.remove": "移除",
  "demo.removeOne": "移除 {name}",
  "demo.needTwo": "至少要有兩家店才轉得動",
  "demo.saveCta": "用你附近的店建一個自己的輪盤",
  "demo.saveTyped": "登入後保留你加的 {n} 家，建立你的輪盤",
  // After "好，就這家" on the demo: the sign-in ask, as a dialog.
  "demo.signIn.title": "今天就吃{name}！想要一個自己的輪盤嗎？",
  "demo.signIn.body": "登入後一鍵找出你附近走得到的店，直接變成你的輪盤，分享連結就能跟同事一起轉。",
  "demo.signIn.bodyTyped": "登入後，你加的 {n} 家會一起留下來，再加上附近走得到的店，分享連結就能跟同事一起轉。",
  "demo.signIn.cta": "用 Google 登入，建立我的輪盤",
  "demo.signIn.later": "先不用",
  "demo.listLabel": "這輪的候選",
  "demo.duplicate": "這家已經在候選裡了",
  "demo.full": "最多 {max} 家，移除一家就能再加",

  // ── Three steps ─────────────────────────────────────────────────────────
  "steps.eyebrow": "第一次用，30 秒",
  "steps.1.title": "定位",
  "steps.1.desc": "按一下，自動找出你走得到的餐廳",
  "steps.2.title": "勾選",
  "steps.2.desc": "附近營業中的店預設幫你勾好，不想吃的取消就好",
  "steps.3.title": "開轉",
  "steps.3.desc": "輪盤直接建好，分享連結給同事",

  // ── Features ────────────────────────────────────────────────────────────
  "features.eyebrow": "為 11:45 的兵荒馬亂而做",
  "features.1.title": "走得到才算",
  "features.1.desc": "每家店都標步行分鐘數，不會轉到 20 分鐘車程外的店",
  "features.2.title": "最近吃過的自動跳過",
  "features.2.desc": "自己設幾天內不重複，不用再回想上禮拜吃了什麼",
  "features.3.title": "整組同事一起轉",
  "features.3.desc": "分享一個連結，誰轉的結果大家都看得到",
  "features.4.title": "不吃的先排除",
  "features.4.desc": "有人不吃牛、有人不吃辣，標記過就不會再轉到",

  // ── Popular public wheels ───────────────────────────────────────────────
  "popular.eyebrow": "不用登入，直接試",
  "popular.title": "熱門公開輪盤",
  "popular.restaurants": "{n} 家店",
  "popular.spins": "{n} 次轉動",
  "popular.spin": "轉這個",

  // ── Final CTA ───────────────────────────────────────────────────────────
  "final.title": "今天中午，不用再問「都可以」",
  "final.desc": "建一個你們辦公室的輪盤，之後每天只要按一下。",
  "final.cta": "免費開始",
} as const satisfies Record<`hero.${string}` | `demo.${string}` | `steps.${string}` | `features.${string}` | `popular.${string}` | `final.${string}`, string>;

export const en: Record<keyof typeof zh, string> = {
  "hero.eyebrow": "Free · Spin before you sign in",
  "hero.title": "What's for lunch?",
  "hero.subtitle": "Can't decide? Let the wheel pick.",
  "hero.tryHint": "Swap in the places by your office and give it a spin",
  "hero.cta": "Start free",
  "hero.signIn": "Sign in",

  "demo.spin": "Spin",
  "demo.spinning": "Spinning…",
  "demo.again": "Spin again",
  "demo.skipping.one": "Skipping 1 you already got",
  "demo.skipping.other": "Skipping {n} you already got",
  "demo.skipped": "(already picked, skipped)",
  "demo.putBack": "Put back",
  "demo.winner": "Today you eat",
  "demo.addPlaceholder": "Add a place…",
  "demo.add": "Add",
  "demo.remove": "Remove",
  "demo.removeOne": "Remove {name}",
  "demo.needTwo": "A wheel needs at least two places",
  "demo.saveCta": "Build your own wheel from places near you",
  "demo.saveTyped": "Sign in and keep the {n} you added",
  "demo.signIn.title": "{name} it is! Want a wheel of your own?",
  "demo.signIn.body": "Sign in and one tap turns the places you can walk to into your own wheel. Share the link and your team spins it too.",
  "demo.signIn.bodyTyped": "Sign in and what you added ({n}) comes with you, plus the places you can walk to. Share the link and your team spins it too.",
  "demo.signIn.cta": "Sign in with Google to build mine",
  "demo.signIn.later": "Not now",
  "demo.listLabel": "On the wheel",
  "demo.duplicate": "That one's already on the wheel",
  "demo.full": "{max} at most. Remove one to add another",

  "steps.eyebrow": "First run, 30 seconds",
  "steps.1.title": "Locate",
  "steps.1.desc": "One tap finds the restaurants you can actually walk to",
  "steps.2.title": "Pick",
  "steps.2.desc": "The nearest open places arrive ticked — untick what you don't want",
  "steps.3.title": "Spin",
  "steps.3.desc": "The wheel is built. Share the link with your team",

  "features.eyebrow": "Built for the 11:45 scramble",
  "features.1.title": "Walking distance only",
  "features.1.desc": "Every place carries its walk time, so nothing 20 minutes away wins",
  "features.2.title": "Recently eaten is skipped",
  "features.2.desc": "Set your own no-repeat window and stop remembering last week",
  "features.3.title": "The whole team spins",
  "features.3.desc": "Share one link, and whoever spins, everyone sees the result",
  "features.4.title": "Veto what you don't eat",
  "features.4.desc": "No beef, no chilli — mark it once and it stops coming up",

  "popular.eyebrow": "Try one without signing in",
  "popular.title": "Popular wheels",
  "popular.restaurants": "{n} places",
  "popular.spins": "{n} spins",
  "popular.spin": "Spin it",

  "final.title": "Nobody has to say “I don't mind” again",
  "final.desc": "Build your office's wheel once. After that it's one tap a day.",
  "final.cta": "Start free",
};

/** Places seeded into the hero's demo wheel, per language. */
export const DEMO_PLACES: Record<"zh-TW" | "en", readonly string[]> = {
  "zh-TW": [
    "巷口牛肉麵",
    "樓下便當",
    "日式咖哩",
    "越南河粉",
    "韓式拌飯",
    "自助餐",
    "義大利麵",
    "滷肉飯",
  ],
  en: ["Ramen", "Burrito", "Thai", "Pizza", "Poke bowl", "Curry", "Pho", "Salad"],
};
