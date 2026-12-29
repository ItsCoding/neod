import type { AttentionItem } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { NotifyEvent } from "../notify/service.js";
import { attachDiskNotify } from "./notify.js";

// The drive and data disk items of Home become messages: which one, after how long, and on which channel.

const item = (id: string, title = "t"): AttentionItem => ({
	id,
	level: "error",
	title,
	detail: "What to do.",
	href: "/disk/drives",
});

const rig = () => {
	const state = { items: [] as AttentionItem[], now: 1_000 };
	const sent: NotifyEvent[][] = [];
	const prefixes: (string | undefined)[] = [];
	const watch = attachDiskNotify({
		items: () => state.items,
		notify: {
			reconcile: async (events, opts) => {
				sent.push(events);
				prefixes.push(opts?.prefix);
			},
		},
		clock: () => state.now,
		tickMs: 3_600_000,
		startMs: 3_600_000,
	});
	const look = async () => {
		await watch.look();
		return sent.at(-1) ?? [];
	};
	return { state, look, prefixes, watch };
};

describe("messages about drives", () => {
	test("a failing drive is told by mail and push at once, early wear by mail alone, a week apart", async () => {
		const r = rig();
		r.state.items = [
			item("drive-failing:local:abc", "Films is failing"),
			item("drive-warning:local:def", "Old has a warning"),
			item("drive-short-life:box2:ghi", "Tiny lasts less than a year"),
			item("disk-full:/srv"),
		];
		expect(await r.look()).toEqual([
			{
				key: "disk.failing:local:abc",
				kind: "disk.failing",
				title: "Films is failing",
				body: "What to do.",
				href: "/disk/drives",
			},
			{
				key: "disk.wear:local:def",
				kind: "disk.wear",
				title: "Old has a warning",
				body: "What to do.",
				href: "/disk/drives",
				only: "email",
				remindMs: 7 * 24 * 3_600_000,
			},
			{
				key: "disk.wear:box2:ghi",
				kind: "disk.wear",
				title: "Tiny lasts less than a year",
				body: "What to do.",
				href: "/disk/drives",
				only: "email",
				remindMs: 7 * 24 * 3_600_000,
			},
		]);
		expect(r.prefixes).toEqual(["disk."]);
		r.watch.detach();
	});

	test("a data disk is told as missing once it has been gone for two minutes, under one name whatever is wrong", async () => {
		const r = rig();
		r.state.items = [item("data-disk-missing:disk1", "Films is missing")];
		expect(await r.look()).toEqual([]);
		r.state.now += 60_000;
		expect(await r.look()).toEqual([]);
		r.state.items = [item("data-disk-failed:disk1", "Films did not connect")];
		r.state.now += 61_000;
		expect(await r.look()).toMatchObject([
			{ key: "disk.missing:disk1", kind: "disk.missing" },
		]);
		// back for a moment: the two minutes start again
		r.state.items = [];
		await r.look();
		r.state.items = [item("data-disk-wrong:disk1")];
		expect(await r.look()).toEqual([]);
		r.state.items = [item("data-disk-errors:disk1")];
		r.state.now += 121_000;
		expect(await r.look()).toMatchObject([{ key: "disk.missing:disk1" }]);
		r.watch.detach();
	});

	test("what is not one of these is not told", async () => {
		const r = rig();
		r.state.items = [
			item("data-disk-readonly:disk1"),
			item("data-disk-not-finished:disk2"),
		];
		r.state.now += 3_600_000;
		expect(await r.look()).toEqual([]);
		r.watch.detach();
	});
});
