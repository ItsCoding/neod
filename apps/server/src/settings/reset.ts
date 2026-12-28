// Settings > Advanced > Reset settings: what each area goes back to, what would change, and the writing of it.
//
// An area writes settings and nothing else: no data, account, key, password, sign-in method, backup, share, name or
// Cloudflare. A setting whose smaller value deletes stored history (deploy history, note versions, what Memory keeps) is not
// in any area. Every write is a row of the database, so that a reset happens in one transaction, whole or not at all.

import { createHash } from "node:crypto";
import {
	APP_LABELS,
	type AppId,
	type AutoUpdateDefaults,
	applyPreset,
	type ChangelogSchedule,
	clockWords,
	DEFAULT_AUTO_UPDATE,
	DEFAULT_CHANGELOG_SCHEDULE,
	DEFAULT_LAN_SETTINGS,
	DEFAULT_QUORUM,
	DEFAULT_SPEEDTEST_INTERVAL_MINUTES,
	DEFAULT_TERMINAL_SETTINGS,
	DEFAULT_VSCODE_SETTINGS,
	type DesktopPrefs,
	defaultDesktopPrefs,
	NOTIFICATION_EVENT_LABEL,
	NOTIFICATION_EVENTS,
	NOTIFICATION_OFF_AT_FIRST,
	type NotificationEvent,
	policyChanges,
	type Regional,
	type ResetAreaId,
	type ResetLine,
	type Weekday,
} from "@neo/shared";
import { mayReadSecrets } from "../access/enforce.js";
import { readPolicy, writePolicy } from "../access/policy.js";
import { policyRefusal } from "../access/save-check.js";
import { auditActor } from "../auth/audit.js";
import { AutoUpdateStore } from "../autoupdate/store.js";
import type { Context } from "../context.js";
import { readDesktopPrefs, writeDesktopPrefs } from "../desktop/prefs.js";
import { writeLanSettings } from "../lan/settings.js";
import { NotifyStore } from "../notify/store.js";
import {
	readTerminalSettings,
	writeTerminalSettings,
} from "../terminal/settings.js";
import { readVsCodeSettings, writeVsCodeSettings } from "../vscode/settings.js";
import { readActivityPrice, writeActivityPrice } from "./activity-price.js";

export interface Plan {
	lines: ResetLine[];
	/** A digest of the old values the lines do not spell out, so that a change of them is noticed. */
	seen?: string;
	/** Why it cannot be written from this request. */
	refusal?: string | null;
	/** Not ticked when the list opens, though the area usually is. */
	unticked?: boolean;
	/** Inside the reset's transaction. */
	write(): void;
	/** What runs in neod hears of it, once all is stored. */
	after?(): void;
}

interface Area {
	label: string;
	goesTo(regional: Regional): string;
	/** Ticked when the list opens. */
	ticked: boolean;
	/**
	 * The apps the area's settings belong to, one of which has to be full on this network, as on their own pages: a reset
	 * is no way round that. None for what Settings itself or the desktop holds.
	 */
	apps?(ctx: Context): AppId[];
	/** Null where this server does not have what the area sets. */
	plan(ctx: Context, regional: Regional): Plan | null;
}

/** "Label: before → after", or nothing where the two are the same. */
const changed = (label: string, from: string, to: string): ResetLine[] =>
	from === to ? [] : [{ text: `${label}: ${from} → ${to}`, wider: false }];

const has = (ctx: Context, feature: string): boolean =>
	(ctx.deps.config.features as readonly string[]).includes(feature);

const onOff = (on: boolean) => (on ? "on" : "off");
const allowed = (on: boolean) => (on ? "allowed" : "not allowed");

/** Reads the preferences now and writes them with `patch`: several areas share the one row. */
function patchPrefs(
	ctx: Context,
	patch: (prefs: DesktopPrefs) => Partial<DesktopPrefs>,
): void {
	const prefs = readDesktopPrefs(ctx.deps.db);
	writeDesktopPrefs(
		ctx.deps.db,
		{ ...prefs, ...patch(prefs) },
		ctx.deps.clock(),
	);
}

// --- appearance and the dock -------------------------------------------------------------------------------------------

const START = { home: "the Overview", last: "the last app" } as const;

