import { describe, expect, it } from "vitest";
import { searchItems } from "@/features/desktop/Launcher";
import type { FeatureId } from "@/lib/trpc";
import {
	firstPage,
	SETTINGS_GROUPS,
	SETTINGS_SECTIONS,
	SOON_TEXT,
	searchablePages,
	visibleGroups,
	visibleSections,
} from "./sections";

const ALL: FeatureId[] = [
	"settings",
	"settings.network",
	"settings.backups",
	"machines",
	"docker",
	"docker.tunnel",
	"terminal",
	"updates",
	"app-login",
	"app-login.provider",
	"gateway",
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
			"datetime",
			"appearance",
			"device",
			"account",
			"signin",
			"keys",
			"guests",
			"sign-in-outside",
			"names",
			"tailscale",
			"cloudflare",
			"access",
			"firewall",
			"docker",
			"vms",
			"terminal",
			"backups",
			"disks",
			"sharing",
			"boxes",
			"updates",
			"notifications",
			"power",
			"logs",
			"advanced",
			"about",
		]);
	});

	it("has the five groups of the mock, in order, with their pages", () => {
		expect(
			visibleGroups(ALL).map((g) => [g.title, g.sections.map((s) => s.label)]),
		).toEqual([
			["General", ["Date, time & name", "Appearance & Dock", "This device"]],
			[
				"Account & security",
				[
					"Account",
					"Sign-in security",
					"Keys & tokens",
					"Guests",
					"Sign-in from outside",
				],
			],
			[
				"Network & remote access",
				[
					"Names & DNS",
					"Tailscale",
					"Cloudflare",
					"Access by network",
					"Firewall & ports",
				],
			],
			[
				"Apps & data",
				[
					"Docker",
					"Virtual machines",
					"Terminal & Claude Code",
					"Backups",
					"Disks",
					"File sharing",
				],
			],
			[
				"System",
				[
					"Boxes",
					"Updates",
					"Notifications",
					"Power & services",
					"Logs & audit",
					"Advanced",
					"About",
				],
			],
		]);
	});

	it("says under every title what the mock says", () => {
		expect(
			Object.fromEntries(SETTINGS_SECTIONS.map((s) => [s.id, s.sub])),
		).toEqual({
			datetime: "Host name, time zone, clock, date format",
			appearance: "Theme, Dock, wallpaper, windows",
			device: "Install on iPhone, Android, computer",
			account: SOON_TEXT,
			firewall: SOON_TEXT,
			vms: SOON_TEXT,
			sharing: SOON_TEXT,
			power: "Restart, shut down, health of services",
			logs: "The system's log, and who did what",
			advanced: "neo.env, reset and run setup again",
			signin: "Two-factor, passkeys, known devices",
			keys: "SSH keys, known hosts, API tokens",
			guests: "People who can open your apps",
			"sign-in-outside": "Passkeys for Cloudflare and apps",
			names: "Names, certificate, private DNS",
			tailscale: "Connection and advertised routes",
			cloudflare: "Tunnel, API token, public addresses",
			access: "Sign-in and app levels per network",
			docker: "Deploy history and revisions kept",
			terminal: "Claude Code plugin, VS Code idle time",
			backups: "Schedule, destination and history",
			disks: "Space, drives, NAS shares",
			boxes: "Add a second computer to run things on",
			updates: "neod releases and going back",
			notifications: "E-mail and push messages",
			about: "Version, licence, host, jobs",
		});
	});

	it("has Backups and Disks open their app; every other row is a page of Settings", () => {
		expect(
			SETTINGS_SECTIONS.filter((s) => s.opens).map((s) => [
				s.id,
				s.href,
				s.opens,
			]),
		).toEqual([
			["backups", "/backups", "Backups"],
			["disks", "/disk", "Disk"],
		]);
		for (const s of SETTINGS_SECTIONS.filter((s) => !s.opens))
			expect(s.href.startsWith("/settings/"), s.id).toBe(true);
	});

	it("starts on the first visible page that does not open another app", () => {
		expect(firstPage(ALL).href).toBe("/settings/datetime");
		expect(firstPage([]).href).toBe("/settings/datetime");
		expect(firstPage(undefined).href).toBe("/settings/datetime");
	});

	it("has no Connectivity section and no PHONE_ORDER any more", async () => {
		expect(
			SETTINGS_SECTIONS.some((s) => s.id === ("connectivity" as never)),
		).toBe(false);
		const module = await import("./sections");
		expect("PHONE_ORDER" in module).toBe(false);
	});

	it("has no Guests without app-login", () => {
		expect(visibleSections([]).map((s) => s.id)).not.toContain("guests");
		expect(visibleSections(undefined).map((s) => s.id)).not.toContain("guests");
	});

	it("shows the sign-in from outside only with all of what it needs", () => {
		const needs = ["app-login", "app-login.provider", "gateway"] as const;
		for (const missing of needs)
			expect(
				visibleSections(ALL.filter((id) => id !== missing)).map((s) => s.id),
				missing,
			).not.toContain("sign-in-outside");
	});

	it("leaves out the pages whose feature is off, and keeps every group", () => {
		for (const features of [[], undefined]) {
			expect(visibleSections(features).map((s) => s.id)).toEqual([
				"datetime",
				"appearance",
				"device",
				"account",
				"signin",
				"keys",
				"access",
				"firewall",
				"disks",
				"sharing",
				"boxes",
				"notifications",
				"power",
				"logs",
				"advanced",
				"about",
			]);
			expect(visibleGroups(features).map((g) => g.id)).toEqual([
				"general",
				"account",
				"network",
				"apps",
				"system",
			]);
		}
	});
});

