import {
	GALLERY_TILE_KINDS,
	NetworkDevicesTileConfig,
	QuickActionsTileConfig,
} from "@neo/shared";
import { describe, expect, it } from "vitest";
import { OPEN_PAGES, RUN_ACTIONS } from "./quick-actions";
import { allTiles, tileDef } from "./registry";

describe("every registered tile", () => {
	it("is one of the thirty-two kinds, declares its sizes with the default among them, and has a blurb and an icon", () => {
		const kinds = allTiles().map((d) => d.kind);
		expect(new Set(kinds).size).toBe(32);
		for (const kind of GALLERY_TILE_KINDS) expect(tileDef(kind)).toBeDefined();
		for (const def of allTiles()) {
			expect(def.sizes.length).toBeGreaterThan(0);
			expect(def.sizes).toContain(def.defaultSize);
			expect(new Set(def.sizes).size).toBe(def.sizes.length);
			expect(def.blurb.length).toBeGreaterThan(10);
			expect(def.icon).toBeTruthy();
		}
	});

	it("opens the page of the spec table (a tile of buttons or a clock opens nothing of its own)", () => {
		const open = (kind: (typeof GALLERY_TILE_KINDS)[number], config?: never) =>
			tileDef(kind)?.open(config);
		expect(open("top-processes")).toBe("/activity/processes?box=local");
		expect(open("top-containers")).toBe("/activity/containers?box=local");
		expect(open("hardware")).toBe("/activity/hardware?box=local");
		expect(open("speed-test")).toBe("/network/speed");
		expect(open("network-devices")).toBe("/network/devices");
		expect(open("updates")).toBe("/maintenance");
		expect(open("published-apps")).toBe("/docker");
		expect(open("sessions")).toBe("/settings/sign-in");
		expect(open("tailscale")).toBe("/settings/tailscale");
		expect(open("notes")).toBe("/notes");
		expect(open("drop")).toBe("/drop");
		expect(open("assistant")).toBe("/assistant");
		expect(open("system-info")).toBe("/settings/about");
		expect(open("network-globe")).toBe("/network/traffic");
		expect(open("connections")).toBe("/network/traffic");
		expect(open("traffic")).toBe("/network/traffic");
		expect(open("top-talkers")).toBe("/network");
		for (const kind of ["clock", "quick-actions", "web-apps"] as const)
			expect(open(kind)).toBeNull();
	});

	it("the Notes tile opens the chosen note", () => {
		expect(tileDef("notes")?.open({ noteId: "abcdefghij12" })).toBe(
			"/notes/abcdefghij12",
		);
		expect(tileDef("notes")?.open({ noteId: "../x" })).toBe("/notes");
	});

	it("a tile that needs a feature names it, with the words the panel gives when it is off", () => {
		const gated = allTiles().filter((d) => d.feature !== undefined);
		expect(gated.map((d) => d.kind)).toEqual(
			expect.arrayContaining([
				"top-processes",
				"top-containers",
				"hardware",
				"speed-test",
				"network-devices",
				"updates",
				"published-apps",
				"tailscale",
				"notes",
				"today",
				"assistant",
				"web-apps",
				"network-globe",
				"connections",
				"traffic",
				"top-talkers",
				"backups",
			]),
		);
		expect(tileDef("backups")?.feature).toBe("settings.backups");
		for (const def of gated.filter((d) =>
			GALLERY_TILE_KINDS.includes(d.kind as never),
		))
			expect(def.featureOff).toMatch(/^Needs /);
	});

	it("the four traffic tiles need network traffic turned on", () => {
		for (const kind of [
			"network-globe",
			"connections",
			"traffic",
			"top-talkers",
		] as const)
			expect(tileDef(kind)?.useNeeds).toBeTypeOf("function");
	});

	it("the tiles that need a choice have a settings sheet; their sample config is valid", () => {
		for (const kind of [
			"notes",
			"quick-actions",
			"network-devices",
			"web-apps",
		] as const)
			expect(tileDef(kind)?.configure).toBeTypeOf("function");
		expect(
			QuickActionsTileConfig.safeParse(tileDef("quick-actions")?.previewConfig)
				.success,
		).toBe(true);
		expect(NetworkDevicesTileConfig.safeParse({ macs: [] }).success).toBe(true);
	});
});

describe("the quick action list", () => {
	it("offers a page to open, and the three runs that ask first", () => {
		expect(RUN_ACTIONS.map((a) => a.type)).toEqual([
			"backup-all",
			"check-updates",
			"speed-test",
		]);
		// Back up everything asks with the Backups app's own dialog; the other two have words of their own
		for (const a of RUN_ACTIONS.filter((x) => x.type !== "backup-all")) {
			expect(a.ask?.title.endsWith("?")).toBe(true);
			expect(a.ask?.confirm.length).toBeGreaterThan(0);
		}
		for (const page of OPEN_PAGES) {
			expect(page.href).toMatch(/^\/[a-z]/);
			expect(
				QuickActionsTileConfig.safeParse({
					actions: [{ type: "open", href: page.href, label: page.label }],
				}).success,
			).toBe(true);
		}
	});
});