/** The look: a picture of the owner's own stays the wallpaper, since the desktop would delete it once unused. */
function appearance(prefs: DesktopPrefs): Partial<DesktopPrefs> {
	const d = defaultDesktopPrefs();
	return {
		accent: d.accent,
		animations: d.animations,
		wallpaper:
			prefs.wallpaper.kind === "custom" ? prefs.wallpaper : d.wallpaper,
		dock: d.dock,
		snapping: { ...d.snapping, quarters: prefs.snapping.quarters },
		startApp: d.startApp,
	};
}

function appearanceLines(prefs: DesktopPrefs): ResetLine[] {
	const next = { ...prefs, ...appearance(prefs) };
	const wallpaper = (p: DesktopPrefs) =>
		p.wallpaper.kind === "preset" ? p.wallpaper.id : "your picture";
	const a = prefs.dock;
	const b = next.dock;
	return [
		...changed("Accent colour", prefs.accent, next.accent),
		...changed("Animations", prefs.animations, next.animations),
		...changed("Wallpaper", wallpaper(prefs), wallpaper(next)),
		...changed("Dock position", a.position, b.position),
		...changed("Dock icon size", String(a.size), String(b.size)),
		...changed(
			"Dock magnification",
			onOff(a.magnification.enabled),
			onOff(b.magnification.enabled),
		),
		...changed(
			"Magnified icon size",
			String(a.magnification.size),
			String(b.magnification.size),
		),
		...changed("Hide the Dock by itself", onOff(a.autoHide), onOff(b.autoHide)),
		...changed(
			"Window snapping",
			onOff(prefs.snapping.enabled),
			onOff(next.snapping.enabled),
		),
		...changed(
			"Snapping distance",
			String(prefs.snapping.edgeThreshold),
			String(next.snapping.edgeThreshold),
		),
		...changed("Open at start", START[prefs.startApp], START[next.startApp]),
	];
}

/** The titles of the apps a new desktop pins. */
const PINNED_TITLES: Record<string, string> = {
	"builtin:machines": "Machines",
	"builtin:docker": "Docker",
	"builtin:store": "App Store",
	"builtin:terminal": "Terminal",
	"builtin:settings": "Settings",
	"builtin:assistant": "Assistant",
};

const pinned = (refs: readonly string[]) =>
	refs.length === 0 ? "none" : `${refs.length} pinned`;
const titles = (refs: readonly string[]) =>
	refs.map((ref) => PINNED_TITLES[ref] ?? ref).join(", ");

function dock(prefs: DesktopPrefs): Partial<DesktopPrefs> {
	const d = defaultDesktopPrefs();
	return {
		placement: { ...prefs.placement, dock: d.placement.dock },
		phoneDock: d.phoneDock,
	};
}

function dockLines(prefs: DesktopPrefs): ResetLine[] {
	const next = { ...prefs, ...dock(prefs) };
	const same = (a: unknown, b: unknown) =>
		JSON.stringify(a) === JSON.stringify(b);
	const slots = (s: "auto" | number) => (s === "auto" ? "automatic" : `${s}`);
	return [
		...(same(prefs.placement.dock, next.placement.dock)
			? []
			: changed(
					"Apps in the Dock",
					pinned(prefs.placement.dock),
					titles(next.placement.dock),
				)),
		...(same(prefs.phoneDock.pins, next.phoneDock.pins)
			? []
			: changed(
					"Apps pinned on the phone",
					pinned(prefs.phoneDock.pins),
					titles(next.phoneDock.pins),
				)),
		...changed(
			"Places on the phone's dock",
			slots(prefs.phoneDock.slots),
			slots(next.phoneDock.slots),
		),
	];
}

/** The Dock and the phone's pins: their lines say how many there are, not which. */
const pinsDigest = (prefs: DesktopPrefs): string =>
	createHash("sha256")
		.update(JSON.stringify([prefs.placement.dock, prefs.phoneDock.pins]))
		.digest("hex")
		.slice(0, 32);

/** Null without the desktop: the server then keeps no look for anybody. */
const prefsArea = (
	ctx: Context,
	lines: (prefs: DesktopPrefs) => ResetLine[],
	patch: (prefs: DesktopPrefs) => Partial<DesktopPrefs>,
	digest?: (prefs: DesktopPrefs) => string,
): Plan | null => {
	if (!has(ctx, "desktop")) return null;
	const prefs = readDesktopPrefs(ctx.deps.db);
	const shown = lines(prefs);
	return {
		lines: shown,
		...(digest && shown.length > 0 ? { seen: digest(prefs) } : {}),
		write: () => patchPrefs(ctx, patch),
	};
};

