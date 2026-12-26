import { randomBytes } from "node:crypto";
import {
	AttentionItem,
	MEMORY_TIMELINE_DEFAULTS,
	type MemoryTimelineSettings,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { SecretStore } from "../../secrets/store.js";
import { createActivityKeys } from "../keys.js";
import { inWords, limitAttention } from "./attention.js";
import { type Activity, createActivity } from "./store.js";
import { type ActivityViews, createActivityViews } from "./views.js";

// The line under Attention about a Claude limit. Every value here is made up.
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RESET = NOW + 50 * HOUR;

let db: Db;
let clock: number;
let activity: Activity;
let views: ActivityViews;

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	clock = NOW;
	activity = createActivity({
		db,
		keys: createActivityKeys(new SecretStore(db, randomBytes(32), () => clock)),
		clock: () => clock,
	});
	views = createActivityViews({ db, activity, clock: () => clock });
	db.$client
		.prepare(
			"insert into memory_project (id, name, created_at) values ('p1', 'MARKERproject', 1)",
		)
		.run();
});
afterEach(() => db.$client.close());

const read = (percent: number, device = "laptop", at = NOW - HOUR / 2) =>
	activity.add({ device, project: "p1", session: "claude-1", full: true }, [
		{
			type: "limit",
			at,
			window: "seven_day",
			percent,
			resetsAt: RESET,
			account: "0123456789abcdef",
		},
	]);
const warn = (value: MemoryTimelineSettings["warn"]) =>
	views.setSettings({ ...MEMORY_TIMELINE_DEFAULTS, warn: value });
const items = () => limitAttention(views, () => clock)();

describe("the limit under Attention", () => {
	test("off says nothing", () => {
		read(99);
		warn("off");
		expect(items()).toEqual([]);
	});

	test("that it runs out early is said once per window, without a project", () => {
		// 80 % used after 5 days of 7, with 2 to go
		read(80);
		read(80, "desk", NOW - HOUR / 4);
		const [item, ...more] = items();
		expect(more).toEqual([]);
		expect(AttentionItem.parse(item)).toMatchObject({
			id: "memory-limit:1:seven_day",
			level: "warn",
			href: "/memory/usage",
		});
		expect(item?.title).toMatch(
			/^The weekly Claude limit is expected to be reached on \w+day (morning|afternoon|evening|night)$/,
		);
		expect(JSON.stringify(item)).not.toContain("MARKER");
	});

	test("a pace that lasts says nothing", () => {
		read(20);
		expect(items()).toEqual([]);
	});

	test("from 80 and from 90 percent used", () => {
		read(85);
		warn("80");
		expect(items()[0]?.title).toBe("85 % of the weekly Claude limit is used");
		warn("90");
		expect(items()).toEqual([]);
	});

	test("reached is said as reached", () => {
		read(100);
		expect(items()[0]?.title).toBe("The weekly Claude limit is reached");
	});

	test("gone when the reading is old, and after the reset", () => {
		read(99);
		expect(items()).toHaveLength(1);
		clock = NOW + 2 * HOUR;
		expect(items()).toEqual([]);
		clock = RESET + DAY;
		expect(items()).toEqual([]);
	});

	test("that it is reached stays said until the reset, however old the reading", () => {
		read(100);
		clock = NOW + 10 * HOUR;
		expect(items()[0]?.title).toBe("The weekly Claude limit is reached");
		clock = RESET + 1;
		expect(items()).toEqual([]);
	});

	test("the day and time of day are the owner's", () => {
		const at = Date.parse("2026-12-20T23:30:00Z");
		expect(inWords(at, "Europe/Berlin")).toBe("on Monday night");
		expect(inWords(at, "America/New_York")).toBe("on Sunday evening");
	});

	test("nothing while usage is not collected", () => {
		read(99);
		views.setSettings({
			...MEMORY_TIMELINE_DEFAULTS,
			collect: { ...MEMORY_TIMELINE_DEFAULTS.collect, usage: false },
		});
		expect(items()).toEqual([]);
	});
});
