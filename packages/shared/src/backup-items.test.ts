import { describe, expect, test } from "vitest";
import {
	BackupItemId,
	BackupsSummary,
	DumpRestoreInput,
	FolderCreateInput,
	HostFoldersConfig,
	ItemConfig,
	ItemRunsInput,
	ItemSchedule,
	itemTag,
	machineItemId,
	NEO_SELF_CONTENTS,
	RestorePointView,
	RestoreRequest,
	stackItemId,
} from "./backup-items.js";

const UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02";

describe("BackupItemId", () => {
	test("derives ids for existing subjects and accepts random ones", () => {
		for (const id of [
			"neo",
			machineItemId(UUID),
			stackItemId("abc123def456"),
			"fld-abc123def456",
			"srv-abc123def456-docs",
		])
			expect(BackupItemId.safeParse(id).success).toBe(true);
		for (const id of [
			"",
			"-neo",
			"Neo",
			"a_b",
			"a/b",
			"a b",
			"a".repeat(81),
			"a:b",
		])
			expect(BackupItemId.safeParse(id).success).toBe(false);
		expect(itemTag("neo")).toBe("item:neo");
	});
});

describe("ItemSchedule", () => {
	test("is a mode, a time, days and a retention", () => {
		const ok = {
			mode: "own",
			at: "02:30",
			days: [],
			retention: { daily: 7, weekly: 4, monthly: 6 },
		};
		expect(ItemSchedule.safeParse(ok).success).toBe(true);
		expect(ItemSchedule.safeParse({ ...ok, mode: "x" }).success).toBe(false);
		expect(ItemSchedule.safeParse({ ...ok, at: "25:00" }).success).toBe(false);
		expect(ItemSchedule.safeParse({ ...ok, extra: 1 }).success).toBe(false);
	});
});

describe("ItemConfig", () => {
	test("is discriminated by the kind", () => {
		expect(
			ItemConfig.safeParse({
				kind: "host-folders",
				paths: ["/etc"],
				excludes: [],
			}).success,
		).toBe(true);
		expect(ItemConfig.safeParse({ kind: "neo" }).success).toBe(true);
		expect(ItemConfig.safeParse({ kind: "nope" }).success).toBe(false);
		const stack = ItemConfig.parse({
			kind: "stack",
			stack: "web",
			volumes: [],
			projectDir: true,
			stopDuringBackup: false,
		});
		expect(stack).toMatchObject({ kind: "stack", bindMounts: [] });
	});

	test("host folders: 1 to 50 paths, at most 100 excludes, each path checked", () => {
		const base = { paths: ["/etc"], excludes: [] as string[] };
		expect(HostFoldersConfig.safeParse(base).success).toBe(true);
		expect(HostFoldersConfig.safeParse({ ...base, paths: [] }).success).toBe(
			false,
		);
		const many = Array.from({ length: 51 }, (_, i) => `/srv/p${i}`);
		expect(HostFoldersConfig.safeParse({ ...base, paths: many }).success).toBe(
			false,
		);
		expect(
			HostFoldersConfig.safeParse({ ...base, paths: many.slice(0, 50) })
				.success,
		).toBe(true);
		expect(
			HostFoldersConfig.safeParse({
				...base,
				excludes: Array.from({ length: 101 }, () => "*.tmp"),
			}).success,
		).toBe(false);
		for (const bad of ["/", "/proc/1", "/etc/../x", "/var/lib/neo", "rel"])
			expect(
				HostFoldersConfig.safeParse({ ...base, paths: [bad] }).success,
			).toBe(false);
	});

	test("a folder item is only made from host folders", () => {
		expect(
			FolderCreateInput.safeParse({
				name: "Etc",
				config: { kind: "host-folders", paths: ["/etc"], excludes: [] },
			}).success,
		).toBe(true);
		expect(
			FolderCreateInput.safeParse({ name: "Etc", config: { kind: "neo" } })
				.success,
		).toBe(false);
	});
});

describe("RestoreRequest", () => {
	const base = { itemId: "neo", pointId: "abcdef12", where: "copy" } as const;
	test("takes every what and every where of the contract", () => {
		for (const what of [
			{ kind: "whole" },
			{ kind: "volume", name: "data" },
			{ kind: "project-dir" },
			{ kind: "paths", paths: ["/a/b"] },
			{ kind: "dump", service: "db" },
		])
			expect(RestoreRequest.safeParse({ ...base, what }).success).toBe(true);
		for (const where of [
			"copy",
			"in-place",
			{ vm: "new", name: "restored", start: false },
			{ vm: "over", keepOld: true, firmware: "restore" },
		])
			expect(
				RestoreRequest.safeParse({ ...base, what: { kind: "whole" }, where })
					.success,
			).toBe(true);
	});

	test("refuses unknown shapes", () => {
		expect(
			RestoreRequest.safeParse({ ...base, what: { kind: "all" } }).success,
		).toBe(false);
		expect(
			RestoreRequest.safeParse({
				...base,
				what: { kind: "whole" },
				where: "elsewhere",
			}).success,
		).toBe(false);
		expect(
			RestoreRequest.safeParse({
				...base,
				what: { kind: "whole" },
				extra: true,
			}).success,
		).toBe(false);
	});
});