// --- date and time -----------------------------------------------------------------------------------------------------

const DATE_FORM = {
	auto: "Automatic",
	dmy: "14 Dec 2026",
	mdy: "Dec 14, 2026",
	iso: "2026-12-14",
} as const;
const TIME_FORM = {
	auto: "Automatic",
	"24h": "24-hour",
	"12h": "12-hour",
} as const;

// --- terminal ----------------------------------------------------------------------------------------------------------

function terminal(ctx: Context): Plan | null {
	if (!has(ctx, "terminal")) return null;
	const { db } = ctx.deps;
	const now = readTerminalSettings(db);
	const { templates: _kept, ...next } = DEFAULT_TERMINAL_SETTINGS;
	const vscode = has(ctx, "vscode") ? readVsCodeSettings(db) : null;
	const minutes = (n: number) => `${n} min`;
	return {
		lines: [
			...changed(
				"Detach idle sessions",
				onOff(now.autoDetach),
				onOff(next.autoDetach),
			),
			...changed(
				"Detach after",
				minutes(now.autoDetachMin),
				minutes(next.autoDetachMin),
			),
			...changed(
				"Scrollback lines",
				String(now.scrollbackLines),
				String(next.scrollbackLines),
			),
			...changed("Colour scheme", now.scheme, next.scheme),
			...changed("Font size", String(now.fontSize), String(next.fontSize)),
			...changed("Bell", onOff(now.bell), onOff(next.bell)),
			...(vscode
				? changed(
						"VS Code stops after being idle for",
						minutes(vscode.idleMinutes),
						minutes(DEFAULT_VSCODE_SETTINGS.idleMinutes),
					)
				: []),
		],
		write: () => {
			writeTerminalSettings(db, next, ctx.deps.clock());
			if (vscode)
				writeVsCodeSettings(db, DEFAULT_VSCODE_SETTINGS, ctx.deps.clock());
		},
	};
}

// --- automatic updates -------------------------------------------------------------------------------------------------

const MODE = {
	off: "off",
	notify: "only tell me",
	auto: "install by themselves",
} as const;
const SCOPE = {
	security: "security updates only",
	all: "all updates",
} as const;
const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function scheduleWords(
	{ everyDays, at, weekdays }: AutoUpdateDefaults["schedule"],
	regional: Regional,
): string {
	const every = everyDays === 1 ? "every day" : `every ${everyDays} days`;
	const days = weekdays
		? ` (${weekdays.map((d) => SHORT_DAYS[d]).join(", ")})`
		: "";
	return `${every}${days} at ${clockWords(at, regional)}`;
}

function updates(ctx: Context, regional: Regional): Plan | null {
	if (!has(ctx, "updates") || !ctx.services.autoUpdate) return null;
	const store = new AutoUpdateStore(ctx.deps.db, ctx.deps.clock);
	const now = store.defaults();
	// The backup before an update is a setting of backups: it stays.
	const next: AutoUpdateDefaults = {
		...structuredClone(DEFAULT_AUTO_UPDATE),
		stackBackup: now.stackBackup,
		vmBackup: now.vmBackup,
	};
	return {
		lines: [
			...changed("Automatic updates", MODE[now.mode], MODE[next.mode]),
			...changed(
				"Schedule",
				scheduleWords(now.schedule, regional),
				scheduleWords(next.schedule, regional),
			),
			...changed(
				"Time window",
				`${now.windowMinutes} min`,
				`${next.windowMinutes} min`,
			),
			...changed(
				"Restart after an update",
				allowed(now.allowRestart),
				allowed(next.allowRestart),
			),
			...changed(
				"Reboot after an update",
				allowed(now.allowReboot),
				allowed(next.allowReboot),
			),
			...changed(
				"Updates of the server",
				SCOPE[now.hostScope],
				SCOPE[next.hostScope],
			),
		],
		write: () => store.setDefaults(next),
	};
}

// --- the weekly changelog summary --------------------------------------------------------------------------------------

const DAY_NAMES: Record<Weekday, string> = {
	mon: "Mondays",
	tue: "Tuesdays",
	wed: "Wednesdays",
	thu: "Thursdays",
	fri: "Fridays",
	sat: "Saturdays",
	sun: "Sundays",
};

