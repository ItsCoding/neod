import { CONFIRM_MESSAGE, DEFAULT_PLAN_OPTIONS, NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit as auditTable } from "../db/schema.js";
import { appRouter } from "./index.js";

const db = openDb(":memory:");
runMigrations(db);

// The Google Photos import is the owner's: an API token and the Assistant read counts (`view`) and nothing else; choosing the
// folders needs the confirmation.

const ID = "0123456789abcdef0123";
const CONNECT = {
	container: "immich-server-1",
	port: 2283,
	library: "" as const,
	key: "immich-key-0123456789",
};
const DIGEST = "a".repeat(64);
const calls: string[] = [];
const asked: unknown[] = [];
const service = {
	view: async () => ({
		available: true,
		reason: null,
		settings: null,
		archivePath: null,
		disk: null,
		survey: null,
		lastImport: null,
		active: null,
		audit: null,
		auditFailed: null,
		auditStale: false,
		plan: null,
		planFailed: null,
		applies: [],
		repairBlocked: null,
		immich: { connected: false, container: null, source: null, own: false },
	}),
	plan: async (input: unknown) => {
		asked.push(input);
		return { jobId: "abcdefghij04" };
	},
	planRows: (input: unknown) => {
		asked.push(input);
		return { rows: [], next: null };
	},
	apply: async () => {
		calls.push("apply");
		return { jobId: "abcdefghij05", applyId: ID };
	},
	undo: async () => {
		calls.push("undo");
		return { jobId: "abcdefghij06" };
	},
	recheck: async () => {
		calls.push("recheck");
		return { jobId: "abcdefghij07" };
	},
	immichTargets: async () => [],
	immichConnect: async () => void calls.push("immichConnect"),
	immichDisconnect: async () => void calls.push("immichDisconnect"),
	folders: async () => ({ path: "/srv/takeout", folders: [], disk: null }),
	createFolder: async () => void calls.push("createFolder"),
	setFolders: async () => void calls.push("setFolders"),
	survey: async () => ({ jobId: "abcdefghij01" }),
	import: async () => ({ jobId: "abcdefghij02" }),
	audit: async () => ({ jobId: "abcdefghij03" }),
	reportTiles: () => null,
	reportRows: (input: unknown) => {
		asked.push(input);
		return { rows: [], next: null, total: 0 };
	},
	stop: async () => void calls.push("stop"),
	parts: async () => null,
	duplicates: () => ({
		builtAt: 5000,
		scopes: {
			takeout: { groups: 1, extra: 1 },
			icloud: { groups: 2, extra: 2 },
			across: { groups: 0, extra: 0 },
		},
		immich: null,
		runs: [],
		connected: true,
		immichProject: "immich",
	}),
	duplicateGroups: (input: unknown) => {
		asked.push(input);
		return { groups: [], next: null, total: 0 };
	},
	duplicatesCheck: async () => {
		calls.push("dupCheck");
		return { jobId: "abcdefghij08" };
	},
	duplicatesStack: async () => {
		calls.push("dupStack");
		return { jobId: "abcdefghij09", runId: ID };
	},
	duplicatesUnstack: async () => {
		calls.push("dupUnstack");
		return { jobId: "abcdefghij10" };
	},
};

