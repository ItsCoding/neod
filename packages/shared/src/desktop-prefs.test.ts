import { describe, expect, test } from "vitest";
import {
	DEFAULT_DESKTOP_PREFS,
	DEFAULT_DOCK_REFS,
	DESKTOP_PREFS_MAX_BYTES,
	DesktopPrefs,
	DesktopPrefsInput,
	defaultDesktopPrefs,
} from "./desktop-prefs.js";

describe("DesktopPrefs", () => {
	test("an empty object is the defaults, and the default view is classic", () => {
		const prefs = DesktopPrefs.parse({});
		expect(prefs).toEqual(DEFAULT_DESKTOP_PREFS);
		expect(prefs.defaultView).toBe("classic");
		expect(prefs.wallpaper).toEqual({ kind: "preset", id: "neo" });
	});

	test("startApp is Overview (home) unless the owner chose the last app, and a row stored before it existed reads as home", () => {
		expect(DesktopPrefs.parse({}).startApp).toBe("home");
		expect(DEFAULT_DESKTOP_PREFS.startApp).toBe("home");
		expect(DesktopPrefs.parse({ startApp: "last" }).startApp).toBe("last");
		// Old data: it has the retired defaultView and no startApp.
		expect(
			DesktopPrefs.parse({ defaultView: "desktop", animations: "off" }),
		).toMatchObject({ defaultView: "desktop", startApp: "home" });
		expect(DesktopPrefs.safeParse({ startApp: "docker" }).success).toBe(false);
	});

	test("dates and times are Automatic unless chosen, also in a row stored before the choice existed", () => {
		const automatic = { date: "auto", time: "auto" };
		expect(DesktopPrefs.parse({}).regional).toEqual(automatic);
		expect(DEFAULT_DESKTOP_PREFS.regional).toEqual(automatic);
		expect(DesktopPrefs.parse({ accent: "teal" }).regional).toEqual(automatic);
		for (const date of ["auto", "dmy", "mdy", "iso"])
			for (const time of ["auto", "24h", "12h"])
				expect(
					DesktopPrefs.parse({ regional: { date, time } }).regional,
				).toEqual({ date, time });
		for (const bad of [
			{ date: "ymd", time: "auto" },
			{ date: "auto", time: "24" },
			{ date: "auto", time: "auto", zone: "UTC" },
			{ date: "auto" },
		])
			expect(DesktopPrefs.safeParse({ regional: bad }).success).toBe(false);
	});

	test("defaultDesktopPrefs returns a fresh copy each time", () => {
		const a = defaultDesktopPrefs();
		a.dock.size = 90;
		a.placement.dock.push("builtin:docker");
		expect(defaultDesktopPrefs().dock.size).toBe(52);
		expect(defaultDesktopPrefs().placement.dock).toEqual([
			...DEFAULT_DOCK_REFS,
		]);
	});

	test("a partial object keeps what it sets and defaults the rest", () => {
		const prefs = DesktopPrefs.parse({
			dock: { ...DEFAULT_DESKTOP_PREFS.dock, position: "left" },
			accent: "violet",
		});
		expect(prefs.dock.position).toBe("left");
		expect(prefs.accent).toBe("violet");
		expect(prefs.snapping).toEqual(DEFAULT_DESKTOP_PREFS.snapping);
	});

	test("unknown keys are refused at every level", () => {
		expect(DesktopPrefs.safeParse({ extra: 1 }).success).toBe(false);
		expect(
			DesktopPrefs.safeParse({
				dock: { ...DEFAULT_DESKTOP_PREFS.dock, extra: 1 },
			}).success,
		).toBe(false);
		expect(
			DesktopPrefs.safeParse({ wallpaper: { kind: "preset", id: "neo", x: 1 } })
				.success,
		).toBe(false);
	});

	test("numeric ranges are enforced", () => {
		const dock = DEFAULT_DESKTOP_PREFS.dock;
		const bad = (over: object) =>
			DesktopPrefs.safeParse({ dock: { ...dock, ...over } }).success;
		expect(bad({ size: 31 })).toBe(false);
		expect(bad({ size: 97 })).toBe(false);
		expect(bad({ size: 52.5 })).toBe(false);
		expect(bad({ size: 32 })).toBe(true);
		expect(bad({ size: 96 })).toBe(true);
		expect(bad({ magnification: { enabled: true, size: 47 } })).toBe(false);
		expect(bad({ magnification: { enabled: true, size: 129 } })).toBe(false);
		expect(bad({ position: "top" })).toBe(false);
		const snap = (edgeThreshold: number) =>
			DesktopPrefs.safeParse({
				snapping: { enabled: true, quarters: true, edgeThreshold },
			}).success;
		expect(snap(3)).toBe(false);
		expect(snap(33)).toBe(false);
		expect(snap(4)).toBe(true);
		expect(snap(32)).toBe(true);
	});

	test("the phone dock defaults to the Assistant pinned and the slots by width", () => {
		expect(DesktopPrefs.parse({}).phoneDock).toEqual({
			pins: ["builtin:assistant"],
			slots: "auto",
		});
		expect(DEFAULT_DESKTOP_PREFS.phoneDock).toEqual({
			pins: ["builtin:assistant"],
			slots: "auto",
		});
	});

	test("the phone dock takes up to 9 pins and 3 to 10 slots, or auto", () => {
		const parse = (phoneDock: object) =>
			DesktopPrefs.safeParse({ phoneDock }).success;
		const nine = Array.from({ length: 9 }, (_, i) => `svc:app${i}`);
		expect(parse({ pins: nine, slots: 10 })).toBe(true);
		expect(parse({ pins: [...nine, "svc:app9"], slots: 10 })).toBe(false);
		expect(parse({ pins: [], slots: 3 })).toBe(true);
		expect(parse({ pins: [], slots: 10 })).toBe(true);
		expect(parse({ pins: [], slots: "auto" })).toBe(true);
		expect(parse({ pins: [], slots: 2 })).toBe(false);
		expect(parse({ pins: [], slots: 11 })).toBe(false);
		expect(parse({ pins: [], slots: 5.5 })).toBe(false);
		expect(parse({ pins: [], slots: "wide" })).toBe(false);
	});

	test("the phone dock pins are app refs, and nothing else is accepted in it", () => {
		const parse = (phoneDock: object) =>
			DesktopPrefs.safeParse({ phoneDock }).success;
		expect(parse({ pins: ["../etc"], slots: "auto" })).toBe(false);
		expect(parse({ pins: [], slots: "auto", extra: 1 })).toBe(false);
	});

	test("enums: animations, accent, default view, wallpaper preset", () => {
		for (const bad of [
			{ animations: "slow" },
			{ accent: "#ff0000" },
			{ defaultView: "mobile" },
			{ wallpaper: { kind: "preset", id: "../../etc/passwd" } },
			{ wallpaper: { kind: "url", url: "https://x.test/a.png" } },
		])
			expect(DesktopPrefs.safeParse(bad).success, JSON.stringify(bad)).toBe(
				false,
			);
		expect(
			DesktopPrefs.safeParse({ animations: "off", defaultView: "desktop" })
				.success,
		).toBe(true);
	});

	test("a custom wallpaper needs a 64-hex-digit hash and nothing else", () => {
		const hash = "a".repeat(64);
		expect(
			DesktopPrefs.safeParse({ wallpaper: { kind: "custom", hash } }).success,
		).toBe(true);
		for (const bad of [
			"A".repeat(64),
			"a".repeat(63),
			"a".repeat(65),
			`${"a".repeat(63)}/`,
			`../${"a".repeat(61)}`,
			"",
		])
			expect(
				DesktopPrefs.safeParse({ wallpaper: { kind: "custom", hash: bad } })
					.success,
				bad,
			).toBe(false);
		expect(
			DesktopPrefs.safeParse({ wallpaper: { kind: "custom", path: "/x" } })
				.success,
		).toBe(false);
	});

	test("placement: refs are well formed and the lists are bounded", () => {
		const placement = (over: object) =>
			DesktopPrefs.safeParse({
				placement: { ...DEFAULT_DESKTOP_PREFS.placement, ...over },
			}).success;
		expect(placement({ dock: ["builtin:docker", "svc:abcdefghijkl"] })).toBe(
			true,
		);
		expect(placement({ dock: ["docker"] })).toBe(false);
		expect(placement({ dock: ["javascript:alert(1)"] })).toBe(false);
		expect(
			placement({
				dock: Array.from({ length: 25 }, (_, i) => `builtin:a${i}`),
			}),
		).toBe(false);
		expect(
			placement({
				desktop: Array.from({ length: 65 }, (_, i) => ({
					ref: `builtin:a${i}`,
					col: 0,
					row: 0,
				})),
			}),
		).toBe(false);
		expect(
			placement({
				desktop: [{ ref: "builtin:home", col: -1, row: 0 }],
			}),
		).toBe(false);
		const folder = (title: string) => ({
			drawer: {
				order: [],
				folders: [{ id: "f1", title, refs: ["builtin:docker"] }],
			},
		});
		expect(placement(folder("Tools"))).toBe(true);
		expect(placement(folder(""))).toBe(false);
		expect(placement(folder("x".repeat(41)))).toBe(false);
	});

	test("overrides: keys are app refs, at most 256, icons are builtin names or the favicon", () => {
		const overrides = (o: unknown) =>
			DesktopPrefs.safeParse({ overrides: o }).success;
		expect(
			overrides({
				"builtin:docker": {
					title: "Boxes",
					icon: { kind: "builtin", name: "box" },
					hidden: true,
				},
				"app:abc": { icon: { kind: "favicon" } },
			}),
		).toBe(true);
		expect(overrides({ nope: { hidden: true } })).toBe(false);
		expect(overrides({ "builtin:docker": { icon: { kind: "url" } } })).toBe(
			false,
		);
		expect(overrides({ "builtin:docker": { title: "" } })).toBe(false);
		const many = Object.fromEntries(
			Array.from({ length: 257 }, (_, i) => [`app:a${i}`, { hidden: true }]),
		);
		expect(overrides(many)).toBe(false);
	});

	test("overrides: openIn is window or tab; data without it loads as before (milestone AI)", () => {
		const overrides = (o: unknown) => DesktopPrefs.safeParse({ overrides: o });
		expect(overrides({ "svc:abc": { openIn: "tab" } }).success).toBe(true);
		expect(overrides({ "app:abc": { openIn: "window" } }).success).toBe(true);
		expect(overrides({ "svc:abc": { openIn: "popup" } }).success).toBe(false);
		expect(overrides({ "svc:abc": { openIn: true } }).success).toBe(false);
		// an override saved before the setting existed
		const old = overrides({ "svc:abc": { title: "Wiki", hidden: true } });
		expect(old.success).toBe(true);
		expect(old.data?.overrides["svc:abc"]?.openIn).toBeUndefined();
	});

	test("override and folder titles are trimmed plain text (R3 m4)", () => {
		const override = (title: string) =>
			DesktopPrefs.safeParse({ overrides: { "builtin:docker": { title } } });
		const folder = (title: string) =>
			DesktopPrefs.safeParse({
				placement: {
					...DEFAULT_DESKTOP_PREFS.placement,
					drawer: { order: [], folders: [{ id: "f1", title, refs: [] }] },
				},
			});
		const trimmed = override("  Boxes  ");
		expect(
			trimmed.success && trimmed.data.overrides["builtin:docker"]?.title,
		).toBe("Boxes");
		const folderTrimmed = folder("\tTools ");
		expect(
			folderTrimmed.success &&
				folderTrimmed.data.placement.drawer.folders[0]?.title,
		).toBe("Tools");
		const c = (code: number) => `a${String.fromCodePoint(code)}b`;
		for (const bad of [
			"   ",
			c(0), // control
			c(0x0a),
			c(0x200b), // zero width space
			c(0x202e), // right-to-left override
			c(0x2066), // isolate
			c(0x2028), // line separator
			c(0x2029), // paragraph separator
		]) {
			expect(override(bad).success, JSON.stringify(bad)).toBe(false);
			expect(folder(bad).success, JSON.stringify(bad)).toBe(false);
		}
		expect(override("Docker éè 日本").success).toBe(true);
	});

	test("override keys that are not app refs are refused; __proto__ never becomes a key (R3 test gap)", () => {
		const parse = (key: string) =>
			DesktopPrefs.safeParse(
				JSON.parse(`{"overrides":{${JSON.stringify(key)}:{"hidden":true}}}`),
			);
		for (const key of [
			"constructor",
			"prototype",
			"toString",
			"hasOwnProperty",
		])
			expect(parse(key).success, key).toBe(false);
		// JSON.parse makes `__proto__` an own key; the parser drops it instead of storing or following it
		const proto = parse("__proto__");
		if (proto.success) {
			expect(Object.keys(proto.data.overrides)).toEqual([]);
			expect(Object.getPrototypeOf(proto.data.overrides)).toBe(
				Object.prototype,
			);
		}
		// whatever was parsed, the global Object is untouched
		expect(({} as Record<string, unknown>).hidden).toBeUndefined();
	});

	test("the 64 KB cap is exact: one reference over is refused, at the cap is fine (R3 test gap)", () => {
		const ref = `app:${"a".repeat(64)}`;
		const build = (n: number) => ({
			placement: {
				...DEFAULT_DESKTOP_PREFS.placement,
				drawer: {
					order: Array.from({ length: Math.min(n, 512) }, () => ref),
					folders: [0, 1].map((i) => ({
						id: `f${i}`,
						title: "t",
						refs: Array.from(
							{
								length: Math.max(0, Math.min(256, n - 512 - i * 256)),
							},
							() => ref,
						),
					})),
				},
			},
		});
		let n = 0;
		while (
			JSON.stringify(DesktopPrefs.parse(build(n))).length <=
			DESKTOP_PREFS_MAX_BYTES
		)
			n += 1;
		expect(DesktopPrefs.safeParse(build(n)).success).toBe(true);
		expect(DesktopPrefsInput.safeParse(build(n)).success).toBe(false);
		expect(DesktopPrefsInput.safeParse(build(n - 1)).success).toBe(true);
	});

	test("the input is capped at 64 KB serialized", () => {
		expect(DesktopPrefsInput.safeParse(defaultDesktopPrefs()).success).toBe(
			true,
		);
		// 32 folders of 256 refs of 70 characters is about 570 KB: valid per field, too big as a whole.
		const ref = `app:${"a".repeat(64)}`;
		const huge = {
			placement: {
				...DEFAULT_DESKTOP_PREFS.placement,
				drawer: {
					order: [],
					folders: Array.from({ length: 32 }, (_, i) => ({
						id: `f${i}`,
						title: "t",
						refs: Array.from({ length: 256 }, () => ref),
					})),
				},
			},
		};
		expect(DesktopPrefs.safeParse(huge).success).toBe(true);
		expect(JSON.stringify(huge).length).toBeGreaterThan(
			DESKTOP_PREFS_MAX_BYTES,
		);
		expect(DesktopPrefsInput.safeParse(huge).success).toBe(false);
	});
});