function changelogs(ctx: Context, regional: Regional): Plan | null {
	const service = ctx.services.maintenance?.changelogs;
	if (!has(ctx, "updates") || !service) return null;
	const now = service.schedule.get();
	const next = DEFAULT_CHANGELOG_SCHEDULE;
	const words = (s: ChangelogSchedule) =>
		s.enabled
			? `${DAY_NAMES[s.weekday]} at ${clockWords(s.time, regional)}`
			: "off";
	const switchesOn = !now.enabled && next.enabled;
	const cost = switchesOn ? " (it uses the Assistant's model)" : "";
	return {
		// somebody who switched it off does not get it back by leaving the ticks as they are
		unticked: switchesOn,
		lines: changed("Weekly changelog summary", words(now), words(next)).map(
			(line) => ({ ...line, text: `${line.text}${cost}` }),
		),
		write: () => {
			service.schedule.set(next);
		},
	};
}

// --- activity ----------------------------------------------------------------------------------------------------------

function price(ctx: Context): Plan | null {
	if (!has(ctx, "activity")) return null;
	const now = readActivityPrice(ctx.deps.db);
	return {
		lines: changed(
			"Electricity price",
			now ? `${now.perKwh} ${now.currency} per kWh` : "not set",
			"not set",
		),
		write: () => {
			writeActivityPrice(ctx.deps.db, null, ctx.deps.clock());
		},
	};
}

function interval(minutes: number | null): string {
	if (minutes === null) return "off";
	const [n, unit] =
		minutes % 1440 === 0
			? [minutes / 1440, "day"]
			: minutes % 60 === 0
				? [minutes / 60, "hour"]
				: [minutes, "minute"];
	return n === 1 ? `every ${unit}` : `every ${n} ${unit}s`;
}

const sweep = (minutes: number) => interval(minutes === 0 ? null : minutes);

function networkChecks(ctx: Context): Plan | null {
	const { connectivity, speedtest, lan } = ctx.services;
	if (!has(ctx, "activity") || (!connectivity && !speedtest && !lan))
		return null;
	const quorum = connectivity?.targets.settings().quorum;
	const speed = speedtest?.service.settings().intervalMinutes;
	const devices = lan?.service.settings();
	return {
		lines: [
			...(quorum === undefined
				? []
				: changed(
						"Internet checks that must answer to count as online",
						String(quorum),
						String(DEFAULT_QUORUM),
					)),
			...(speed === undefined
				? []
				: changed(
						"Speed test",
						interval(speed),
						interval(DEFAULT_SPEEDTEST_INTERVAL_MINUTES),
					)),
			...(devices
				? [
						...changed(
							"Look for devices on the network",
							sweep(devices.sweepMinutes),
							sweep(DEFAULT_LAN_SETTINGS.sweepMinutes),
						),
						...changed(
							"Alerts for private device addresses",
							onOff(!devices.mutePrivate),
							onOff(!DEFAULT_LAN_SETTINGS.mutePrivate),
						),
					]
				: []),
		],
		write: () => {
			connectivity?.targets.setSettings({ quorum: DEFAULT_QUORUM });
			speedtest?.service.setSettings({
				intervalMinutes: DEFAULT_SPEEDTEST_INTERVAL_MINUTES,
			});
			if (lan)
				writeLanSettings(ctx.deps.db, DEFAULT_LAN_SETTINGS, ctx.deps.clock());
		},
		after: () => {
			connectivity?.service.changed();
			// stores what is stored, sets its timer by it, and sweeps at once where the sweep was off
			lan?.service.setSettings(DEFAULT_LAN_SETTINGS, devices);
		},
	};
}

// --- notifications -----------------------------------------------------------------------------------------------------

function notifications(ctx: Context): Plan {
	const store = new NotifyStore(ctx.deps.db, ctx.deps.clock);
	const events = store.events();
	const atFirst = (event: NotificationEvent) =>
		!NOTIFICATION_OFF_AT_FIRST.includes(event);
	const other = NOTIFICATION_EVENTS.filter(
		(event) => events[event] !== atFirst(event),
	);
	const word = (on: boolean) => (on ? "on" : "off");
	return {
		lines: other.flatMap((event) =>
			changed(
				NOTIFICATION_EVENT_LABEL[event].title,
				word(events[event]),
				word(atFirst(event)),
			),
		),
		write: () => {
			for (const event of other) store.setEvent(event, atFirst(event));
		},
	};
}

