import { CONFIRM_MESSAGE, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { APP_COMPOSE } from "../backups/docker/test-support.js";
import { type ItemsRig, itemsRig } from "../backups/items/test-support.js";
import type { Context } from "../context.js";
import { audit } from "../db/schema.js";
import { appRouter } from "./index.js";

let t: ItemsRig;
beforeEach(async () => {
	t = await itemsRig();
});
afterEach(async () => {
	await t.close();
});

const ctx = (opts: { session?: boolean; service?: boolean } = {}) =>
	({
		session: opts.session === false ? null : { id: "s1", ownerId: "owner" },
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1",
		services: opts.service === false ? {} : { backupItems: t.items },
		deps: {
			db: t.rig.h.db,
			clock: () => t.rig.h.now.value,
			config: { features: ["docker", "docker.backups"] },
			auth: { isActive: () => true },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	}) as unknown as Context;

const caller = (c: Context = ctx()) => appRouter.createCaller(c).backups.items;

describe("backups.items router (B1)", () => {
	test("every procedure needs a session", async () => {
		const c = caller(ctx({ session: false }));
		const calls: (() => Promise<unknown>)[] = [
			() => c.list(),
			() => c.get({ id: "neo" }),
			() => c.summary(),
			() => c.runs({}),
			() => c.points({ id: "neo" }),
			() => c.config({ id: "neo" }),
			() => c.runNow({ id: "neo" }),
			() => c.runAll(),
			() => c.setEnabled({ id: "neo", enabled: true }),
			() => c.setSchedule({ id: "neo", schedule: null }),
			() => c.setConfig({ id: "neo", config: { kind: "neo" } } as never),
			() =>
				c.restore({
					itemId: "neo",
					pointId: "p",
					what: { kind: "whole" },
					where: "copy",
				} as never),
			() => c.deletePoint({ id: "neo", pointId: "p" }),
			() => c.setNote({ id: "neo", runId: "r", note: "x", keep: "auto" }),
			() =>
				c.dumpRestore({
					id: "stack-x",
					pointId: "abcdef12",
					service: "db",
					mode: "file",
				}),
			() => c.verify({ id: "neo" }),
			() => c.defaults.get(),
			() =>
				c.defaults.set({
					group: "neo",
					schedule: {
						at: "03:00",
						days: [],
						retention: { daily: 1, weekly: 1, monthly: 1 },
					},
				}),
			() =>
				c.folders.create({
					name: "x",
					config: { kind: "host-folders", paths: ["/etc"], excludes: [] },
				}),
			() => c.folders.remove({ id: "fld-x", confirm: "x" }),
			() => c.storage(),
		];
		for (const call of calls)
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("browsing, downloading and the comparison need a session, and their inputs are strict (B4)", async () => {
		const out = caller(ctx({ session: false }));
		const point = { id: "stack-x", pointId: "abcd1234" };
		await expect(out.browse({ ...point, path: "/data" })).rejects.toMatchObject(
			{ code: "UNAUTHORIZED" },
		);
		await expect(
			out.downloadLink({ ...point, paths: ["/data/a"] }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await expect(out.changes(point)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		const c = caller();
		for (const path of ["data", "/data/../etc", "/data//a", "/data/a/", ""])
			await expect(c.browse({ ...point, path })).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		// (the inputs of downloadLink are strict in the shared tests; its transport rule needs the terminal's context)
		await expect(
			c.changes({ ...point, paths: ["/data/../a"] }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.restore({
				itemId: "stack-x",
				pointId: "abcd1234",
				what: { kind: "paths", paths: ["/data/../etc/passwd"] },
				where: "copy",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("the browse procedures answer unavailable where nothing was set up to browse", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const stack = (await caller().list()).find((i) => i.kind === "stack");
		await expect(
			caller().browse({
				id: stack?.id ?? "",
				pointId: "abcd1234",
				path: "/data",
			}),
		).rejects.toMatchObject({ cause: { code: "UNAVAILABLE" } });
	});

	test("is unavailable when the service is missing", async () => {
		const c = caller(ctx({ service: false }));
		await expect(c.list()).rejects.toMatchObject({
			cause: { code: "UNAVAILABLE" },
		});
		await expect(c.summary()).rejects.toMatchObject({
			cause: { code: "UNAVAILABLE" },
		});
	});

	test("inputs are strict: bad ids, extra keys, a limit over 200", async () => {
		const c = caller();
		await expect(c.get({ id: "Not An Id" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(c.get({ id: "../etc" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(c.runs({ limit: 201 })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(c.runs({ limit: 0 })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(c.get({ id: "neo", extra: 1 } as never)).rejects.toMatchObject(
			{ code: "BAD_REQUEST" },
		);
		await expect(
			c.setEnabled({ id: "neo", enabled: "yes" } as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.folders.create({
				name: "x",
				config: { kind: "host-folders", paths: ["relative"], excludes: [] },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("lists, reads and answers for items that exist; an unknown id is not found", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const list = await caller().list();
		expect(list.map((i) => i.kind).sort()).toEqual(["neo", "stack"]);
		const summary = await caller().summary();
		expect(summary.counts.never).toBe(2);
		expect((await caller().runs({})).length).toBe(0);
		await expect(caller().get({ id: "nope" })).rejects.toMatchObject({
			cause: { code: "NOT_FOUND" },
		});
		expect((await caller().defaults.get()).neo.at).toBe("02:30");
		expect((await caller().storage()).repository.state).toBe("ready");
	});

	test("setConfig refuses the configuration of another kind", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const stack = (await caller().list()).find((i) => i.kind === "stack");
		await expect(
			caller().setConfig({
				id: stack?.id ?? "",
				config: { kind: "host-folders", paths: ["/etc"], excludes: [] },
			}),
		).rejects.toMatchObject({ cause: { code: "INVALID" } });
	});

	test("a folder item is made and removed with its name, and changes are audited without paths", async () => {
		const dir = t.folder("docs", { "a.txt": "x" });
		const made = await caller().folders.create({
			name: "Docs",
			config: { kind: "host-folders", paths: [dir], excludes: [] },
		});
		await expect(
			caller().folders.remove({ id: made.id, confirm: "docs" }),
		).rejects.toMatchObject({ cause: { code: "INVALID" } });
		await caller().folders.remove({ id: made.id, confirm: "Docs" });
		const rows = t.rig.h.db.select().from(audit).all();
		expect(rows.map((r) => r.action)).toEqual([
			"backup.item.folders.create",
			"backup.item.folders.remove",
		]);
		expect(JSON.stringify(rows)).not.toContain(dir);
	});

	test("restoring a stack in place without its name is refused before anything runs", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const stack = (await caller().list()).find((i) => i.kind === "stack");
		await expect(
			caller().restore({
				itemId: stack?.id ?? "",
				pointId: "whatever",
				what: { kind: "project-dir" },
				where: "in-place",
			}),
		).rejects.toMatchObject({ cause: { code: "INVALID" } });
	});
});

describe("restoring neod in place needs the sign-in confirmation (final review I3)", () => {
	// a confirmation the call can consume, once, like `Auth.consumeCritical`
	function confirmable(session: Record<string, unknown> | null = null) {
		let confirmations = 0;
		const consumed: unknown[] = [];
		const c = ctx() as unknown as {
			session: unknown;
			apiToken?: unknown;
			assistant?: unknown;
			deps: { auth: Record<string, unknown> };
		};
		if (session) c.session = session;
		c.deps.auth.consumeCritical = (s: unknown) => {
			consumed.push(s);
			if (confirmations === 0) throw new NeoError("FORBIDDEN", CONFIRM_MESSAGE);
			confirmations -= 1;
		};
		return {
			ctx: c as unknown as Context,
			confirm: () => {
				confirmations += 1;
			},
			consumed,
		};
	}
	const neoInPlace = {
		itemId: "neo",
		pointId: "abcd1234",
		what: { kind: "whole" },
		where: "in-place",
		confirm: "neo",
	} as const;
	const started = { jobId: "abcdef123456" };

	test("a panel session without a fresh confirmation is refused, and nothing is restored", async () => {
		const restore = vi.spyOn(t.items, "restore").mockResolvedValue(started);
		const c = confirmable();
		await expect(caller(c.ctx).restore(neoInPlace)).rejects.toMatchObject({
			message: CONFIRM_MESSAGE,
		});
		expect(restore).not.toHaveBeenCalled();
	});

	test("one confirmation lets one in-place restore through", async () => {
		const restore = vi.spyOn(t.items, "restore").mockResolvedValue(started);
		const c = confirmable();
		c.confirm();
		await expect(caller(c.ctx).restore(neoInPlace)).resolves.toMatchObject(
			started,
		);
		expect(restore).toHaveBeenCalledTimes(1);
		await expect(caller(c.ctx).restore(neoInPlace)).rejects.toMatchObject({
			message: CONFIRM_MESSAGE,
		});
		expect(restore).toHaveBeenCalledTimes(1);
	});

	test("an API token and an Assistant run never pass, whatever confirmation is there", async () => {
		const restore = vi.spyOn(t.items, "restore").mockResolvedValue(started);
		for (const who of ["token", "assistant"] as const) {
			const c = confirmable();
			c.confirm();
			if (who === "token")
				(c.ctx as unknown as Record<string, unknown>).apiToken = { id: "t1" };
			else
				(c.ctx as unknown as Record<string, unknown>).assistant = {
					runId: "r1",
				};
			await expect(caller(c.ctx).restore(neoInPlace)).rejects.toMatchObject({
				message: CONFIRM_MESSAGE,
			});
			expect(c.consumed).toEqual([]);
		}
		expect(restore).not.toHaveBeenCalled();
	});

	test("a copy of neod and an in-place restore of another item need no confirmation", async () => {
		const restore = vi.spyOn(t.items, "restore").mockResolvedValue(started);
		const c = confirmable();
		await caller(c.ctx).restore({ ...neoInPlace, where: "copy" });
		await t.rig.deploy("app", APP_COMPOSE);
		const stack = (await caller().list()).find((i) => i.kind === "stack");
		await caller(c.ctx).restore({
			itemId: stack?.id ?? "",
			pointId: "abcd1234",
			what: { kind: "project-dir" },
			where: "in-place",
		});
		expect(restore).toHaveBeenCalledTimes(2);
		expect(c.consumed).toEqual([]);
	});
});

describe("backups.items.dumpRestore (B5)", () => {
	const COMPOSE =
		"services:\n  db:\n    image: postgres:16\n    volumes:\n      - pg:/var/lib/postgresql/data\nvolumes:\n  pg: {}\n";

	async function backedUp() {
		await t.rig.deploy("shop", COMPOSE);
		const view = (await caller().list()).find((i) => i.name === "shop");
		const id = view?.id as string;
		const config = await caller().config({ id });
		if (config.kind !== "stack") throw new Error("not a stack");
		await caller().setConfig({
			id,
			config: {
				...config,
				dumps: [{ service: "db", engine: "postgres", enabled: true }],
			},
		});
		const started = await caller().runNow({ id });
		await t.rig.done(started.jobId);
		t.rig.h.now.value += 60_000;
		const [point] = await caller().points({ id });
		return { id, pointId: point?.pointId ?? "" };
	}

	test("as a file starts a job and is audited without paths or contents", async () => {
		const { id, pointId } = await backedUp();
		const started = await caller().dumpRestore({
			id,
			pointId,
			service: "db",
			mode: "file",
		});
		await t.rig.done(started.jobId);
		expect(t.rig.h.jobs.get(started.jobId)?.state).toBe("succeeded");
		const rows = t.rig.h.db.select().from(audit).all();
		expect(rows.map((r) => r.action)).toContain("backup.item.dump.file");
	});

	test("a load needs the service typed and the job does not start without it", async () => {
		const { id, pointId } = await backedUp();
		const before = t.rig.h.jobs.list({}).length;
		await expect(
			caller().dumpRestore({ id, pointId, service: "db", mode: "load" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller().dumpRestore({
				id,
				pointId,
				service: "db",
				mode: "load",
				confirm: "shop",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(t.rig.h.jobs.list({}).length).toBe(before);
		const started = await caller().dumpRestore({
			id,
			pointId,
			service: "db",
			mode: "load",
			confirm: "db",
		});
		await t.rig.done(started.jobId);
		expect(t.rig.h.jobs.get(started.jobId)?.state).toBe("succeeded");
		expect(
			t.rig.h.db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("backup.item.dump.load");
	});

	test("the configuration never carries a credential", async () => {
		const { id } = await backedUp();
		const config = JSON.stringify(await caller().config({ id }));
		expect(config).not.toMatch(/pass(word)?["']?\s*:/i);
	});
});

describe("iCloud and the callers that are not the panel", () => {
	const fake = () => ({
		get: vi.fn(() => ({ kind: "icloud" })),
		getConfig: vi.fn(async () => ({ kind: "icloud" })),
		list: vi.fn(() => []),
		runNow: vi.fn(async () => ({ jobId: "abcdefghijkl" })),
		runAll: vi.fn(async () => ({ started: 0, queued: 0 })),
	});
	const via = (service: ReturnType<typeof fake>, extra: object = {}) =>
		appRouter.createCaller({
			...ctx(),
			services: { backupItems: service },
			...extra,
		} as unknown as Context).backups.items;

	test("an API token or the Assistant starts no iCloud run, which could ask Apple for a code", async () => {
		for (const extra of [{ apiToken: { id: "t1" } }, { assistant: {} }]) {
			const service = fake();
			await expect(
				via(service, extra).runNow({ id: "icloud" }),
			).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			expect(service.runNow).not.toHaveBeenCalled();
			await via(service, extra).runAll();
			expect(service.runAll).toHaveBeenCalledWith({ skip: ["icloud"] });
		}
	});

	test("the panel starts it, and run-all leaves nothing out", async () => {
		const service = fake();
		await via(service).runNow({ id: "icloud" });
		expect(service.runNow).toHaveBeenCalledWith("icloud", {});
		await via(service).runAll();
		expect(service.runAll).toHaveBeenCalledWith({});
	});
});

describe("notes of single backups", () => {
	test("a note is one line of at most 120 characters, and the choice one of the offered", async () => {
		const c = caller();
		const bad = [
			{ note: "two\nlines", keep: "auto" },
			{ note: "x".repeat(121), keep: "auto" },
			{ note: "bell\u0007", keep: "auto" },
			{ note: "x", keep: "1y" },
		];
		for (const value of bad) {
			await expect(
				c.setNote({ id: "neo", runId: "r", ...value } as never),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			await expect(
				c.runNow({ id: "neo", ...value } as never),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
	});

	test("Back up now keeps the note with the backup, and a later change is audited without the text", async () => {
		const dir = t.folder("docs", { "a.txt": "x" });
		const view = await caller().folders.create({
			name: "Documents",
			config: { kind: "host-folders", paths: [dir], excludes: [] },
		});
		const { jobId } = await caller().runNow({
			id: view.id,
			note: "before v5 upgrade",
			keep: "forever",
		});
		await t.rig.done(jobId);
		const [run] = await caller().runs({ itemId: view.id });
		expect(run).toMatchObject({
			note: "before v5 upgrade",
			keep: "forever",
			keptUntil: "forever",
		});
		expect(await caller().points({ id: view.id })).toMatchObject([
			{ note: "before v5 upgrade" },
		]);
		await caller().setNote({
			id: view.id,
			runId: run?.id as string,
			note: "  a secret plan  ",
			keep: "30d",
		});
		const [changed] = await caller().runs({ itemId: view.id });
		expect(changed).toMatchObject({
			note: "a secret plan",
			keep: "30d",
			keptUntil: (run?.startedAt as number) + 30 * 86_400_000,
		});
		const written = t.rig.h.db.select().from(audit).all();
		expect(written.some((a) => a.action === "backup.item.note")).toBe(true);
		expect(JSON.stringify(written)).not.toContain("secret plan");
	});

	test("one the owner started says when it goes, a scheduled one says nothing; an empty note removes it", async () => {
		const dir = t.folder("docs", { "a.txt": "x" });
		const view = await caller().folders.create({
			name: "Documents",
			config: { kind: "host-folders", paths: [dir], excludes: [] },
		});
		const driver = t.items.registry.require("host-folders");
		for (const trigger of ["scheduled", "manual"] as const) {
			const { jobId } = await driver.start(view.id, trigger);
			await t.rig.done(jobId);
			t.rig.h.now.value += 60_000;
		}
		const [manual, scheduled] = await caller().runs({ itemId: view.id });
		expect(manual?.keptUntil).toBeGreaterThan(t.rig.h.now.value);
		expect(manual?.keep).toBeUndefined();
		expect(scheduled?.keptUntil).toBeUndefined();
		const id = scheduled?.id as string;
		await caller().setNote({ id: view.id, runId: id, note: "n", keep: "auto" });
		await caller().setNote({ id: view.id, runId: id, note: "", keep: "auto" });
		expect(t.items.notes.all().size).toBe(0);
	});

	test("a backup that failed, is gone or belongs to another item takes no note", async () => {
		const dir = t.folder("docs", { "a.txt": "x" });
		const make = (name: string) =>
			caller().folders.create({
				name,
				config: { kind: "host-folders", paths: [dir], excludes: [] },
			});
		const [a, b] = [await make("A"), await make("B")];
		const { jobId } = await caller().runNow({ id: a.id });
		await t.rig.done(jobId);
		const [run] = await caller().runs({ itemId: a.id });
		const set = (id: string, runId: string) =>
			caller().setNote({ id, runId, note: "x", keep: "forever" });
		await expect(set(b.id, run?.id as string)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		t.items.ledger.record({
			itemId: a.id,
			kind: "backup",
			trigger: "scheduled",
			result: "failed",
			error: "no",
		});
		const failed = (await caller().runs({ itemId: a.id })).find(
			(r) => r.result === "failed",
		);
		await expect(set(a.id, failed?.id as string)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		t.rig.h.db.$client.exec("update backup_run set pruned = 1");
		await expect(set(a.id, run?.id as string)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(t.items.notes.all().size).toBe(0);
	});

	test("a stack's backup takes its note from Back up now too", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const [stack] = (await caller().list()).filter((i) => i.kind === "stack");
		const id = stack?.id as string;
		const { jobId } = await caller().runNow({ id, note: "v4", keep: "7d" });
		await t.rig.done(jobId);
		const [run] = await caller().runs({ itemId: id });
		expect(run).toMatchObject({ note: "v4", keep: "7d" });
		expect(await caller().points({ id })).toMatchObject([{ note: "v4" }]);
	});

	test("a noted backup stays in the item's list when it is older than the newest page", async () => {
		const dir = t.folder("docs", { "a.txt": "x" });
		const view = await caller().folders.create({
			name: "Documents",
			config: { kind: "host-folders", paths: [dir], excludes: [] },
		});
		const ids: string[] = [];
		for (let i = 0; i < 4; i++) {
			const { jobId } = await caller().runNow({
				id: view.id,
				...(i === 0 ? { note: "before v5", keep: "forever" } : {}),
			});
			await t.rig.done(jobId);
			t.rig.h.now.value += 60_000;
			t.items.ledger.settle();
			ids.push(t.items.ledger.list({ itemId: view.id, limit: 1 })[0]?.id ?? "");
		}
		const listed = await caller().runs({ itemId: view.id, limit: 2 });
		expect(listed.map((run) => run.id)).toEqual([ids[3], ids[2], ids[0]]);
	});

	test("Back up now says when the note could not be saved", async () => {
		const dir = t.folder("docs", { "a.txt": "x" });
		const view = await caller().folders.create({
			name: "Documents",
			config: { kind: "host-folders", paths: [dir], excludes: [] },
		});
		t.rig.h.db.$client.exec(
			"create trigger no_note before insert on backup_note begin select raise(abort, 'full'); end",
		);
		const started = await caller().runNow({ id: view.id, note: "v4" });
		expect(started.noteSaved).toBe(false);
		await t.rig.done(started.jobId);
		const plain = await caller().runNow({ id: view.id });
		expect(plain.noteSaved).toBeUndefined();
		await t.rig.done(plain.jobId);
	});

	test("an iCloud archive takes no note", async () => {
		await expect(
			caller().setNote({ id: "icloud", runId: "r", note: "x", keep: "auto" }),
		).rejects.toBeInstanceOf(Error);
	});
});
