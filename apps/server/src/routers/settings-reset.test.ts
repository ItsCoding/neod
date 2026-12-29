// Settings > Advanced > Reset settings, against the real app on the mock host: what each area goes back to, what a reset
// never touches, the checks before it, and that it happens whole or not at all.

import { createHost, createMockHelperHandle } from "@neo/host";
import {
	AutoUpdateDefaults,
	ChangelogSchedule,
	CONFIRM_MESSAGE,
	ConnectivitySettings,
	DEFAULT_AUTO_UPDATE,
	DEFAULT_CHANGELOG_SCHEDULE,
	DEFAULT_LAN_SETTINGS,
	DEFAULT_TERMINAL_SETTINGS,
	DEFAULT_VSCODE_SETTINGS,
	DesktopPrefs,
	defaultDesktopPrefs,
	type FeatureId,
	LanSettings,
	lockedOutMessage,
	NOTIFICATION_EVENTS,
	type Policy,
	PRESET,
	type ResetArea,
	type ResetAreaId,
	type ResetPreview,
	type SignInRule,
	SpeedtestSettings,
	TerminalSettings,
	VsCodeSettings,
} from "@neo/shared";
import { desc, eq } from "drizzle-orm";
import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { knownDevice, sessionCookieOf, sessionOn } from "../../test/signin.js";
import { readPolicy, writePolicy } from "../access/policy.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { AutoUpdateStore } from "../autoupdate/store.js";
import { readSchedule, writeSchedule } from "../changelogs/schedule.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, setting } from "../db/schema.js";
import { readDesktopPrefs, writeDesktopPrefs } from "../desktop/prefs.js";
import { LanService } from "../lan/service.js";
import { readLanSettings, writeLanSettings } from "../lan/settings.js";
import { NotifyStore } from "../notify/store.js";
import {
	readActivityPrice,
	writeActivityPrice,
} from "../settings/activity-price.js";
import {
	readDockerRetention,
	writeDockerRetention,
} from "../settings/docker-retention.js";
import { SpeedtestStore } from "../speedtest/store.js";
import {
	changeQuickStarts,
	readTerminalSettings,
	writeTerminalSettings,
} from "../terminal/settings.js";
import { readVsCodeSettings, writeVsCodeSettings } from "../vscode/settings.js";
import { appRouter } from "./index.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const FEATURES: FeatureId[] = [
	"home",
	"desktop",
	"terminal",
	"vscode",
	"docker",
	"updates",
	"activity",
];

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(features: FeatureId[] = FEATURES) {
	const db = openDb(":memory:");
	runMigrations(db);
	const clock = { t: T0 };
	const auth = createAuth(db, { now: () => clock.t });
	const helper = createMockHelperHandle({ now: () => clock.t });
	const app = await createApp({
		db,
		auth,
		host: { ...createHost({ NEO_HOST: "mock" }), helper },
		clock: () => clock.t,
		config: {
			origins: [ORIGIN],
			features,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
	const csrf = login.json().result.data.csrfToken as string;
	return { app, db, cookie, csrf, clock };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

/** A request as the LAN's browser, or from `ip`. */
const mutate = (c: Ctx, path: string, body: unknown, ip?: string) =>
	c.app.inject({
		method: "POST",
		url: `/trpc/${path}`,
		headers: {
			origin: ORIGIN,
			cookie: c.cookie,
			"x-neo-csrf": c.csrf,
			"content-type": "application/json",
		},
		payload: JSON.stringify(body),
		...(ip ? { remoteAddress: ip } : {}),
	});

async function preview(c: Ctx, ip?: string): Promise<ResetPreview> {
	const answer = await c.app.inject({
		method: "GET",
		url: "/trpc/settings.reset.preview",
		headers: { cookie: c.cookie },
		...(ip ? { remoteAddress: ip } : {}),
	});
	expect(answer.statusCode).toBe(200);
	return answer.json().result.data;
}

const areaOf = (view: ResetPreview, id: ResetAreaId) =>
	view.areas.find((a) => a.id === id) as ResetArea;
const textsOf = (view: ResetPreview, id: ResetAreaId) =>
	areaOf(view, id).lines.map((line) => line.text);

const confirm = async (c: Ctx, ip?: string) => {
	const answer = await mutate(c, "auth.confirm", { password: PASSWORD }, ip);
	expect(answer.statusCode).toBe(200);
};

/** What the page sends: the ticked areas, their lines as it showed them and what stands behind them. */
const bodyOf = (view: ResetPreview, areas: ResetAreaId[]) => {
	const picked = view.areas.filter((a) => areas.includes(a.id));
	const seen = picked.flatMap((a) => (a.seen ? [a.seen] : []));
	return {
		areas,
		shown: picked.flatMap((a) => a.lines.map((line) => line.text)),
		...(seen.length ? { seen } : {}),
	};
};

async function reset(c: Ctx, areas: ResetAreaId[], view?: ResetPreview) {
	const shown = view ?? (await preview(c));
	await confirm(c);
	return mutate(c, "settings.reset.run", bodyOf(shown, areas));
}

const settingsOf = (c: Ctx) =>
	Object.fromEntries(
		c.db
			.select()
			.from(setting)
			.all()
			.map((row) => [row.key, row.value]),
	);

const resetAudit = (c: Ctx) =>
	c.db
		.select()
		.from(audit)
		.where(eq(audit.action, "settings.reset"))
		.orderBy(desc(audit.id))
		.all();

/** Every area away from its defaults, beside things a reset must leave alone. */
function change(c: Ctx) {
	const { db } = c;
	const prefs = defaultDesktopPrefs();
	writeDesktopPrefs(
		db,
		{
			...prefs,
			accent: "teal",
			animations: "off",
			startApp: "last",
			dock: { ...prefs.dock, position: "left", size: 64 },
			wallpaper: { kind: "custom", hash: "a".repeat(64) },
			placement: {
				dock: ["builtin:notes"],
				desktop: [{ ref: "builtin:files", col: 1, row: 1 }],
				drawer: {
					order: ["builtin:files"],
					folders: [{ id: "f1", title: "Work", refs: ["builtin:docker"] }],
				},
			},
			overrides: { "builtin:docker": { title: "Containers" } },
			phoneDock: { pins: [], slots: 5 },
			regional: { date: "iso", time: "12h" },
		},
		T0,
	);
	writeTerminalSettings(
		db,
		{ scrollbackLines: 20_000, fontSize: 18, bell: true },
		T0,
	);
	changeQuickStarts(
		db,
		{
			add: { id: "q1", name: "Logs", target: "host", command: "journalctl -f" },
		},
		T0,
	);
	writeVsCodeSettings(db, { idleMinutes: 240 }, T0);
	new AutoUpdateStore(db, () => T0).setDefaults({
		...DEFAULT_AUTO_UPDATE,
		mode: "auto",
		allowReboot: true,
		schedule: { everyDays: 1, at: "23:30" },
		stackBackup: { enabled: false, mounts: "stack-backup-selection" },
	});
	writeSchedule(
		db,
		{ enabled: false, weekday: "mon", time: "08:00" },
		T0,
		"UTC",
	);
	writeActivityPrice(db, { perKwh: 0.3, currency: "EUR" }, T0);
	new SpeedtestStore(db, () => T0).setSettings({ intervalMinutes: null });
	writeLanSettings(db, { sweepMinutes: 0, mutePrivate: true }, T0);
	db.insert(setting)
		.values({
			key: "connectivity.settings",
			value: { quorum: 4 },
			updatedAt: T0,
		})
		.onConflictDoUpdate({
			target: setting.key,
			set: { value: { quorum: 4 } },
		})
		.run();
	new NotifyStore(db, () => T0).setEvent("backup.failed", false);
	new NotifyStore(db, () => T0).setEvent("drop.downloaded", true);
	writeDockerRetention(
		db,
		{ deployCount: 200, deployDays: 365, revisionsKept: 100 },
		T0,
	);
	writePolicy(db, homeOnly(), "owner", T0);
}

/** Everything hidden but on the LAN, with an own LAN sign-in rule and an extra range. */
function homeOnly(): Policy {
	const next = structuredClone(PRESET);
	for (const cells of Object.values(next.levels)) {
		cells.tailscale = "hidden";
		cells.internet = "hidden";
	}
	next.signin.tailscale.allowed = false;
	next.signin.lan.maxHours = 24;
	next.extraLan = ["10.9.0.0/16"];
	return next;
}

const ALL_BUT_ACCESS: ResetAreaId[] = [
	"appearance",
	"dock",
	"datetime",
	"terminal",
	"updates",
	"changelogs",
	"price",
	"network-checks",
	"notifications",
];

describe("the preview", () => {
	test("lists the areas with everything ticked but Access by network", async () => {
		const c = await setup();
		const view = await preview(c);
		expect(view.areas.map((a) => [a.id, a.ticked])).toEqual([
			...ALL_BUT_ACCESS.map((id) => [id, true]),
			["access", false],
		]);
		for (const area of view.areas) {
			expect(area.goesTo.length, area.id).toBeGreaterThan(5);
			expect(area.refusal, area.id).toBeNull();
		}
	});

	test("does not tick the weekly summary where it is off: a reset would switch on what costs money", async () => {
		const c = await setup();
		const weekly = async () => areaOf(await preview(c), "changelogs");
		const off = { ...DEFAULT_CHANGELOG_SCHEDULE, enabled: false };
		writeSchedule(c.db, off, T0, "UTC");
		expect(await weekly()).toMatchObject({ ticked: false });
		expect((await weekly()).lines).toHaveLength(1);
		writeSchedule(
			c.db,
			{ ...DEFAULT_CHANGELOG_SCHEDULE, time: "09:00" },
			T0,
			"UTC",
		);
		expect(await weekly()).toMatchObject({ ticked: true });
	});

	test("changes nothing where all is at its defaults", async () => {
		const c = await setup();
		for (const area of (await preview(c)).areas)
			expect(area.lines, area.id).toEqual([]);
	});

	test("says nothing of the look and the date format without the desktop: the browser keeps them then", async () => {
		const c = await setup(["home", "settings"]);
		const ids = (await preview(c)).areas.map((a) => a.id);
		for (const id of ["appearance", "dock", "datetime"])
			expect(ids).not.toContain(id);
		expect(ids).toContain("notifications");
	});

	test("leaves out the areas of features that are off", async () => {
		const c = await setup(["home", "desktop"]);
		expect((await preview(c)).areas.map((a) => a.id)).toEqual([
			"appearance",
			"dock",
			"datetime",
			"notifications",
			"access",
		]);
	});

	test("says old → new, with times in the owner's form", async () => {
		const c = await setup();
		change(c);
		const view = await preview(c);
		expect(textsOf(view, "appearance")).toEqual([
			"Accent colour: teal → neo",
			"Animations: off → full",
			"Dock position: left → bottom",
			"Dock icon size: 64 → 52",
			"Open at start: the last app → the Overview",
		]);
		expect(textsOf(view, "dock")).toEqual([
			"Apps in the Dock: 1 pinned → Machines, Docker, App Store, Terminal, Settings",
			"Apps pinned on the phone: none → Assistant",
			"Places on the phone's dock: 5 → automatic",
		]);
		expect(textsOf(view, "datetime")).toEqual([
			"Date: 2026-12-14 → Automatic",
			"Time: 12-hour → Automatic",
		]);
		expect(textsOf(view, "terminal")).toEqual([
			"Scrollback lines: 20000 → 5000",
			"Font size: 18 → 14",
			"Bell: on → off",
			"VS Code stops after being idle for: 240 min → 30 min",
		]);
		expect(textsOf(view, "updates")).toEqual([
			"Automatic updates: install by themselves → only tell me",
			"Schedule: every day at 11:30 PM → every 7 days at 4:00 AM",
			"Reboot after an update: allowed → not allowed",
		]);
		expect(textsOf(view, "changelogs")).toEqual([
			"Weekly changelog summary: off → Sundays at 6:00 AM (it uses the Assistant's model)",
		]);
		expect(textsOf(view, "price")).toEqual([
			"Electricity price: 0.3 EUR per kWh → not set",
		]);
		expect(textsOf(view, "network-checks")).toEqual([
			"Internet checks that must answer to count as online: 4 → 2",
			"Speed test: off → every 6 hours",
			"Look for devices on the network: off → every 5 minutes",
			"Alerts for private device addresses: off → on",
		]);
		expect(textsOf(view, "notifications")).toEqual([
			"A backup failed: off → on",
			"When something is downloaded: on → off",
		]);
		const access = areaOf(view, "access");
		expect(access.lines).toContainEqual({
			text: "May sign in from Tailscale: off → on",
			wider: true,
		});
		expect(access.lines).toContainEqual({
			text: "Files from Tailscale: Hidden → Full",
			wider: true,
		});
		expect(access.lines.map((l) => l.text).join()).not.toContain("LAN range");
		expect(access.refusal).toBeNull();
	});
});

describe("a reset", () => {
	test("puts the ticked areas back and leaves the rest alone", async () => {
		const c = await setup();
		change(c);
		const before = settingsOf(c);
		const told = vi.spyOn(LanService.prototype, "setSettings");
		const answer = await reset(c, ALL_BUT_ACCESS);
		expect(answer.statusCode).toBe(200);
		// the running sweep hears what was before, and starts at once where it was off
		expect(told).toHaveBeenCalledWith(DEFAULT_LAN_SETTINGS, {
			sweepMinutes: 0,
			mutePrivate: true,
		});
		told.mockRestore();
		const { db } = c;
		const defaults = defaultDesktopPrefs();
		const prefs = readDesktopPrefs(db);
		expect(prefs).toEqual({
			...defaults,
			// kept: the owner's picture, the desktop's icons and folders, app names
			wallpaper: { kind: "custom", hash: "a".repeat(64) },
			placement: {
				...defaults.placement,
				desktop: [{ ref: "builtin:files", col: 1, row: 1 }],
				drawer: {
					order: ["builtin:files"],
					folders: [{ id: "f1", title: "Work", refs: ["builtin:docker"] }],
				},
			},
			overrides: { "builtin:docker": { title: "Containers" } },
		});
		expect(readTerminalSettings(db)).toEqual({
			...DEFAULT_TERMINAL_SETTINGS,
			templates: [
				{ id: "q1", name: "Logs", target: "host", command: "journalctl -f" },
			],
		});
		expect(readVsCodeSettings(db).idleMinutes).toBe(30);
		expect(new AutoUpdateStore(db, () => T0).defaults()).toEqual({
			...DEFAULT_AUTO_UPDATE,
			// the backup before an update is a backup setting
			stackBackup: { enabled: false, mounts: "stack-backup-selection" },
		});
		expect(readSchedule(db)).toEqual(DEFAULT_CHANGELOG_SCHEDULE);
		expect(readActivityPrice(db)).toBeNull();
		expect(new SpeedtestStore(db, () => T0).settings()).toEqual({
			intervalMinutes: 360,
		});
		expect(readLanSettings(db)).toEqual({
			sweepMinutes: 5,
			mutePrivate: false,
		});
		expect(settingsOf(c)["connectivity.settings"]).toEqual({ quorum: 2 });
		const events = new NotifyStore(db, () => T0).events();
		// each as a new neod has it: the message about downloads is off until it is asked for
		for (const event of NOTIFICATION_EVENTS)
			expect(events[event], event).toBe(event !== "drop.downloaded");
		// not ticked, and not an area at all
		expect(readPolicy(db)).toEqual(homeOnly());
		expect(readDockerRetention(db).revisionsKept).toBe(100);
		expect(settingsOf(c)["access.policy"]).toEqual(before["access.policy"]);
		// nothing is left to change
		for (const area of (await preview(c)).areas)
			if (area.id !== "access") expect(area.lines, area.id).toEqual([]);
	});

	test("touches only the settings of the areas, whatever else is stored", async () => {
		const c = await setup();
		change(c);
		const others = [
			"cloudflare",
			"nas",
			"storage",
			"gateway",
			"backup.defaults",
			"backups.items.defaults",
			"backups.docker",
			"notify.smtp",
			"assistant.settings",
			"memory.keep",
			"notes.versions",
			"drop.settings",
		];
		for (const key of others)
			c.db
				.insert(setting)
				.values({ key, value: { canary: key }, updatedAt: T0 })
				.onConflictDoUpdate({
					target: setting.key,
					set: { value: { canary: key } },
				})
				.run();
		const view = await preview(c);
		expect(
			(await reset(c, [...ALL_BUT_ACCESS, "access"], view)).statusCode,
		).toBe(200);
		for (const key of others)
			expect(settingsOf(c)[key], key).toEqual({ canary: key });
	});

	test("is audited, with what changed", async () => {
		const c = await setup();
		change(c);
		expect((await reset(c, ["price", "datetime"])).statusCode).toBe(200);
		const [row, more] = resetAudit(c);
		expect(more).toBeUndefined();
		expect(row).toMatchObject({ target: "datetime, price" });
		expect(row?.detail).toEqual({
			changes: [
				"Date: 2026-12-14 → Automatic",
				"Time: 12-hour → Automatic",
				"Electricity price: 0.3 EUR per kWh → not set",
			],
		});
	});

	test("asks for the password, and leaves all as it was without it", async () => {
		const c = await setup();
		change(c);
		const view = await preview(c);
		const before = settingsOf(c);
		const answer = await mutate(
			c,
			"settings.reset.run",
			bodyOf(view, ["price"]),
		);
		expect(answer.statusCode).toBe(403);
		expect(answer.body).toContain(CONFIRM_MESSAGE);
		expect(settingsOf(c)).toEqual(before);
	});

	test("is refused when what was shown is not what it would change now", async () => {
		const c = await setup();
		change(c);
		const view = await preview(c);
		writeActivityPrice(c.db, { perKwh: 9, currency: "EUR" }, T0);
		const before = settingsOf(c);
		const answer = await reset(c, ["price"], view);
		expect(answer.statusCode).toBe(409);
		expect(settingsOf(c)).toEqual(before);
		// the password given was for the old list: it is used up
		const again = await mutate(
			c,
			"settings.reset.run",
			bodyOf(await preview(c), ["price"]),
		);
		expect(again.statusCode).toBe(403);
	});

	test.each(["dock", "phone"] as const)(
		"is refused when another app was pinned in the %s meanwhile, though the count is the same",
		async (where) => {
			const c = await setup();
			const pin = (ref: "builtin:notes" | "builtin:files") => {
				const prefs = defaultDesktopPrefs();
				writeDesktopPrefs(
					c.db,
					where === "dock"
						? { ...prefs, placement: { ...prefs.placement, dock: [ref] } }
						: { ...prefs, phoneDock: { ...prefs.phoneDock, pins: [ref] } },
					T0,
				);
			};
			pin("builtin:notes");
			const view = await preview(c);
			pin("builtin:files");
			// the words are the same: only the pins themselves differ
			expect(areaOf(await preview(c), "dock").lines).toEqual(
				areaOf(view, "dock").lines,
			);
			const before = settingsOf(c);
			const answer = await reset(c, ["dock"], view);
			expect(answer.statusCode).toBe(409);
			expect(answer.body).toContain("The pinned apps changed meanwhile");
			expect(settingsOf(c)).toEqual(before);
			expect((await reset(c, ["dock"])).statusCode).toBe(200);
		},
	);

	test("is refused when there is nothing to change, without asking", async () => {
		const c = await setup();
		const answer = await mutate(c, "settings.reset.run", {
			areas: ["price"],
			shown: [],
		});
		expect(answer.statusCode).toBe(400);
		expect(answer.body).toContain("Nothing");
	});

	test("refuses an area of a feature that is off", async () => {
		const c = await setup(["home", "desktop"]);
		const answer = await mutate(c, "settings.reset.run", {
			areas: ["price"],
			shown: [],
		});
		expect(answer.statusCode).toBe(400);
	});

	test("is a success once it is stored, also when what runs in neod fails to hear of it", async () => {
		const c = await setup();
		change(c);
		const view = await preview(c);
		// the first write of the sweep's row is the reset's own; the one after it, telling the running sweep, fails
		c.db.$client.exec(`CREATE TEMP TABLE told (n);
			CREATE TEMP TRIGGER once BEFORE UPDATE ON setting WHEN NEW.key = 'lan.settings' AND (SELECT count(*) FROM told) > 0
				BEGIN SELECT RAISE(ABORT, 'disk full'); END;
			CREATE TEMP TRIGGER count AFTER UPDATE ON setting WHEN NEW.key = 'lan.settings' BEGIN INSERT INTO told VALUES (1); END`);
		const answer = await reset(c, ["network-checks"], view);
		expect(answer.statusCode, answer.body).toBe(200);
		expect(readLanSettings(c.db)).toEqual(DEFAULT_LAN_SETTINGS);
		expect(resetAudit(c)).toHaveLength(1);
	});

	test("happens whole or not at all", async () => {
		const c = await setup();
		change(c);
		const view = await preview(c);
		const before = settingsOf(c);
		// the last area of the list cannot be written
		c.db.$client.exec(
			"CREATE TRIGGER full BEFORE UPDATE ON setting WHEN NEW.key = 'access.policy' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		const answer = await reset(c, [...ALL_BUT_ACCESS, "access"], view);
		expect(answer.statusCode).toBe(500);
		expect(settingsOf(c)).toEqual(before);
		expect(resetAudit(c)).toEqual([]);
	});
});

/** The paths of a schema's fields ("dock.magnification.size"); a list, a record and a choice of shapes are one field. */
function fields(schema: unknown, at = ""): string[] {
	const inner = schema as { unwrap?: () => unknown };
	if (schema instanceof z.ZodDefault || schema instanceof z.ZodOptional)
		return fields(inner.unwrap?.(), at);
	if (!(schema instanceof z.ZodObject)) return [at];
	return Object.entries(schema.shape).flatMap(([key, value]) =>
		fields(value, at ? `${at}.${key}` : key),
	);
}

/** A copy of `value` with `to` at the path. */
function withField<T extends object>(value: T, path: string, to: unknown): T {
	const copy = structuredClone(value);
	const keys = path.split(".");
	const last = keys.pop() as string;
	let into = copy as Record<string, unknown>;
	for (const key of keys) into = into[key] as Record<string, unknown>;
	into[last] = to;
	return copy;
}

/**
 * One object a reset writes: every field of it is either stored as something else and must then have a line, or stays by
 * intent. A field nobody has said either about fails here.
 */
interface Written {
	area: ResetAreaId;
	all: string[];
	other: Record<string, unknown>;
	kept: string[];
	store(c: Ctx, path: string, value: unknown): void;
}

const prefsStore = (c: Ctx, path: string, value: unknown) =>
	writeDesktopPrefs(c.db, withField(defaultDesktopPrefs(), path, value), T0);
const prefsFields = fields(DesktopPrefs);
/** The preferences whose area is `area`; the rest of them are another area's or are kept. */
const prefsOf = (
	area: ResetAreaId,
	other: Record<string, unknown>,
	kept: string[] = [],
): Written => ({ area, all: [], other, kept, store: prefsStore });
const PREFS: Written[] = [
	prefsOf("appearance", {
		accent: "teal",
		animations: "off",
		wallpaper: { kind: "preset", id: "dusk" },
		"dock.position": "left",
		"dock.size": 64,
		"dock.magnification.enabled": false,
		"dock.magnification.size": 96,
		"dock.autoHide": true,
		"snapping.enabled": false,
		"snapping.edgeThreshold": 16,
		startApp: "last",
	}),
	prefsOf("dock", {
		"placement.dock": ["builtin:notes"],
		"phoneDock.pins": ["builtin:notes"],
		"phoneDock.slots": 5,
	}),
	prefsOf("datetime", { "regional.date": "iso", "regional.time": "12h" }),
];
/** The preferences no reset writes: the version, a retired field and what the owner arranged. */
const PREFS_KEPT = [
	"v",
	"defaultView",
	"snapping.quarters",
	"placement.desktop",
	"placement.drawer.order",
	"placement.drawer.folders",
	"overrides",
];

const settingRow = (c: Ctx, key: string, value: unknown) =>
	c.db
		.insert(setting)
		.values({ key, value, updatedAt: T0 })
		.onConflictDoUpdate({ target: setting.key, set: { value } })
		.run();

const OTHERS: Written[] = [
	{
		area: "terminal",
		all: fields(TerminalSettings),
		kept: ["templates"],
		other: {
			autoDetach: true,
			autoDetachMin: 31,
			scrollbackLines: 6000,
			scheme: "neo-dark",
			fontSize: 18,
			bell: true,
		},
		store: (c, path, value) =>
			writeTerminalSettings(
				c.db,
				withField(
					(({ templates: _, ...rest }) => rest)(DEFAULT_TERMINAL_SETTINGS),
					path,
					value,
				),
				T0,
			),
	},
	{
		area: "terminal",
		all: fields(VsCodeSettings),
		kept: [],
		other: { idleMinutes: 240 },
		store: (c, path, value) =>
			writeVsCodeSettings(
				c.db,
				withField(DEFAULT_VSCODE_SETTINGS, path, value),
				T0,
			),
	},
	{
		area: "updates",
		all: fields(AutoUpdateDefaults),
		kept: ["stackBackup.enabled", "stackBackup.mounts", "vmBackup.enabled"],
		other: {
			mode: "auto",
			"schedule.everyDays": 1,
			"schedule.at": "23:30",
			"schedule.weekdays": [1],
			windowMinutes: 60,
			allowRestart: true,
			allowReboot: true,
			hostScope: "all",
		},
		store: (c, path, value) =>
			new AutoUpdateStore(c.db, () => T0).setDefaults(
				withField(DEFAULT_AUTO_UPDATE, path, value),
			),
	},
	{
		area: "changelogs",
		all: fields(ChangelogSchedule),
		kept: [],
		other: { enabled: false, weekday: "mon", time: "08:00" },
		store: (c, path, value) =>
			writeSchedule(
				c.db,
				withField(DEFAULT_CHANGELOG_SCHEDULE, path, value),
				T0,
				"UTC",
			),
	},
	{
		area: "network-checks",
		all: fields(LanSettings),
		kept: [],
		other: { sweepMinutes: 0, mutePrivate: true },
		store: (c, path, value) =>
			writeLanSettings(c.db, withField(DEFAULT_LAN_SETTINGS, path, value), T0),
	},
	{
		area: "network-checks",
		all: fields(ConnectivitySettings),
		kept: [],
		other: { quorum: 4 },
		store: (c, path, value) =>
			settingRow(c, "connectivity.settings", { [path]: value }),
	},
	{
		area: "network-checks",
		all: fields(SpeedtestSettings),
		kept: [],
		other: { intervalMinutes: null },
		store: (c, path, value) =>
			new SpeedtestStore(c.db, () => T0).setSettings({ [path]: value } as {
				intervalMinutes: null;
			}),
	},
	// the two rules of the recommended table; the home network's own rule is kept
	...(["tailscale", "internet"] as const).map(
		(network): Written => ({
			area: "access",
			all: Object.keys(PRESET.signin[network]),
			kept: [],
			other: {
				allowed: !PRESET.signin[network].allowed,
				newDevices: "button",
				idleMinutes: 30,
				maxHours: 100,
				passkeyOnly: true,
				// the types fail on a new field of a rule, also one the recommended table leaves unset
			} satisfies Record<keyof SignInRule, unknown>,
			store: (c, path, value) => {
				const policy = withField(PRESET, `signin.${network}.${path}`, value);
				// what a rule that is off says counts for nothing: the other fields are looked at with it on
				if (path !== "allowed") policy.signin[network].allowed = true;
				writePolicy(c.db, policy, "owner", T0);
			},
		}),
	),
];

const sorted = (list: readonly string[]) => [...list].sort();

describe("every field a reset writes has a line", () => {
	test("each field of the preferences is one area's or is kept", () => {
		const listed = [
			...PREFS.flatMap((w) => Object.keys(w.other)),
			...PREFS_KEPT,
		];
		expect(sorted(listed)).toEqual(sorted(prefsFields));
	});

	test("each field of the other objects is written or kept", () => {
		for (const w of OTHERS)
			expect(sorted([...Object.keys(w.other), ...w.kept]), w.area).toEqual(
				sorted(w.all),
			);
	});

	// The server's name, its time zone and whether it takes its time from the network are the system's own, not stored by
	// neod: no reset touches them. A new setting of this kind is added here, or it gets an area and a line above.
	test("each setting of the system itself is named as not reset", () => {
		const procedures = appRouter._def.procedures as unknown as Record<
			string,
			{ _def: { type: string } }
		>;
		const mutations = Object.entries(procedures)
			.filter(([name]) => name.startsWith("host."))
			.filter(([, procedure]) => procedure._def.type === "mutation")
			.map(([name]) => name);
		expect(sorted(mutations)).toEqual([
			"host.name.set",
			"host.ntp.set",
			"host.timezone.set",
		]);
	});

	test("a change of any one of them is listed", async () => {
		const c = await setup();
		for (const w of [...PREFS, ...OTHERS]) {
			for (const [path, value] of Object.entries(w.other)) {
				const what = `${w.area}: ${path}`;
				expect(areaOf(await preview(c), w.area).lines, what).toEqual([]);
				w.store(c, path, value);
				const lines = areaOf(await preview(c), w.area).lines;
				expect(lines, what).not.toEqual([]);
				expect((await reset(c, [w.area])).statusCode, what).toBe(200);
			}
		}
	});
});

describe("Access by network in a reset", () => {
	test("goes back to the recommended table and keeps the home sign-in rule and the ranges", async () => {
		const c = await setup();
		writePolicy(c.db, homeOnly(), "owner", T0);
		expect((await reset(c, ["access"])).statusCode).toBe(200);
		const policy = readPolicy(c.db);
		expect(policy.levels).toEqual(PRESET.levels);
		expect(policy.signin.tailscale).toEqual(PRESET.signin.tailscale);
		expect(policy.signin.lan.maxHours).toBe(24);
		expect(policy.extraLan).toEqual(["10.9.0.0/16"]);
	});

	test("counts at once for what that network may do", async () => {
		const c = await setup();
		const open = structuredClone(PRESET);
		open.levels.docker.lan = "hidden";
		writePolicy(c.db, open, "owner", T0);
		const stacks = () =>
			c.app.inject({
				method: "GET",
				url: "/trpc/stacks.list",
				headers: { cookie: c.cookie },
			});
		expect((await stacks()).statusCode).toBe(403);
		expect((await reset(c, ["access"])).statusCode).toBe(200);
		expect((await stacks()).statusCode).not.toBe(403);
	});

	test("cannot lock out the network it is made on, and says why beforehand", async () => {
		const c = await setup();
		const TAILSCALE = "100.101.102.103";
		// Settings may be changed from Tailscale here; the recommended table lets it only look
		const mine = structuredClone(PRESET);
		mine.levels.settings.tailscale = "full";
		writePolicy(c.db, mine, "owner", T0);
		const away = { ...c, ...sessionOn(c.db, "tailscale", c.clock.t) };
		const view = await preview(away, TAILSCALE);
		expect(areaOf(view, "access").refusal).toBe(lockedOutMessage("tailscale"));
		const before = settingsOf(c);
		await confirm(away, TAILSCALE);
		const answer = await mutate(
			away,
			"settings.reset.run",
			bodyOf(view, ["access"]),
			TAILSCALE,
		);
		expect(answer.statusCode).toBe(403);
		expect(answer.body).toContain(lockedOutMessage("tailscale"));
		expect(settingsOf(c)).toEqual(before);
	});

	test("an area whose own app is not full on this network is neither shown nor reset", async () => {
		const c = await setup();
		change(c);
		const TAILSCALE = "100.101.102.103";
		// Settings may be changed from Tailscale here, the network and the terminals only looked at
		const mine = structuredClone(PRESET);
		mine.levels.settings.tailscale = "full";
		mine.levels.network.tailscale = "view";
		mine.levels.shells.tailscale = "view";
		mine.levels.hostTerminal.tailscale = "hidden";
		writePolicy(c.db, mine, "owner", T0);
		const away = { ...c, ...sessionOn(c.db, "tailscale", c.clock.t) };
		const view = await preview(away, TAILSCALE);
		expect(areaOf(view, "network-checks")).toMatchObject({
			lines: [],
			refusal: "Needs full access to Network on this network.",
		});
		expect(areaOf(view, "terminal")).toMatchObject({
			lines: [],
			refusal: "Needs full access to Terminals and consoles on this network.",
		});
		const before = settingsOf(c);
		await confirm(away, TAILSCALE);
		const answer = await mutate(
			away,
			"settings.reset.run",
			bodyOf(view, ["price", "network-checks"]),
			TAILSCALE,
		);
		expect(answer.statusCode).toBe(403);
		expect(answer.body).toContain("Needs full access to Network");
		expect(settingsOf(c)).toEqual(before);
	});

	test("a network that may only look at Settings resets nothing", async () => {
		const c = await setup();
		change(c);
		writePolicy(c.db, structuredClone(PRESET), "owner", T0);
		const TAILSCALE = "100.101.102.103";
		const away = { ...c, ...sessionOn(c.db, "tailscale", c.clock.t) };
		const view = await preview(away, TAILSCALE);
		const before = settingsOf(c);
		const answer = await mutate(
			away,
			"settings.reset.run",
			bodyOf(view, ["price"]),
			TAILSCALE,
		);
		expect(answer.statusCode).toBe(403);
		expect(answer.body).toContain("view only");
		expect(settingsOf(c)).toEqual(before);
	});
});
