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
	"terminal",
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
			["General", ["Appearance & Dock", "This device"]],
			["Account & security", ["Sign-in security", "Keys & tokens"]],
			[
				"Network & remote access",
				["Names & DNS", "Tailscale", "Cloudflare", "Access by network"],
			],
			["Apps & data", ["Docker", "Terminal & Claude Code", "Backups", "Disks"]],
			["System", ["Boxes", "Updates", "Notifications", "About"]],
		]);
	});

	it("goes to the pages of the Settings window", () => {
		const items = sidebarWith(ALL).flatMap((s) => s.items);
		expect(
			items
				.filter((i) => i.id !== "backups" && i.id !== "disks")
				.map((i) => [i.id, i.href]),
		).toEqual([
			["appearance", "/settings/appearance"],
			["device", "/settings/device"],
			["signin", "/settings/sign-in"],
			["keys", "/settings/keys"],
			["names", "/settings/names"],
			["tailscale", "/settings/tailscale"],
			["cloudflare", "/settings/cloudflare"],
			["access", "/settings/access"],
			["docker", "/settings/docker"],
			["terminal", "/settings/terminal"],
			["boxes", "/settings/boxes"],
			["updates", "/settings/updates"],
			["notifications", "/settings/notifications"],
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
		const disks = sidebarWith(ALL)
			.flatMap((s) => s.items)
			.find((i) => i.id === "disks");
		expect(disks?.href).toBe("/disk");
		expect(disks?.trail).toBe("arrow-up-right");
		expect(disks?.trailLabel).toBe("Opens the Disk app");
		// the other entries stay inside the window
		const others = sidebarWith(ALL)
			.flatMap((s) => s.items)
			.filter((i) => i.id !== "backups" && i.id !== "disks");
		expect(others.every((i) => i.trail === undefined)).toBe(true);
	});

	it("gives every entry its tile icon", () => {
		const items = sidebarWith(ALL).flatMap((s) => s.items);
		expect(items.every((i) => i.icon !== undefined)).toBe(true);
		expect(items.find((i) => i.id === "signin")?.icon).toBe("shield");
		// Names & DNS is the globe; the network icon stays with the Network app's kind of thing (one icon per concept)
		expect(items.find((i) => i.id === "names")?.icon).toBe("globe");
		expect(items.find((i) => i.id === "tailscale")?.icon).toBe("network");
		expect(items.find((i) => i.id === "keys")?.icon).toBe("key");
	});

	it("leaves out the sections whose feature is off, and a group with none, but never Appearance & Dock", () => {
		expect(
			sidebarWith(["settings"]).map((g) => [
				g.title,
				g.items.map((i) => i.label),
			]),
		).toEqual([
			["General", ["Appearance & Dock", "This device"]],
			["Account & security", ["Sign-in security", "Keys & tokens"]],
			["Network & remote access", ["Access by network"]],
			["Apps & data", ["Disks"]],
			["System", ["Boxes", "Notifications", "About"]],
		]);
		expect(labels(["settings", "docker"])).toContain("Docker");
	});

	it("shows only the always-on sections while the features load", () => {
		expect(labels(undefined)).toEqual([
			"Appearance & Dock",
			"This device",
			"Sign-in security",
			"Keys & tokens",
			"Access by network",
			"Disks",
			"Boxes",
			"Notifications",
			"About",
		]);
	});
});
