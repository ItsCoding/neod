import { z } from "zod";

// The Desktop view's preferences (spec 9.8): one server-side row per owner, validated as a whole. Only the window layout
// stays in the browser. Every field has a default, so an empty or old row still reads as a complete object.

export const WALLPAPER = {
	/** The browser re-encodes to WebP, or to JPEG where it has no WebP encoder (longest side <= MAX_SIDE), before uploading; the server accepts nothing bigger and nothing else. */
	MAX_BYTES: 4 * 1024 * 1024,
	MAX_SIDE: 3840,
	/** `POST` stores the file and answers `{ hash }`; `GET <PATH>/<hash>` serves it to a signed-in owner. */
	PATH: "/desktop/wallpaper",
} as const;

/** The serialized size cap of the whole preferences object. */
export const DESKTOP_PREFS_MAX_BYTES = 64 * 1024;

export const WALLPAPER_HASH = /^[a-f0-9]{64}$/;

/** Printable text only: no control, format (zero-width, bidi) or line-separator characters. */
export const PLAIN_TEXT = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u;

/** A title the owner types (an app override, a folder): trimmed, 1 to `max` plain characters. */
const plainTitle = (max: number) =>
	z
		.string()
		.trim()
		.min(1, "Give it a name")
		.max(max, `At most ${max} characters`)
		.regex(PLAIN_TEXT, "Use plain characters only");

/** The wallpapers that ship with the web build (a light and a dark rendering of each). */
export const WALLPAPER_PRESET_IDS = [
	"neo",
	"aurora",
	"dusk",
	"forest",
	"graphite",
] as const;
export const WallpaperPresetId = z.enum(WALLPAPER_PRESET_IDS);
export type WallpaperPresetId = z.infer<typeof WallpaperPresetId>;

/** `neo` is the current token set; the others override the accent on the desktop only. */
export const ACCENT_IDS = [
	"neo",
	"violet",
	"pink",
	"orange",
	"green",
	"teal",
	"graphite",
] as const;
export const AccentId = z.enum(ACCENT_IDS);
export type AccentId = z.infer<typeof AccentId>;

export const DESKTOP_VIEWS = ["classic", "desktop"] as const;
export const DesktopView = z.enum(DESKTOP_VIEWS);
export type DesktopView = z.infer<typeof DesktopView>;

/** `builtin:<id>` | `svc:<routeId>` | `pub:<id>` | `direct:<id>` | `app:<id>` (spec 9.5). */
export const AppRef = z
	.string()
	.regex(/^(builtin|svc|pub|direct|app):[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
export type AppRef = z.infer<typeof AppRef>;

export const IconRef = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("builtin"),
		name: z.string().regex(/^[a-z0-9-]{1,40}$/),
	}),
	z.strictObject({ kind: z.literal("favicon") }),
]);
export type IconRef = z.infer<typeof IconRef>;

export const DockPrefs = z.strictObject({
	position: z.enum(["bottom", "left", "right"]),
	/** Icon size in px. */
	size: z.number().int().min(32).max(96),
	magnification: z.strictObject({
		enabled: z.boolean(),
		size: z.number().int().min(48).max(128),
	}),
	autoHide: z.boolean(),
});
export type DockPrefs = z.infer<typeof DockPrefs>;

export const SnappingPrefs = z.strictObject({
	enabled: z.boolean(),
	/** Retired: quarters are always there and the edge distance is fixed. Kept so stored preferences still validate (and an
	 * older neod finds them); nothing in the web app reads them. */
	quarters: z.boolean(),
	edgeThreshold: z.number().int().min(4).max(32),
});
export type SnappingPrefs = z.infer<typeof SnappingPrefs>;

export const WallpaperChoice = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("preset"), id: WallpaperPresetId }),
	z.strictObject({
		kind: z.literal("custom"),
		hash: z.string().regex(WALLPAPER_HASH),
	}),
]);
export type WallpaperChoice = z.infer<typeof WallpaperChoice>;

export const Placement = z.strictObject({
	dock: z.array(AppRef).max(24),
	desktop: z
		.array(
			z.strictObject({
				ref: AppRef,
				col: z.number().int().min(0).max(1000),
				row: z.number().int().min(0).max(1000),
			}),
		)
		.max(64),
	drawer: z.strictObject({
		order: z.array(AppRef).max(512),
		folders: z
			.array(
				z.strictObject({
					id: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
					title: plainTitle(40),
					refs: z.array(AppRef).max(256),
				}),
			)
			.max(32),
	}),
});
export type Placement = z.infer<typeof Placement>;

/**
 * Where an app of the gateway starts (milestone AI): in a window of the desktop (the default) or in a real browser tab at its
 * own address. Some apps cannot run inside a frame (they read `window.top`); the tab is for them.
 */
export const OpenIn = z.enum(["window", "tab"]);
export type OpenIn = z.infer<typeof OpenIn>;

export const AppOverride = z.strictObject({
	title: plainTitle(60).optional(),
	icon: IconRef.optional(),
	hidden: z.boolean().optional(),
	/** Absent: `window`. Kept for service apps (`svc:`) and routed custom apps (`app:`); a link always opens in a tab. */
	openIn: OpenIn.optional(),
});
export type AppOverride = z.infer<typeof AppOverride>;

/** The Dock of a fresh desktop, in order. Refs of apps whose feature is off are skipped when the Dock is built. */
export const DEFAULT_DOCK_REFS: readonly AppRef[] = [
	"builtin:machines",
	"builtin:docker",
	"builtin:store",
	"builtin:terminal",
	"builtin:settings",
];