describe("ItemRunsInput", () => {
	test("limits the page to 200", () => {
		expect(ItemRunsInput.parse({}).limit).toBe(50);
		expect(ItemRunsInput.safeParse({ limit: 200 }).success).toBe(true);
		expect(ItemRunsInput.safeParse({ limit: 201 }).success).toBe(false);
		expect(ItemRunsInput.safeParse({ limit: 0 }).success).toBe(false);
	});
});

describe("BackupsSummary", () => {
	test("counts have every state", () => {
		const repository = {
			state: "ready",
			share: "nas",
			folder: "neo-backups/docker",
			bytes: null,
			snapshots: null,
			lastCheckAt: null,
			lastCheckOk: null,
		};
		const base = {
			running: 0,
			nextRun: null,
			repository,
			lastFailure: null,
			lastSuccess: null,
		};
		expect(
			BackupsSummary.safeParse({
				...base,
				counts: {
					protected: 1,
					incomplete: 0,
					overdue: 0,
					failed: 0,
					never: 0,
					off: 0,
					signin: 0,
				},
			}).success,
		).toBe(true);
		expect(
			BackupsSummary.safeParse({ ...base, counts: { protected: 1 } }).success,
		).toBe(false);
	});
});

describe("NEO_SELF_CONTENTS", () => {
	test("labels what is in neod's backup and what is left out", () => {
		expect(NEO_SELF_CONTENTS.included.map((e) => e.id)).toContain("database");
		expect(NEO_SELF_CONTENTS.included.map((e) => e.id)).toContain("vault-key");
		expect(NEO_SELF_CONTENTS.excluded.map((e) => e.id)).toContain("machines");
		for (const entry of [
			...NEO_SELF_CONTENTS.included,
			...NEO_SELF_CONTENTS.excluded,
		]) {
			expect(entry.label.length).toBeGreaterThan(0);
			expect(entry.detail.length).toBeGreaterThan(0);
		}
	});
});

describe("database dumps (B5)", () => {
	const stack = {
		kind: "stack",
		stack: "web",
		volumes: [],
		projectDir: true,
		stopDuringBackup: false,
	};
	test("a stack's configuration may carry the dumps; left out they are not touched", () => {
		expect(ItemConfig.parse(stack)).not.toHaveProperty("dumps");
		const parsed = ItemConfig.parse({
			...stack,
			dumps: [
				{ service: "db", engine: "postgres", enabled: true },
				{ service: "mail_db.1", engine: "mariadb", enabled: false },
			],
		});
		expect(parsed).toMatchObject({
			dumps: [{ service: "db" }, { service: "mail_db.1" }],
		});
	});

	test("only the three engines, a valid service name, at most 50", () => {
		const one = (d: Record<string, unknown>) =>
			ItemConfig.safeParse({ ...stack, dumps: [d] }).success;
		expect(one({ service: "db", engine: "postgres", enabled: true })).toBe(
			true,
		);
		expect(one({ service: "db", engine: "mysql", enabled: true })).toBe(true);
		expect(one({ service: "db", engine: "mongo", enabled: true })).toBe(false);
		expect(one({ service: "-db", engine: "postgres", enabled: true })).toBe(
			false,
		);
		expect(one({ service: "a b", engine: "postgres", enabled: true })).toBe(
			false,
		);
		const many = Array.from({ length: 51 }, (_, i) => ({
			service: `db${i}`,
			engine: "postgres",
			enabled: false,
		}));
		expect(ItemConfig.safeParse({ ...stack, dumps: many }).success).toBe(false);
	});

	test("read-only facts of a dump are optional and never secrets", () => {
		expect(
			ItemConfig.safeParse({
				...stack,
				dumps: [
					{
						service: "db",
						engine: "postgres",
						enabled: true,
						running: true,
						lastAt: 1,
						lastBytes: 10,
						lastError: null,
					},
				],
			}).success,
		).toBe(true);
	});

	test("dumpRestore input: file or load, the service named, nothing else", () => {
		const base = { id: "stack-abc", pointId: "abcdef12", service: "db" };
		expect(DumpRestoreInput.safeParse({ ...base, mode: "file" }).success).toBe(
			true,
		);
		expect(
			DumpRestoreInput.safeParse({ ...base, mode: "load", confirm: "db" })
				.success,
		).toBe(true);
		expect(
			DumpRestoreInput.safeParse({ ...base, mode: "replace" }).success,
		).toBe(false);
		expect(
			DumpRestoreInput.safeParse({ ...base, mode: "file", password: "x" })
				.success,
		).toBe(false);
		expect(
			DumpRestoreInput.safeParse({ ...base, service: "../x", mode: "file" })
				.success,
		).toBe(false);
	});

	test("a whole restore may ask for the dumps to be loaded after the files", () => {
		const request = {
			itemId: "stack-abc",
			pointId: "abcdef12",
			where: "in-place",
			confirm: "web",
		};
		expect(
			RestoreRequest.safeParse({
				...request,
				what: { kind: "whole", loadDumps: true },
			}).success,
		).toBe(true);
		expect(
			RestoreRequest.safeParse({ ...request, what: { kind: "whole" } }).success,
		).toBe(true);
	});

	test("a restore point may list its dumps and whether its files were copied stopped", () => {
		expect(
			RestorePointView.safeParse({
				pointId: "a",
				at: 1,
				bytes: null,
				consistency: null,
				verifiedAt: null,
				snapshotId: "a",
				folder: null,
				dumps: ["db"],
				filesStopped: false,
			}).success,
		).toBe(true);
	});
});
