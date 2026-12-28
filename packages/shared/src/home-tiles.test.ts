import { describe, expect, test } from "vitest";
import { GALLERY_TILE_KINDS, HomePlacement, TileKind } from "./home-layout.js";
import {
	MAX_QUICK_ACTIONS,
	NetworkDevicesTileConfig,
	NotesTileConfig,
	QUICK_ACTION_TYPES,
	QuickActionsTileConfig,
	tileConfigSchema,
	WebAppsTileConfig,
} from "./home-tiles.js";

describe("the tile kinds", () => {
	test("the base eleven and the twenty-one tiles of the gallery are all kinds a placement takes", () => {
		expect(GALLERY_TILE_KINDS).toHaveLength(21);
		for (const kind of GALLERY_TILE_KINDS) {
			expect(TileKind.safeParse(kind).success).toBe(true);
			expect(
				HomePlacement.safeParse({ id: kind, kind, x: 0, y: 0, size: "1x1" })
					.success,
			).toBe(true);
		}
		expect(new Set(GALLERY_TILE_KINDS).size).toBe(21);
		expect(TileKind.options).toHaveLength(32);
	});
});

describe("the notes tile config", () => {
	test("no note is the recent notes; a note is its id", () => {
		expect(NotesTileConfig.parse({})).toEqual({});
		expect(NotesTileConfig.parse({ noteId: "abcdefghij12" })).toEqual({
			noteId: "abcdefghij12",
		});
		expect(NotesTileConfig.safeParse({ noteId: "../x" }).success).toBe(false);
		expect(
			NotesTileConfig.safeParse({ noteId: "abcdefghij12", x: 1 }).success,
		).toBe(false);
	});
});

describe("the quick actions config", () => {
	const open = { type: "open", href: "/machines", label: "Machines" } as const;
	test("takes the five kinds of action, at most six", () => {
		expect(QUICK_ACTION_TYPES).toEqual([
			"open",
			"backup-all",
			"check-updates",
			"speed-test",
			"wake",
		]);
		const actions = [
			open,
			{ type: "backup-all" },
			{ type: "check-updates" },
			{ type: "speed-test" },
			{ type: "wake", mac: "aa:bb:cc:dd:ee:ff" },
		];
		expect(QuickActionsTileConfig.safeParse({ actions }).success).toBe(true);
		expect(MAX_QUICK_ACTIONS).toBe(6);
		expect(
			QuickActionsTileConfig.safeParse({
				actions: Array.from({ length: 7 }, () => ({ type: "backup-all" })),
			}).success,
		).toBe(false);
		expect(
			QuickActionsTileConfig.safeParse({
				actions: Array.from({ length: 6 }, () => ({ type: "backup-all" })),
			}).success,
		).toBe(true);
	});
	test("at least one action, and an action that is not on the list is refused", () => {
		expect(QuickActionsTileConfig.safeParse({ actions: [] }).success).toBe(
			false,
		);
		expect(
			QuickActionsTileConfig.safeParse({ actions: [{ type: "reboot" }] })
				.success,
		).toBe(false);
	});
	test("an open action stays inside neod: a path, no scheme, no host", () => {
		for (const href of [
			"https://evil.test",
			"//evil.test",
			"javascript:alert(1)",
			"machines",
			"/a b",
			`/${"x".repeat(250)}`,
		])
			expect(
				QuickActionsTileConfig.safeParse({
					actions: [{ type: "open", href, label: "x" }],
				}).success,
			).toBe(false);
		expect(
			QuickActionsTileConfig.safeParse({
				actions: [
					{ type: "open", href: "/network/devices?filter=new", label: "x" },
				],
			}).success,
		).toBe(true);
	});
});

describe("the devices and web apps configs", () => {
	test("up to six devices by MAC address", () => {
		expect(
			NetworkDevicesTileConfig.safeParse({ macs: ["aa:bb:cc:dd:ee:ff"] })
				.success,
		).toBe(true);
		expect(NetworkDevicesTileConfig.safeParse({ macs: ["nope"] }).success).toBe(
			false,
		);
		expect(
			NetworkDevicesTileConfig.safeParse({
				macs: Array.from({ length: 7 }, (_, i) => `aa:bb:cc:dd:ee:0${i}`),
			}).success,
		).toBe(false);
	});
	test("no apps is every web app; chosen apps are ids", () => {
		expect(WebAppsTileConfig.safeParse({}).success).toBe(true);
		expect(
			WebAppsTileConfig.safeParse({ appIds: ["abcdefghij12"] }).success,
		).toBe(true);
		expect(WebAppsTileConfig.safeParse({ appIds: ["x"] }).success).toBe(false);
	});
});

describe("tileConfigSchema", () => {
	test("a tile with a choice has a schema, the others have none", () => {
		expect(tileConfigSchema("notes")).toBe(NotesTileConfig);
		expect(tileConfigSchema("quick-actions")).toBe(QuickActionsTileConfig);
		expect(tileConfigSchema("network-devices")).toBe(NetworkDevicesTileConfig);
		expect(tileConfigSchema("web-apps")).toBe(WebAppsTileConfig);
		expect(tileConfigSchema("cpu")).toBeUndefined();
	});
	test("the biggest config of each tile stays inside the 2 KB a placement takes", () => {
		const biggest = {
			actions: Array.from({ length: 6 }, () => ({
				type: "open" as const,
				href: `/${"x".repeat(150)}`,
				label: "y".repeat(40),
			})),
		};
		const placement = HomePlacement.safeParse({
			id: "quick-actions",
			kind: "quick-actions",
			x: 0,
			y: 0,
			size: "2x1",
			config: biggest,
		});
		// 6 x (150 + 40) characters is more than 1 KB: the schema's own limits keep it under the cap
		expect(placement.success).toBe(true);
	});
});