const ctx = (
	opts: {
		session?: object | null;
		apiToken?: object;
		assistant?: object;
		confirmed?: boolean;
		service?: boolean;
	} = {},
) =>
	({
		session: opts.session === null ? null : (opts.session ?? { id: "s1" }),
		apiToken: opts.apiToken,
		assistant: opts.assistant,
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1",
		services:
			opts.service === false
				? {}
				: { takeout: service, apiTokens: { isActive: () => true } },
		deps: {
			db,
			clock: () => 1,
			config: { features: ["docker"] },
			auth: {
				isActive: () => true,
				anyLive: () => true,
				consumeCritical: () => {
					if (!opts.confirmed) throw new NeoError("FORBIDDEN", CONFIRM_MESSAGE);
				},
			},
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	}) as unknown as Context;

const caller = (c: Context) => appRouter.createCaller(c).backups.takeout;
const folders = {
	source: { share: null, folder: "google" },
	archive: { share: null, folder: "copy" },
};

describe("backups.takeout router", () => {
	test("every procedure needs a session", async () => {
		const c = caller(ctx({ session: null }));
		for (const call of [
			() => c.view(),
			() => c.folders({ share: null, folder: "" }),
			() => c.createFolder({ share: null, folder: "x" }),
			() => c.setFolders(folders),
			() => c.survey(),
			() => c.import(),
			() => c.audit(),
			() => c.report.tiles(),
			() => c.report.rows({ category: "both" }),
			() => c.stop(),
			() => c.parts(),
			() => c.repair.plan({}),
			() => c.repair.rows({ planId: ID }),
			() => c.repair.start({ planId: ID, digest: DIGEST, first20: true }),
			() => c.repair.undo({ applyId: ID }),
			() => c.repair.recheck({ applyId: ID }),
			() => c.repair.immichTargets(),
			() => c.repair.immichConnect(CONNECT),
			() => c.repair.immichDisconnect(),
			() => c.duplicates.counts(),
			() => c.duplicates.groups({ scope: "takeout" }),
			() => c.duplicates.check(),
			() => c.duplicates.stack({ builtAt: 5000 }),
			() => c.duplicates.unstack({ runId: ID }),
		])
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("an API token and the Assistant read the counts and are refused everything else", async () => {
		for (const who of [
			{ apiToken: { id: "t" }, session: { id: "s", tokenId: "t" } },
			{ assistant: { runId: "r" } },
		]) {
			const c = caller(ctx(who));
			await expect(c.view()).resolves.toMatchObject({ available: true });
			for (const call of [
				() => c.parts(),
				() => c.folders({ share: null, folder: "" }),
				() => c.createFolder({ share: null, folder: "x" }),
				() => c.survey(),
				() => c.import(),
				() => c.audit(),
				() => c.report.tiles(),
				() => c.report.rows({ category: "both" }),
				() => c.stop(),
				() => c.repair.plan({}),
				() => c.repair.rows({ planId: ID }),
				() => c.repair.start({ planId: ID, digest: DIGEST, first20: true }),
				() => c.repair.undo({ applyId: ID }),
				() => c.repair.recheck({ applyId: ID }),
				() => c.repair.immichTargets(),
				() => c.repair.immichConnect(CONNECT),
				() => c.repair.immichDisconnect(),
				() => c.duplicates.groups({ scope: "takeout" }),
				() => c.duplicates.check(),
				() => c.duplicates.stack({ builtAt: 5000 }),
				() => c.duplicates.unstack({ runId: ID }),
			])
				await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
			// the counts hold no name: a token may read them
			await expect(c.duplicates.counts()).resolves.toMatchObject({
				builtAt: 5000,
			});
		}
	});

	test("choosing the folders needs the confirmation, and one confirmation lets one call through", async () => {
		calls.length = 0;
		await expect(caller(ctx()).setFolders(folders)).rejects.toThrow(
			CONFIRM_MESSAGE,
		);
		expect(calls).toEqual([]);
		await caller(ctx({ confirmed: true })).setFolders(folders);
		expect(calls).toEqual(["setFolders"]);
	});

	test("the owner at the panel can look, import and stop without a confirmation", async () => {
		const c = caller(ctx());
		await expect(c.survey()).resolves.toEqual({ jobId: "abcdefghij01" });
		await expect(c.import()).resolves.toEqual({ jobId: "abcdefghij02" });
		await expect(c.stop()).resolves.toEqual({ ok: true });
		await expect(c.parts()).resolves.toBeNull();
	});

	test("the owner at the panel reads the report and starts the audit", async () => {
		const c = caller(ctx());
		await expect(c.audit()).resolves.toEqual({ jobId: "abcdefghij03" });
		await expect(c.report.tiles()).resolves.toBeNull();
		await expect(
			c.report.rows({
				category: "date_differs",
				filter: { confidence: "high", year: 2020, kind: "photo" },
				after: { sort: 5, id: 7 },
				limit: 10,
			}),
		).resolves.toEqual({ rows: [], next: null, total: 0 });
		expect(asked.at(-1)).toMatchObject({
			category: "date_differs",
			filter: { confidence: "high", year: 2020, kind: "photo" },
			after: { sort: 5, id: 7 },
			limit: 10,
		});
	});

	test("the report's inputs are strict: a list that is not one, a page over 50, a filter that is not one", async () => {
		const c = caller(ctx());
		for (const input of [
			{ category: "everything" },
			{ category: "both", limit: 51 },
			{ category: "both", limit: 0 },
			{ category: "both", filter: { confidence: "certain" } },
			{ category: "both", filter: { year: 1800 } },
			{ category: "both", filter: { kind: "json" } },
			{ category: "both", filter: { name: "x" } },
			{ category: "both", after: { sort: 1.5, id: 1 } },
			{ category: "both", after: { sort: 1, id: -1 } },
			{ category: "both", extra: 1 },
		])
			await expect(c.report.rows(input as never)).rejects.toBeTruthy();
	});

	test("inputs are strict: a path with .. and a key that is not known are refused", async () => {
		const c = caller(ctx({ confirmed: true }));
		await expect(
			c.setFolders({
				...folders,
				source: { share: null, folder: "../etc" },
			}),
		).rejects.toBeTruthy();
		await expect(
			c.setFolders({ ...folders, extra: 1 } as never),
		).rejects.toBeTruthy();
	});

	test("the preview is made and read by the owner at the panel, with the defaults of D6 when nothing is asked", async () => {
		const c = caller(ctx());
		await expect(c.repair.plan({})).resolves.toEqual({ jobId: "abcdefghij04" });
		expect(asked.at(-1)).toEqual({ options: DEFAULT_PLAN_OPTIONS });
		await expect(
			c.repair.rows({ planId: ID, kind: "google" }),
		).resolves.toEqual({
			rows: [],
			next: null,
		});
		expect(asked.at(-1)).toMatchObject({
			planId: ID,
			kind: "google",
			after: null,
		});
	});

	test("applying and taking back need the second factor, and one confirmation lets one call through", async () => {
		calls.length = 0;
		const apply = { planId: ID, digest: DIGEST, first20: true };
		await expect(caller(ctx()).repair.start(apply)).rejects.toThrow(
			CONFIRM_MESSAGE,
		);
		await expect(caller(ctx()).repair.undo({ applyId: ID })).rejects.toThrow(
			CONFIRM_MESSAGE,
		);
		expect(calls).toEqual([]);
		const c = caller(ctx({ confirmed: true }));
		await expect(c.repair.start(apply)).resolves.toEqual({
			jobId: "abcdefghij05",
		});
		expect(calls).toEqual(["apply"]);
		await expect(c.repair.undo({ applyId: ID })).resolves.toEqual({
			jobId: "abcdefghij06",
		});
		expect(calls).toEqual(["apply", "undo"]);
		// asking Immich again changes Immich's view of the archive: it asks too
		await expect(caller(ctx()).repair.recheck({ applyId: ID })).rejects.toThrow(
			CONFIRM_MESSAGE,
		);
		await expect(c.repair.recheck({ applyId: ID })).resolves.toEqual({
			jobId: "abcdefghij07",
		});
		expect(calls).toEqual(["apply", "undo", "recheck"]);
	});

	test("connecting Immich needs the second factor; the key is in no audit line and no reply", async () => {
		calls.length = 0;
		await expect(caller(ctx()).repair.immichConnect(CONNECT)).rejects.toThrow(
			CONFIRM_MESSAGE,
		);
		await expect(caller(ctx()).repair.immichDisconnect()).rejects.toThrow(
			CONFIRM_MESSAGE,
		);
		expect(calls).toEqual([]);
		const c = caller(ctx({ confirmed: true }));
		await expect(c.repair.immichConnect(CONNECT)).resolves.toEqual({
			ok: true,
		});
		await expect(c.repair.immichDisconnect()).resolves.toEqual({ ok: true });
		expect(calls).toEqual(["immichConnect", "immichDisconnect"]);
		const rows = db
			.select()
			.from(auditTable)
			.all()
			.filter((r) => r.action.startsWith("backup.takeout.immich"));
		expect(rows.map((r) => r.action)).toEqual([
			"backup.takeout.immich.connect",
			"backup.takeout.immich.disconnect",
		]);
		expect(rows[0]?.detail).toMatchObject({ container: "immich-server-1" });
		expect(JSON.stringify(rows)).not.toContain(CONNECT.key);
	});

	test("the Immich connection's input is strict: a key is needed, nothing else goes in", async () => {
		const c = caller(ctx({ confirmed: true }));
		for (const input of [
			{ ...CONNECT, key: "" },
			{ container: CONNECT.container, port: 2283, library: "" },
			{ ...CONNECT, extra: 1 },
			{ ...CONNECT, container: "../x" },
			{ ...CONNECT, port: 0 },
			{ ...CONNECT, key: "k".repeat(513) },
		])
			await expect(c.repair.immichConnect(input as never)).rejects.toBeTruthy();
	});

	test("the audit trail of a repair has ids and counts, never a name", async () => {
		const c = caller(ctx({ confirmed: true }));
		await c.repair.plan({
			options: { ...DEFAULT_PLAN_OPTIONS, googleOnly: true },
		});
		await c.repair.start({ planId: ID, digest: DIGEST, first20: false });
		const rows = db
			.select()
			.from(auditTable)
			.all()
			.filter((r) => r.action.startsWith("backup.takeout.") && r.detail);
		const apply = rows.findLast((r) => r.action === "backup.takeout.apply");
		expect(apply?.detail).toEqual({ planId: ID, applyId: ID, first20: false });
		const plan = rows.findLast((r) => r.action === "backup.takeout.plan");
		expect(plan?.detail).toMatchObject({ options: { googleOnly: true } });
		expect(JSON.stringify(rows)).not.toMatch(/IMG_|\.jpg|\/srv/);
	});

	test("the repair's inputs are strict: a digest that is not one, an id with a path, an extra key", async () => {
		const c = caller(ctx({ confirmed: true }));
		for (const input of [
			{ planId: "../x", digest: DIGEST, first20: true },
			{ planId: ID, digest: "abc", first20: true },
			{ planId: ID, digest: DIGEST },
			{ planId: ID, digest: DIGEST, first20: true, extra: 1 },
		])
			await expect(c.repair.start(input as never)).rejects.toBeTruthy();
		await expect(c.repair.undo({ applyId: "x" })).rejects.toBeTruthy();
		await expect(c.repair.recheck({ applyId: "x" })).rejects.toBeTruthy();
		await expect(
			c.repair.undo({ applyId: ID, withoutImmich: "yes" } as never),
		).rejects.toBeTruthy();
		await expect(
			c.repair.undo({ applyId: ID, withoutImmich: true }),
		).resolves.toEqual({ jobId: "abcdefghij06" });
		const rows = db
			.select()
			.from(auditTable)
			.all()
			.filter((r) => r.action === "backup.takeout.undo");
		expect(rows.at(-1)?.detail).toMatchObject({ withoutImmich: true });
		await expect(
			c.repair.undo({ applyId: ID, close: "yes" } as never),
		).rejects.toBeTruthy();
		await expect(c.repair.undo({ applyId: ID, close: true })).resolves.toEqual({
			jobId: "abcdefghij06",
		});
		expect(
			db
				.select()
				.from(auditTable)
				.all()
				.filter((r) => r.action === "backup.takeout.undo")
				.at(-1)?.detail,
		).toMatchObject({ close: true, withoutImmich: false });
		await expect(
			c.repair.plan({ options: { dates: 1 } } as never),
		).rejects.toBeTruthy();
		await expect(c.repair.rows({ planId: ID, limit: 51 })).rejects.toBeTruthy();
	});

	test("a host without Docker says so in the view and refuses the rest", async () => {
		const c = caller(ctx({ service: false }));
		await expect(c.view()).resolves.toMatchObject({ available: false });
		await expect(c.survey()).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});
});

describe("backups.takeout.duplicates", () => {
	test("looking in Immich is the panel's, stacking and taking apart need the second factor and one confirmation lets one call through", async () => {
		calls.length = 0;
		await expect(caller(ctx()).duplicates.check()).resolves.toEqual({
			jobId: "abcdefghij08",
		});
		await expect(
			caller(ctx()).duplicates.stack({ builtAt: 5000 }),
		).rejects.toThrow(CONFIRM_MESSAGE);
		await expect(
			caller(ctx()).duplicates.unstack({ runId: ID }),
		).rejects.toThrow(CONFIRM_MESSAGE);
		expect(calls).toEqual(["dupCheck"]);
		const c = caller(ctx({ confirmed: true }));
		await expect(c.duplicates.stack({ builtAt: 5000 })).resolves.toEqual({
			jobId: "abcdefghij09",
		});
		await expect(c.duplicates.unstack({ runId: ID })).resolves.toEqual({
			jobId: "abcdefghij10",
		});
		expect(calls).toEqual(["dupCheck", "dupStack", "dupUnstack"]);
	});

	test("the inputs are strict: a scope that is not one, a page over the limit, a run id with a path, an extra key", async () => {
		const c = caller(ctx({ confirmed: true }));
		await expect(
			c.duplicates.groups({ scope: "everything" as never }),
		).rejects.toThrow();
		await expect(
			c.duplicates.groups({ scope: "takeout", limit: 1_000_000 }),
		).rejects.toThrow();
		await expect(
			c.duplicates.unstack({ runId: "../../etc" }),
		).rejects.toThrow();
		await expect(
			c.duplicates.stack({ builtAt: 5000, force: true } as never),
		).rejects.toThrow();
		await expect(
			c.duplicates.stack({ builtAt: -1 } as never),
		).rejects.toThrow();
	});

	test("the audit trail has ids, never a name", async () => {
		const c = caller(ctx({ confirmed: true }));
		await c.duplicates.check();
		await c.duplicates.stack({ builtAt: 5000 });
		await c.duplicates.unstack({ runId: ID });
		const rows = db
			.select()
			.from(auditTable)
			.all()
			.filter((r) => r.action.startsWith("backup.takeout.duplicates."));
		expect(rows.map((r) => r.action)).toEqual(
			expect.arrayContaining([
				"backup.takeout.duplicates.check",
				"backup.takeout.duplicates.stack",
				"backup.takeout.duplicates.unstack",
			]),
		);
		expect(rows.find((r) => r.action.endsWith(".stack"))?.detail).toMatchObject(
			{ runId: ID, builtAt: 5000 },
		);
		expect(JSON.stringify(rows)).not.toMatch(/IMG_|\.jpg|\/srv|immich-key/);
	});

	test("without the service the counts are empty and the rest says it is not there", async () => {
		const c = caller(ctx({ service: false }));
		await expect(c.duplicates.counts()).resolves.toMatchObject({
			builtAt: null,
			connected: false,
		});
		await expect(c.duplicates.check()).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});
});