// --- access by network -------------------------------------------------------------------------------------------------

function access(ctx: Context): Plan {
	const { db } = ctx.deps;
	const stored = readPolicy(db);
	const next = applyPreset(stored, "home-tailscale");
	const lines = policyChanges(stored, next);
	return {
		lines,
		refusal: lines.length > 0 ? policyRefusal(ctx, next, stored) : null,
		write: () =>
			writePolicy(
				db,
				next,
				auditActor(ctx).actor ?? "owner",
				ctx.deps.clock(),
				{ ip: ctx.ip, base: stored },
			),
		after: () => ctx.services.access?.reloadPolicy(),
	};
}

export const RESET_AREAS: Record<ResetAreaId, Area> = {
	appearance: {
		label: "Appearance",
		goesTo: () =>
			"The look of a new desktop. Your own wallpaper picture, your app names and the light or dark theme stay.",
		ticked: true,
		plan: (ctx) => prefsArea(ctx, appearanceLines, appearance),
	},
	dock: {
		label: "Pinned apps",
		goesTo: () =>
			"The apps a new desktop pins in the Dock and on the phone. Desktop icons and folders stay.",
		ticked: true,
		plan: (ctx) => prefsArea(ctx, dockLines, dock, pinsDigest),
	},
	datetime: {
		label: "Date format",
		goesTo: () => "Automatic: dates and times as your browser writes them.",
		ticked: true,
		// without the desktop the form is kept by each browser for itself (the Date format card)
		plan: (ctx, regional) =>
			has(ctx, "desktop")
				? {
						lines: [
							...changed("Date", DATE_FORM[regional.date], DATE_FORM.auto),
							...changed("Time", TIME_FORM[regional.time], TIME_FORM.auto),
						],
						write: () =>
							patchPrefs(ctx, () => ({
								regional: defaultDesktopPrefs().regional,
							})),
					}
				: null,
	},
	terminal: {
		label: "Terminal and VS Code",
		goesTo: () =>
			"The terminal's own defaults and VS Code's idle time. Quick starts and saved servers stay.",
		ticked: true,
		// VS Code's idle time is the shells' alone; the terminal's preferences are either terminal's
		apps: (ctx) =>
			has(ctx, "vscode") ? ["shells"] : ["shells", "hostTerminal"],
		plan: terminal,
	},
	updates: {
		label: "Automatic updates",
		goesTo: (regional) =>
			`Every 7 days at ${clockWords("04:00", regional)}, only telling you. What single items are set to and the backup before an update stay.`,
		ticked: true,
		plan: updates,
	},
	changelogs: {
		label: "Weekly changelog summary",
		goesTo: (regional) =>
			`On, Sundays at ${clockWords("06:00", regional)}. The reports stay.`,
		ticked: true,
		plan: changelogs,
	},
	price: {
		label: "Electricity price",
		goesTo: () => "No price. The measured energy stays.",
		ticked: true,
		plan: price,
	},
	"network-checks": {
		label: "Network checks",
		goesTo: () =>
			"How often neod tests and looks around. Your list of checks, the devices and the history stay.",
		ticked: true,
		apps: () => ["network"],
		plan: networkChecks,
	},
	notifications: {
		label: "Alerts",
		goesTo: () => "Every alert on. The mail server and your devices stay.",
		ticked: true,
		plan: notifications,
	},
	access: {
		label: "Access by network",
		goesTo: () =>
			"The recommended table, Home + Tailscale. The sign-in rule of your home network and the extra LAN ranges stay.",
		ticked: false,
		plan: access,
	},
};

/**
 * What a reset of the area would do for this request. Where the area's own app is not full on its network nothing of its
 * settings is told and nothing is written.
 */
export function planArea(
	ctx: Context,
	id: ResetAreaId,
	regional: Regional,
): Plan | null {
	const area = RESET_AREAS[id];
	const plan = area.plan(ctx, regional);
	const apps = area.apps?.(ctx);
	if (!plan || !apps || apps.some((app) => mayReadSecrets(ctx, app)))
		return plan;
	return {
		lines: [],
		refusal: `Needs full access to ${APP_LABELS[apps[0] as AppId]} on this network.`,
		write: () => {},
	};
}
