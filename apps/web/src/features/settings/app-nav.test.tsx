import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { hasSidebar } from "@/features/native/app-navs";
import type { FeatureId } from "@/lib/trpc";
import { settingsNav } from "./app-nav";

const ALL: FeatureId[] = [
	"settings",
	"settings.network",
	"settings.storage",
	"settings.backups",
	"docker",
	"docker.tunnel",
	"updates",
	"activity",
	"desktop",
];

function sidebarWith(features: FeatureId[] | undefined) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	if (features) client.setQueryData(["features"], features);
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	const { result } = renderHook(
		() => {
			const use = settingsNav.useSidebar;
			if (!use) throw new Error("the Settings nav has no sidebar");
			return use();
		},
		{ wrapper },
	);
	return result.current;
}

const labels = (features: FeatureId[] | undefined) =>
	sidebarWith(features).flatMap((s) => s.items.map((i) => i.label));

describe("settingsNav", () => {
	it("is a native app whose root is a list, so it has a sidebar", () => {
		expect(settingsNav.native).toBe(true);
		expect(settingsNav.listRoot).toBe(true);
		expect(hasSidebar(settingsNav)).toBe(true);
	});

	it("has one titled group per kind of setting, in the order of P-51", () => {
		const groups = sidebarWith(ALL);
		expect(groups.map((g) => [g.title, g.items.map((i) => i.label)])).toEqual([
			[
				"Account and security",
				["Security & keys", "API tokens", "This device"],
			],
			["Network", ["Network", "Access by network", "Cloudflare"]],
			["Apps and data", ["Docker", "Updates", "Backups", "Notifications"]],
			["Appearance", ["Appearance & Dock"]],
			["System", ["Boxes", "System", "About"]],
		]);
	});

	it("goes to the pages of the Settings window", () => {
		const items = sidebarWith(ALL).flatMap((s) => s.items);
		expect(
			items.filter((i) => i.id !== "backups").map((i) => [i.id, i.href]),
		).toEqual([
			["security", "/settings/security"],
			["api-tokens", "/settings/api-tokens"],
			["device", "/settings/device"],
			["network", "/settings/network"],
			["access", "/settings/access"],
			["cloudflare", "/settings/cloudflare"],
			["docker", "/settings/docker"],
			["updates", "/settings/updates"],
			["notifications", "/settings/notifications"],
			["appearance", "/settings/appearance"],
			["boxes", "/settings/boxes"],
			["system", "/settings/system"],
			["about", "/settings/about"],
		]);
	});

	it("has the Backups entry open the Backups app, marked with an arrow", () => {
		const backups = sidebarWith(ALL)
			.flatMap((s) => s.items)
			.find((i) => i.id === "backups");
		expect(backups?.href).toBe("/backups");
		expect(backups?.trail).toBe("arrow-up-right");
		// the arrow is for the eyes; assistive technology gets the same in words (G2 A2 M-4)
		expect(backups?.trailLabel).toBe("Opens the Backups app");
		// the other entries stay inside the window
		const others = sidebarWith(ALL)
			.flatMap((s) => s.items)
			.filter((i) => i.id !== "backups");
		expect(others.every((i) => i.trail === undefined)).toBe(true);
	});

	it("gives every entry its tile icon", () => {
		const items = sidebarWith(ALL).flatMap((s) => s.items);
		expect(items.every((i) => i.icon !== undefined)).toBe(true);
		expect(items.find((i) => i.id === "security")?.icon).toBe("shield");
		// Settings > Network is the wifi; the network icon is the Network app's (one icon per concept)
		expect(items.find((i) => i.id === "network")?.icon).toBe("wifi");
		expect(items.find((i) => i.id === "api-tokens")?.icon).toBe("key");
	});

	it("leaves out the sections whose feature is off, and a group with none, but never Appearance & Dock", () => {
		expect(
			sidebarWith(["settings"]).map((g) => [
				g.title,
				g.items.map((i) => i.label),
			]),
		).toEqual([
			[
				"Account and security",
				["Security & keys", "API tokens", "This device"],
			],
			["Network", ["Access by network"]],
			["Apps and data", ["Notifications"]],
			["Appearance", ["Appearance & Dock"]],
			["System", ["Boxes", "System", "About"]],
		]);
		expect(labels(["settings", "docker"])).toContain("Docker");
	});

	it("shows only the always-on sections while the features load", () => {
		expect(labels(undefined)).toEqual([
			"Security & keys",
			"API tokens",
			"This device",
			"Access by network",
			"Notifications",
			"Appearance & Dock",
			"Boxes",
			"System",
			"About",
		]);
	});
});
