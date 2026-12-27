import type { AttentionItem } from "@neo/shared";
import { describe, expect, it, vi } from "vitest";
import {
	attentionByApp,
	attentionMenu,
	attentionStatus,
	dockBadges,
} from "./attention-model";

const item = (
	id: string,
	href: string | null,
	level: AttentionItem["level"] = "warn",
): AttentionItem => ({ id, level, title: `title ${id}`, detail: "", href });

const ITEMS: AttentionItem[] = [
	item("paused-ioerror:web01", "/machines/web01", "error"),
	item("paused-ioerror:web02", "/machines/web02", "error"),
	item("pool-below-reserve", "/disk/reserve"),
	item("stack-crashloop:tracker", "/stacks/tracker", "error"),
	item("nowhere", null),
];

describe("attentionByApp", () => {
	it("counts the items that point into each app", () => {
		expect(attentionByApp(ITEMS)).toEqual({ machines: 2, disk: 1, docker: 1 });
	});

	it("counts an item without a page for no app", () => {
		expect(attentionByApp([item("x", null)])).toEqual({});
		expect(
			attentionByApp([item("signin-browser-waiting", "/?approve=abc")]),
		).toEqual({});
	});
});

describe("dockBadges", () => {
	it("is the count per app, nothing for an app with none", () => {
		const badges = dockBadges(ITEMS);
		expect(badges.machines).toBe(2);
		expect(badges.terminal).toBeUndefined();
	});

	it("keeps the larger of the app's own count and the items', so one cause is not counted twice", () => {
		expect(
			dockBadges([item("assistant-waiting", "/assistant", "warn")], {
				assistant: 3,
			}).assistant,
		).toBe(3);
		expect(
			dockBadges([item("assistant-waiting", "/assistant", "warn")], {
				assistant: 0,
			}).assistant,
		).toBe(1);
	});

	it("drops an app that ends with no count", () => {
		expect(dockBadges([], { maintenance: 0 })).toEqual({});
	});

	it("gives the Overview the total when asked (the phone's Overview tab)", () => {
		expect(dockBadges(ITEMS, {}, { overviewTotal: true }).home).toBe(5);
		expect(dockBadges(ITEMS).home).toBeUndefined();
		expect(dockBadges([], {}, { overviewTotal: true }).home).toBeUndefined();
	});
});

describe("attentionStatus (the menu bar's attention item)", () => {
	const opens = (status: ReturnType<typeof attentionStatus>) =>
		status?.menu?.flatMap((row) => ("label" in row ? [row.label] : []));

	it("is not there while nothing is open", () => {
		expect(attentionStatus([], { failed: false })).toBeNull();
		expect(
			attentionStatus([], { failed: false, onOpenList: () => {} }),
		).toBeNull();
	});

	it("says that the list could not be read, with a question mark for the count", () => {
		const status = attentionStatus([], { failed: true });
		expect(status).toMatchObject({
			label: "Could not check what needs attention",
			text: "?",
			tone: "warn",
		});
		expect(status?.count).toBeUndefined();
		expect(status?.menu?.[0]).toEqual({
			heading: "Could not check what needs attention",
		});
		expect(opens(status)).toEqual(["Open Overview"]);
	});

	it("offers the list itself only when it is told how to open it (the tile is hidden)", () => {
		expect(opens(attentionStatus(ITEMS, { failed: false }))).not.toContain(
			"Open the list",
		);
		const onOpenList = vi.fn();
		const status = attentionStatus(ITEMS, { failed: false, onOpenList });
		expect(status).toMatchObject({ count: 5, tone: "bad" });
		const row = status?.menu?.find(
			(r) => "label" in r && r.label === "Open the list",
		);
		if (!row || !("onSelect" in row)) throw new Error("no such row");
		row.onSelect?.();
		expect(onOpenList).toHaveBeenCalledOnce();
		expect(opens(attentionStatus([], { failed: true, onOpenList }))).toEqual([
			"Open the list",
			"Open Overview",
		]);
	});
});

describe("attentionMenu", () => {
	it("heads the list with the count and ends with a way to the Overview", () => {
		const rows = attentionMenu(ITEMS);
		expect(rows[0]).toEqual({ heading: "5 items need attention" });
		expect(rows.at(-1)).toMatchObject({
			label: "Open Overview",
			href: "/home",
		});
		expect(attentionMenu([ITEMS[0] as AttentionItem])[0]).toEqual({
			heading: "1 item needs attention",
		});
	});

	it("has one row per item, each a link to the page that shows its cause", () => {
		const rows = attentionMenu(ITEMS).filter(
			(row) => "label" in row && row.label.startsWith("title"),
		);
		expect(rows).toHaveLength(5);
		expect(rows.map((row) => ("href" in row ? row.href : null))).toEqual([
			"/machines/web01",
			"/machines/web02",
			"/disk/reserve",
			"/docker/tracker/logs",
			"/home",
		]);
	});
});
