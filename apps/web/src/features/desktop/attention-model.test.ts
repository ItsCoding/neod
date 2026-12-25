import type { AttentionItem } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { attentionByApp, attentionMenu, dockBadges } from "./attention-model";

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
