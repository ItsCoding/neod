import type { AttentionItem } from "@neo/shared";
import { afterEach, expect, test } from "vitest";
import type { NotifyEvent } from "../notify/service.js";
import { attachServiceNotify } from "./notify.js";

const item = (id: string): AttentionItem => ({
	id,
	level: "error",
	title: "HTTPS gateway is not running",
	detail: "It failed.",
	href: "/settings/power",
});

let detach = () => {};
afterEach(() => detach());

test("two minutes down is a message, a shorter time or mere problems are none; what is over is taken back", async () => {
	let now = 0;
	let items = [item("service-down:caddy"), item("service-degraded:drop")];
	const told: [NotifyEvent[], unknown][] = [];
	const attached = attachServiceNotify({
		items: () => items,
		notify: {
			reconcile: async (events, opts) => void told.push([events, opts]),
		},
		clock: () => now,
	});
	detach = attached.detach;
	const look = async () => {
		await attached.look();
		return told.at(-1)?.[0].map((e) => [e.key, e.kind]);
	};
	expect(await look()).toEqual([]);
	now = 119_000;
	expect(await look()).toEqual([]);
	now = 120_000;
	expect(await look()).toEqual([["service.down:caddy", "service.down"]]);
	expect(told.at(-1)?.[1]).toEqual({ prefix: "service." });
	items = [];
	expect(await look()).toEqual([]);
	// down again later: it begins anew
	items = [item("service-down:caddy")];
	now = 200_000;
	expect(await look()).toEqual([]);
});