describe("the pages that are not built yet", () => {
	const soon = SETTINGS_SECTIONS.filter((s) => s.soon !== undefined);

	it("are these four, and say that they are coming", () => {
		expect(soon.map((s) => s.id)).toEqual([
			"account",
			"firewall",
			"vms",
			"sharing",
		]);
		expect(SOON_TEXT).toBe("Under construction, coming soon");
		for (const section of soon) expect(section.sub, section.id).toBe(SOON_TEXT);
	});

	it("keeps Virtual machines away with the machines feature off", () => {
		expect(
			visibleSections(ALL.filter((id) => id !== "machines")).map((s) => s.id),
		).not.toContain("vms");
	});

	it("is never where Settings opens", () => {
		const list = [
			{ ...soon[0], group: "general" },
			...SETTINGS_SECTIONS.filter((s) => s.id === "appearance"),
		] as typeof SETTINGS_SECTIONS;
		expect(firstPage(ALL, list).id).toBe("appearance");
	});

	it("is not offered by the search as a page", () => {
		const ids = searchablePages(ALL).map((s) => s.id);
		expect(ids).toContain("about");
		for (const { id } of soon) expect(ids).not.toContain(id);
		// nor the two rows that open another app: the apps are found by their own name
		expect(ids).not.toContain("backups");
		expect(ids).not.toContain("disks");
	});
});

describe("the search words of the command palette", () => {
	// The same words the two shells hand to the palette.
	const items = SETTINGS_SECTIONS.map((s) => ({
		id: s.id,
		group: "Settings" as const,
		label: s.label,
		icon: s.icon,
		kw: `settings ${s.words ?? ""} ${s.sub}`,
		run: () => {},
	}));

	it.each([
		["system", "about"],
		["features", "about"],
		["neo.env", "advanced"],
		["network", "names"],
		["network", "tailscale"],
		["network", "cloudflare"],
		["security", "signin"],
		["security", "keys"],
		["security & keys", "signin"],
		["security & keys", "keys"],
		["encryption", "signin"],
		["disk encryption", "signin"],
		["unlock", "signin"],
		["desktop", "appearance"],
	])("finds, typing %s, the page %s", (query, id) => {
		expect(searchItems(items, query).map((hit) => hit.id)).toContain(id);
	});
});
