import {
	AttentionItem,
	type BackupItemKind,
	type BackupItemState,
	type BackupItemView,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { itemsAttention } from "./attention.js";

function item(
	id: string,
	kind: BackupItemKind,
	name: string,
	state: BackupItemState,
): BackupItemView {
	return {
		id,
		kind,
		name,
		group:
			kind === "machine" ? "machines" : kind === "stack" ? "stacks" : "neo",
		state,
		running: false,
		enabled: true,
		schedule: {
			mode: "defaults",
			at: "03:30",
			days: [],
			retention: { daily: 7, weekly: 4, monthly: 6 },
		},
		nextRunAt: null,
		newest: null,
		repoBytes: null,
		strip: Array.from({ length: 28 }, () => "none" as const),
		links: {},
		repoBytesAt: null,
	} as BackupItemView;
}

const run = (items: BackupItemView[], repositoryConfigured = true) =>
	itemsAttention({
		items,
		errorOf: (id) => (id === "vm-a" ? "share lost" : null),
		repositoryConfigured,
	});

describe("backup attention items", () => {
	test("failed is an error, overdue a warning, protected and off say nothing", () => {
		const out = run([
			item("vm-a", "machine", "win", "failed"),
			item("vm-b", "machine", "haos", "overdue"),
			item("vm-c", "machine", "dev", "protected"),
			item("vm-d", "machine", "old", "off"),
			item("neo", "neo", "neo", "protected"),
		]);
		expect(out.map((i) => [i.id, i.level])).toEqual([
			["backup-failed:vm-a", "error"],
			["backup-overdue:vm-b", "warn"],
		]);
		expect(out[0]?.detail).toMatch(/share lost/);
		expect(out[0]?.href).toBe("/backups/item/vm-a");
	});

	test("a backup that left unreadable files out is a warning of its own, and a failed one is not told twice", () => {
		const out = itemsAttention({
			items: [
				item("srv-a", "server-project", "web", "protected"),
				item("srv-b", "server-project", "db", "failed"),
				item("srv-c", "server-project", "ok", "protected"),
			],
			errorOf: () => null,
			warningsOf: (id) => (id === "srv-c" ? 0 : 3),
			repositoryConfigured: true,
		});
		expect(out.map((i) => [i.id, i.level])).toEqual([
			["backup-failed:srv-b", "error"],
			["backup-warnings:srv-a", "warn"],
		]);
		expect(out[1]?.title).toBe(
			"Backup of web: 3 files were not copied (could not be read, or changed while being copied)",
		);
		expect(out[1]?.detail).toContain("previous copy of them, if any, is kept");
		expect(out[1]?.detail).toContain(
			"Files deleted on the server stay in the backup",
		);
		expect(AttentionItem.safeParse(out[1]).success).toBe(true);
	});

	test("never backed up is one grouped warning per kind that names the items", () => {
		const out = run([
			item("vm-a", "machine", "win", "never"),
			item("vm-b", "machine", "haos", "never"),
			item("stack-1", "stack", "app", "never"),
			item("neo", "neo", "neo", "protected"),
		]);
		expect(out).toMatchObject([
			{
				id: "backups-never:machine",
				level: "warn",
				title: "2 machines have never been backed up: win, haos",
				href: "/backups?filter=never",
			},
			{
				id: "backups-never:stack",
				title: "1 stack has never been backed up: app",
			},
		]);
	});

	test("neod itself never backed up: an error with a repository, one calm warning without", () => {
		const neo = item("neo", "neo", "neo", "never");
		expect(run([neo], true)).toMatchObject([
			{ id: "backup-never:neo", level: "error", href: "/backups/item/neo" },
		]);
		expect(run([neo], false)).toMatchObject([
			{
				id: "backups-not-set-up",
				level: "warn",
				title: "Backups are not set up: neod itself has no copy",
				href: "/backups/storage",
			},
		]);
	});

	test("every item is valid for the Home contract (ids, lengths, hrefs)", () => {
		const names = Array.from({ length: 40 }, (_, i) => `machine-number-${i}`);
		const out = run([
			item("vm-a", "machine", "x".repeat(200), "failed"),
			item("vm-b", "machine", "haos", "overdue"),
			item("neo", "neo", "neo", "failed"),
			...names.map((n, i) => item(`vm-${i}`, "machine", n, "never")),
		]);
		expect(out.length).toBeGreaterThan(3);
		for (const entry of out)
			expect(() => AttentionItem.parse(entry)).not.toThrow();
	});
});

describe("an incomplete backup (RB3 I3)", () => {
	test("is a warning with its own words, naming what is missing, not the overdue text", () => {
		const incomplete = {
			...item("stack-1", "stack", "photos", "incomplete"),
			missing: ["/srv/photos", "app_cache"],
		};
		const out = run([incomplete]);
		expect(out).toEqual([
			{
				id: "backup-incomplete:stack-1",
				level: "warn",
				title: "Part of the backup of photos is not there yet",
				detail:
					"Some parts are missing from the last backup: /srv/photos, app_cache. The next backup takes them; back it up now to be sure.",
				href: "/backups/item/stack-1",
			},
		]);
		expect(JSON.stringify(out)).not.toMatch(/overdue|due more than/);
	});
});

describe("an incomplete item of another server", () => {
	test("what did not fit into it is not said to have a switch", () => {
		const over = "3 more volumes or folders than the 100 of each an item holds";
		const [said] = run([
			{
				...item("srv-1-p1", "server-project", "box › notes", "incomplete"),
				missing: ["volume old_db", over],
				missingGone: ["volume old_db", over],
			},
		]);
		expect(said?.detail).toBe(
			`Cannot be copied: volume old_db. Switch it off under What is included if it is meant to be gone. Not included: ${over}.`,
		);
	});

	test("a Folders item names what waits for its next backup", () => {
		const [said] = run([
			{
				...item(
					"srv-1-folders",
					"server-folders",
					"box › Folders",
					"incomplete",
				),
				missing: ["folder /srv/new"],
			},
		]);
		expect(said?.title).toBe(
			"Part of box › Folders is waiting for its next backup",
		);
	});
});