/**
 * The phone's dock (native UI spec 7.7): the apps the owner pinned (they keep their slots, first) and how many app slots it
 * has beside "All apps". The recents that fill the other slots are per device and do not live here. At most 9 pins, so with
 * 10 slots one still follows the recents.
 */
export const PHONE_DOCK_MIN_SLOTS = 3;
export const PHONE_DOCK_MAX_SLOTS = 10;
export const PhoneDockPrefs = z.strictObject({
	pins: z.array(AppRef).max(PHONE_DOCK_MAX_SLOTS - 1),
	slots: z.union([
		z.literal("auto"),
		z.number().int().min(PHONE_DOCK_MIN_SLOTS).max(PHONE_DOCK_MAX_SLOTS),
	]),
});
export type PhoneDockPrefs = z.infer<typeof PhoneDockPrefs>;

export const DATE_FORMS = ["auto", "dmy", "mdy", "iso"] as const;
export const TIME_FORMS = ["auto", "24h", "12h"] as const;

/**
 * How the panel writes a date and a time, on every device the owner signs in on. `auto` is what the browser writes. Only
 * what the panel shows: files, logs, names and what is sent to other systems keep their own forms.
 */
export const Regional = z.strictObject({
	/** 14 Dec 2026, Dec 14, 2026 or 2026-12-14. */
	date: z.enum(DATE_FORMS),
	time: z.enum(TIME_FORMS),
});
export type Regional = z.infer<typeof Regional>;

export const DEFAULT_DESKTOP_PREFS = {
	v: 1 as const,
	dock: {
		position: "bottom" as const,
		size: 52,
		magnification: { enabled: true, size: 72 },
		autoHide: false,
	},
	wallpaper: { kind: "preset" as const, id: "neo" as const },
	accent: "neo" as const,
	animations: "full" as const,
	snapping: { enabled: true, quarters: true, edgeThreshold: 8 },
	defaultView: "classic" as const,
	startApp: "home" as "last" | "home",
	placement: {
		dock: [...DEFAULT_DOCK_REFS] as AppRef[],
		desktop: [] as { ref: AppRef; col: number; row: number }[],
		drawer: {
			order: [] as AppRef[],
			folders: [] as { id: string; title: string; refs: AppRef[] }[],
		},
	},
	overrides: {} as Record<AppRef, AppOverride>,
	phoneDock: {
		pins: ["builtin:assistant"] as AppRef[],
		slots: "auto" as "auto" | number,
	},
	regional: { date: "auto", time: "auto" } as Regional,
};

/** Strict: an unknown key anywhere is an error. A missing field takes its default. */
export const DesktopPrefs = z.strictObject({
	v: z.literal(1).default(1),
	// Defaults are built per parse: a shared object would let one caller's edit change every later default.
	dock: DockPrefs.default(() => structuredClone(DEFAULT_DESKTOP_PREFS.dock)),
	wallpaper: WallpaperChoice.default(() =>
		structuredClone(DEFAULT_DESKTOP_PREFS.wallpaper),
	),
	accent: AccentId.default("neo"),
	/** `prefers-reduced-motion` always wins over `full`. */
	animations: z.enum(["full", "reduced", "off"]).default("full"),
	snapping: SnappingPrefs.default(() =>
		structuredClone(DEFAULT_DESKTOP_PREFS.snapping),
	),
	/**
	 * Retired with the classic layout: stored prefs still parse, nothing reads it any more (`startApp` replaced it).
	 * Kept in the schema so a row written before still validates.
	 */
	defaultView: DesktopView.default("classic"),
	/** What opens at `/`: Overview, or the app that was in use last ("Open at start"). */
	startApp: z.enum(["last", "home"]).default("home"),
	placement: Placement.default(() =>
		structuredClone(DEFAULT_DESKTOP_PREFS.placement),
	),
	overrides: z
		.record(AppRef, AppOverride)
		.refine((o) => Object.keys(o).length <= 256, {
			message: "At most 256 app overrides",
		})
		.default(() => structuredClone(DEFAULT_DESKTOP_PREFS.overrides)),
	/** The phone's dock; a row stored before it existed reads with the default. */
	phoneDock: PhoneDockPrefs.default(() =>
		structuredClone(DEFAULT_DESKTOP_PREFS.phoneDock),
	),
	/** How dates and times are written (Settings > Date, time & name); a row stored before it existed reads as automatic. */
	regional: Regional.default(() =>
		structuredClone(DEFAULT_DESKTOP_PREFS.regional),
	),
});
export type DesktopPrefs = z.infer<typeof DesktopPrefs>;

/** The preferences as `set` accepts them: whole object, at most 64 KB serialized. */
export const DesktopPrefsInput = DesktopPrefs.refine(
	(p) => JSON.stringify(p).length <= DESKTOP_PREFS_MAX_BYTES,
	{ message: "The preferences are too large" },
);

/** What `POST /desktop/wallpaper` answers. */
export const WallpaperUploadResult = z.strictObject({
	hash: z.string().regex(WALLPAPER_HASH),
});
export type WallpaperUploadResult = z.infer<typeof WallpaperUploadResult>;

/** A fresh, complete default object (callers may mutate their copy). */
export function defaultDesktopPrefs(): DesktopPrefs {
	return DesktopPrefs.parse({});
}
