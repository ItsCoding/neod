import { describe, expect, it } from "vitest";
import type { FeatureId } from "@/lib/trpc";
import {
	SETTINGS_GROUPS,
	SETTINGS_SECTIONS,
	visibleGroups,
	visibleSections,
} from "./sections";

const ALL: FeatureId[] = [
	"settings",
	"settings.network",
	"settings.backups",
	"docker",
	"docker.tunnel",
	"updates",
	"app-login",
];

describe("settings sections", () => {
	it("every section has an icon of its own, so no two rows of the sidebar or the phone list look alike (G2 A2 M-3)", () => {
		const icons = SETTINGS_SECTIONS.map((section) => section.icon);
		expect(new Set(icons).size).toBe(icons.length);
	});

	it("every section belongs to a group and says in at most 40 characters what its page holds", () => {
		const groups = new Set(SETTINGS_GROUPS.map((g) => g.id));
		for (const section of SETTINGS_SECTIONS) {
			expect(groups.has(section.group), section.id).toBe(true);
			expect(section.sub.length, section.id).toBeLessThanOrEqual(40);
			expect(section.sub.length, section.id).toBeGreaterThan(0);
		}
	});

	it("is ordered by group, so the flat list and the grouped list read the same", () => {
		const grouped = visibleGroups(ALL).flatMap((g) =>
			g.sections.map((s) => s.id),
		);
		expect(grouped).toEqual(visibleSections(ALL).map((s) => s.id));
		expect(grouped).toEqual([
			"security",
			"api-tokens",
			"device",
			"guests",
			"network",
			"access",
			"cloudflare",
			"docker",
			"updates",
			"backups",
			"notifications",
			"appearance",
			"boxes",
			"system",
			"about",
		]);
	});

	it("names the network pages together: Network, Access by network and Cloudflare are one group", () => {
		const network = visibleGroups(ALL).find((g) => g.id === "network");
		expect(network?.title).toBe("Network");
		expect(network?.sections.map((s) => s.label)).toEqual([
			"Network",
			"Access by network",
			"Cloudflare",
		]);
		// the old name is gone, the address stays
		expect(SETTINGS_SECTIONS.find((s) => s.id === "access")?.href).toBe(
			"/settings/access",
		);
		expect(SETTINGS_SECTIONS.some((s) => s.label === "Network access")).toBe(
			false,
		);
	});

	it("has no Connectivity section and no PHONE_ORDER any more", async () => {
		expect(
			SETTINGS_SECTIONS.some((s) => s.id === ("connectivity" as never)),
		).toBe(false);
		const module = await import("./sections");
		expect("PHONE_ORDER" in module).toBe(false);
	});

	it("has no Guests without app-login", () => {
		expect(visibleSections(["settings"]).map((s) => s.id)).not.toContain(
			"guests",
		);
		expect(visibleSections(undefined).map((s) => s.id)).not.toContain("guests");
	});

	it("leaves out a group whose sections are all off", () => {
		expect(visibleGroups(["settings"]).map((g) => g.id)).toEqual([
			"account",
			"network",
			"apps",
			"appearance",
			"system",
		]);
		expect(visibleGroups(undefined).map((g) => g.id)).toEqual(
			visibleGroups(["settings"]).map((g) => g.id),
		);
	});
});
