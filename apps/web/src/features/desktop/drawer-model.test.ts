import { type AppRef, defaultDesktopPrefs } from "@neo/shared";
import { describe, expect, it } from "vitest";
import type { RegistryEntry } from "./app-registry";
import { buildDrawerView, recentRow, siblingsOf } from "./drawer-model";
import { addToFolder, createFolder, moveRef } from "./placement";

const entry = (
	ref: string,
	title: string,
	group: RegistryEntry["group"],
	over: Partial<RegistryEntry> = {},
): RegistryEntry => ({
	ref: ref as AppRef,
	kind: group === "neo" ? "builtin" : "service",
	group,
	title,
	baseTitle: title,
	icon: "globe",
	baseIcon: "globe",
	tone: "teal",
	kw: "",
	hidden: false,
	open: { how: "tab", url: "https://example.org" },
	detected: group !== "neo",
	...over,
});

const ENTRIES = [
	entry("builtin:machines", "Machines", "neo", { kw: "vm virtual machines" }),
	entry("builtin:docker", "Docker", "neo"),
	entry("svc:aaaaaaaaaaaa", "Wiki", "services"),
	entry("svc:bbbbbbbbbbbb", "Grafana", "services"),
	entry("pub:p1", "media.example.test", "links"),
	entry("app:cccccccccccc", "Docs", "mine"),
];

describe("buildDrawerView", () => {
	it("groups in the order neod, Services, Links, My apps and leaves out empty groups", () => {
		const view = buildDrawerView(ENTRIES, defaultDesktopPrefs(), "");
		expect(view.sections.map((s) => s.title)).toEqual([
			"neod",
			"Services",
			"Links",
			"My apps",
		]);
		const only = buildDrawerView(
			ENTRIES.filter((e) => e.group === "neo"),
			defaultDesktopPrefs(),
			"",
		);
		expect(only.sections.map((s) => s.title)).toEqual(["neod"]);
	});

	it("sorts a group by the stored order; the rest keep the registry order after it", () => {
		const prefs = moveRef(
			defaultDesktopPrefs(),
			["svc:aaaaaaaaaaaa", "svc:bbbbbbbbbbbb"] as AppRef[],
			"svc:bbbbbbbbbbbb" as AppRef,
			-1,
		);
		const view = buildDrawerView(ENTRIES, prefs, "");
		expect(
			view.sections
				.find((s) => s.group === "services")
				?.entries.map((e) => e.title),
		).toEqual(["Grafana", "Wiki"]);
	});

	it("an app in a folder is shown in the folder, not in its group", () => {
		const { prefs, id } = createFolder(defaultDesktopPrefs(), "Ops", [
			"svc:aaaaaaaaaaaa" as AppRef,
		]);
		const view = buildDrawerView(
			ENTRIES,
			addToFolder(prefs, id as string, "builtin:docker" as AppRef),
			"",
		);
		expect(view.folders).toHaveLength(1);
		expect(view.folders[0]?.entries.map((e) => e.title)).toEqual([
			"Wiki",
			"Docker",
		]);
		const titles = view.sections.flatMap((s) => s.entries.map((e) => e.title));
		expect(titles).not.toContain("Wiki");
		expect(titles).not.toContain("Docker");
		expect(titles).toContain("Machines");
	});

	it("a folder drops apps the registry no longer has", () => {
		const { prefs } = createFolder(defaultDesktopPrefs(), "Ops", [
			"svc:aaaaaaaaaaaa" as AppRef,
			"svc:gone00000000" as AppRef,
		]);
		const view = buildDrawerView(ENTRIES, prefs, "");
		expect(view.folders[0]?.entries.map((e) => e.title)).toEqual(["Wiki"]);
	});

	it("hidden apps are neither in a group nor a folder nor a search result, but are listed apart", () => {
		const hiddenWiki = entry("svc:aaaaaaaaaaaa", "Wiki", "services", {
			hidden: true,
		});
		const entries = [hiddenWiki, ...ENTRIES.slice(3)];
		const view = buildDrawerView(entries, defaultDesktopPrefs(), "");
		expect(view.hidden.map((e) => e.title)).toEqual(["Wiki"]);
		expect(
			view.sections.flatMap((s) => s.entries.map((e) => e.title)),
		).not.toContain("Wiki");
		expect(
			buildDrawerView(entries, defaultDesktopPrefs(), "wiki").results,
		).toEqual([]);
	});

	it("a search is flat: title matches first, then keywords and group names; folders and groups are gone", () => {
		const prefs = defaultDesktopPrefs();
		const view = buildDrawerView(ENTRIES, prefs, "mach");
		expect(view.searching).toBe(true);
		expect(view.sections).toEqual([]);
		expect(view.folders).toEqual([]);
		expect(view.results.map((e) => e.title)).toEqual(["Machines"]);
		// keyword
		expect(
			buildDrawerView(ENTRIES, prefs, "virtual").results.map((e) => e.title),
		).toEqual(["Machines"]);
		// group name
		expect(
			buildDrawerView(ENTRIES, prefs, "services").results.map((e) => e.title),
		).toEqual(["Wiki", "Grafana"]);
		expect(buildDrawerView(ENTRIES, prefs, "zzzz").results).toEqual([]);
		// a blank query is not a search
		expect(buildDrawerView(ENTRIES, prefs, "   ").searching).toBe(false);
	});

	it("a search also finds apps inside folders", () => {
		const { prefs } = createFolder(defaultDesktopPrefs(), "Ops", [
			"svc:aaaaaaaaaaaa" as AppRef,
		]);
		expect(
			buildDrawerView(ENTRIES, prefs, "wiki").results.map((e) => e.title),
		).toEqual(["Wiki"]);
	});
});

describe("siblingsOf", () => {
	it("is the order the Drawer shows around an app: its folder, or its group", () => {
		const { prefs } = createFolder(defaultDesktopPrefs(), "Ops", [
			"svc:aaaaaaaaaaaa" as AppRef,
			"builtin:docker" as AppRef,
		]);
		const view = buildDrawerView(ENTRIES, prefs, "");
		expect(siblingsOf(view, "builtin:docker" as AppRef)).toEqual([
			"svc:aaaaaaaaaaaa",
			"builtin:docker",
		]);
		expect(siblingsOf(view, "svc:bbbbbbbbbbbb" as AppRef)).toEqual([
			"svc:bbbbbbbbbbbb",
		]);
		expect(siblingsOf(view, "svc:nope00000000" as AppRef)).toEqual([]);
	});
});

describe("recentRow", () => {
	const r = (name: string) => `builtin:${name}` as AppRef;
	const known = new Set(
		["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].map(r),
	);

	it("keeps the order of the recents, newest first", () => {
		expect(recentRow([r("c"), r("a"), r("b")], new Set(), known)).toEqual([
			r("c"),
			r("a"),
			r("b"),
		]);
	});

	it("drops the apps that are open", () => {
		expect(
			recentRow([r("a"), r("b"), r("c")], new Set([r("b")]), known),
		).toEqual([r("a"), r("c")]);
	});

	it("drops the refs nothing known stands behind (an app removed, a feature switched off)", () => {
		expect(recentRow([r("a"), r("gone"), r("b")], new Set(), known)).toEqual([
			r("a"),
			r("b"),
		]);
	});

	it("shows at most 8", () => {
		const all = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].map(r);
		expect(recentRow(all, new Set(), known)).toEqual(all.slice(0, 8));
	});

	it("is empty with nothing to show", () => {
		expect(recentRow([], new Set(), known)).toEqual([]);
		expect(recentRow([r("a")], new Set([r("a")]), known)).toEqual([]);
	});
});
