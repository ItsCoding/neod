import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { BackupItemView, StackItemConfig } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { waitFor } from "../../stacks/test-support.js";
import { type ItemsRig, itemsRig } from "../items/test-support.js";

const COMPOSE =
	"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n  db:\n    image: postgres:16\n    volumes:\n      - pg:/var/lib/postgresql/data\nvolumes:\n  pg: {}\n";

let t: ItemsRig;
beforeEach(async () => {
	t = await itemsRig();
});
afterEach(async () => {
	await t.close();
});

const item = (): BackupItemView =>
	t.items.list().find((i) => i.name === "shop") as BackupItemView;

async function config(): Promise<StackItemConfig & { kind: "stack" }> {
	const c = await t.items.getConfig(item().id);
	if (c.kind !== "stack") throw new Error("not a stack");
	return c as StackItemConfig & { kind: "stack" };
}

/** A stack with a web service and a database whose dump is switched on, and one backup of it. */
async function backedUp() {
	await t.rig.deploy("shop", COMPOSE);
	const c = await config();
	await t.items.setConfig(item().id, {
		...c,
		dumps: [{ service: "db", engine: "postgres", enabled: true }],
	});
	t.rig.databases.setRows(await dbId(), ["order-1", "order-2"]);
	const { jobId } = await t.items.runNow(item().id);
	await t.rig.done(jobId);
	expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
	t.rig.h.now.value += 60_000;
	const [point] = await t.items.points(item().id);
	return { pointId: point?.pointId ?? "", point };
}

const states = async () =>
	Object.fromEntries(
		(await t.rig.h.host.docker.containers({ project: "shop", all: true })).map(
			(c) => [c.service, c.state],
		),
	);
const dbId = async () =>
	(await t.rig.h.host.docker.containers({ project: "shop", all: true })).find(
		(c) => c.service === "db",
	)?.id as string;

describe("the dumps of a stack item", () => {
	test("the configuration lists the databases, off until switched on, and keeps the rest when saved", async () => {
		await t.rig.deploy("shop", COMPOSE);
		const c = await config();
		expect(c.dumps).toEqual([
			{
				service: "db",
				engine: "postgres",
				enabled: false,
				running: true,
				lastAt: null,
				lastBytes: null,
				lastError: null,
			},
		]);
		// a client that does not send the dumps leaves them as they are
		const { dumps: _omit, ...without } = c;
		await t.items.setConfig(item().id, {
			...c,
			dumps: [{ service: "db", engine: "postgres", enabled: true }],
		});
		await t.items.setConfig(item().id, { ...without, projectDir: false });
		const after = await config();
		expect(after.projectDir).toBe(false);
		expect(after.dumps?.[0]).toMatchObject({ service: "db", enabled: true });
		expect(after.volumes).toEqual(c.volumes);
	});

	test("a service that is not a database cannot be switched on, and read-only facts are ignored", async () => {
		await t.rig.deploy("shop", COMPOSE);
		const c = await config();
		await expect(
			t.items.setConfig(item().id, {
				...c,
				dumps: [{ service: "web", engine: "postgres", enabled: true }],
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		await t.items.setConfig(item().id, {
			...c,
			dumps: [
				{
					service: "db",
					engine: "mariadb",
					enabled: true,
					lastError: "forged",
					lastBytes: 99,
				},
			],
		});
		expect((await config()).dumps?.[0]).toMatchObject({
			engine: "postgres",
			enabled: true,
			lastError: null,
			lastBytes: null,
		});
	});

	test("a restore point lists its dumps and says the files were copied with the stack stopped", async () => {
		const { point } = await backedUp();
		expect(point).toMatchObject({ dumps: ["db"], filesStopped: true });
	});

	test("saving the stack's volumes does not lose the dump switches or their results", async () => {
		await backedUp();
		const c = await config();
		await t.rig.service.setStackConfig({
			stack: c.stack,
			volumes: c.volumes,
			projectDir: c.projectDir,
			stopDuringBackup: c.stopDuringBackup,
		});
		expect((await config()).dumps?.[0]).toMatchObject({
			enabled: true,
			lastBytes: expect.any(Number),
		});
	});
});

describe("restoring a dump as a file", () => {
	test("copies it into a new folder of the restore area, named for the stack and service", async () => {
		const { pointId } = await backedUp();
		const started = await t.items.restore({
			itemId: item().id,
			pointId,
			what: { kind: "dump", service: "db" },
			where: "copy",
		});
		await t.rig.done(started.jobId);
		const job = t.rig.h.jobs.get(started.jobId);
		expect(job?.state).toBe("succeeded");
		const folder = String(job?.result?.restoredTo);
		expect(folder.startsWith(t.restoredRoot)).toBe(true);
		expect(folder).toMatch(/shop-db-dump-\d{8}-\d{4}$/);
		const file = join(folder, "db.sql.gz");
		expect(gunzipSync(readFileSync(file)).toString()).toContain(
			"INSERT order-1;",
		);
		expect(existsSync(join(folder, "dumps"))).toBe(false);
		// nothing of the database or the stack was touched
		expect(await states()).toEqual({ web: "running", db: "running" });
		expect(t.rig.databases.calls.filter((c) => c.kind === "load")).toHaveLength(
			0,
		);
	});

	test("a second restore the same minute gets a folder of its own", async () => {
		const { pointId } = await backedUp();
		const request = {
			itemId: item().id,
			pointId,
			what: { kind: "dump", service: "db" },
			where: "copy",
		} as const;
		const first = await t.items.restore(request);
		await t.rig.done(first.jobId);
		const second = await t.items.restore(request);
		await t.rig.done(second.jobId);
		const folders = [first, second].map((s) =>
			String(t.rig.h.jobs.get(s.jobId)?.result?.restoredTo),
		);
		expect(new Set(folders).size).toBe(2);
	});
});

describe("loading a dump into the database", () => {
	const load = (pointId: string, confirm?: string) =>
		t.items.restore({
			itemId: item().id,
			pointId,
			what: { kind: "dump", service: "db" },
			where: "in-place",
			...(confirm !== undefined ? { confirm } : {}),
		});

	test("needs the service's name typed: nothing starts without it, whatever else is typed", async () => {
		const { pointId } = await backedUp();
		const before = t.rig.h.jobs.list({}).length;
		for (const confirm of [undefined, "", "shop", "DB", "db "])
			await expect(load(pointId, confirm)).rejects.toMatchObject({
				code: "INVALID",
			});
		expect(t.rig.h.jobs.list({}).length).toBe(before);
		expect(t.rig.databases.calls.filter((c) => c.kind === "load")).toHaveLength(
			0,
		);
		expect(await states()).toEqual({ web: "running", db: "running" });
	});

	test("the server checks it too, when the items layer is not in the way", async () => {
		const { pointId } = await backedUp();
		await expect(
			t.rig.service.restoreDump({
				stack: "shop",
				snapshotId: pointId,
				service: "db",
				mode: "load",
				destRoot: t.restoredRoot,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("stops the other services meanwhile, puts the rows back and starts them again", async () => {
		const { pointId } = await backedUp();
		// the database changed since the backup
		t.rig.databases.setRows(await dbId(), ["order-1", "order-2", "order-3"]);
		let during: Record<string, string> = {};
		t.rig.databases.onLoad = async () => {
			during = await states();
		};
		const started = await load(pointId, "db");
		await t.rig.done(started.jobId);
		expect(t.rig.h.jobs.get(started.jobId)?.state).toBe("succeeded");
		expect(during).toEqual({ web: "exited", db: "running" });
		expect(await states()).toEqual({ web: "running", db: "running" });
		expect(t.rig.databases.rowsOf(await dbId())).toEqual([
			"order-1",
			"order-2",
		]);
		expect(t.rig.h.jobs.get(started.jobId)?.steps.map((s) => s.label)).toEqual([
			"Check target",
			"Fetch the dump",
			"Stop the other services",
			"Load the dump",
			"Start the other services",
		]);
	});

	test("the dump file is removed afterwards and the only things sent are the fixed scripts", async () => {
		const { pointId } = await backedUp();
		const started = await load(pointId, "db");
		await t.rig.done(started.jobId);
		const loads = t.rig.databases.calls.filter((c) => c.kind === "load");
		expect(loads).toHaveLength(1);
		const dir = join(t.rig.h.dirs.jobs, started.jobId);
		const left = existsSync(dir)
			? (await import("node:fs"))
					.readdirSync(dir)
					.filter((n) => n.startsWith("dump-load-"))
			: [];
		expect(left).toEqual([]);
	});

	test("a failed load: the sentence names the service, the other services run again", async () => {
		const { pointId } = await backedUp();
		t.rig.databases.fail.set(await dbId(), {
			code: 1,
			stderr: "ERROR: out of memory\n",
		});
		const started = await load(pointId, "db");
		await t.rig.done(started.jobId);
		const job = t.rig.h.jobs.get(started.jobId);
		expect(job?.state).toBe("failed");
		expect(job?.message).toBe(
			"Loading the dump into db failed: ERROR: out of memory (the database may hold part of the dump)",
		);
		expect(await states()).toEqual({ web: "running", db: "running" });
		expect(t.rig.service.runs({ limit: 1 })[0]).toMatchObject({
			result: "failed",
		});
	});

	test("a database that is stopped is started for the load and stopped again", async () => {
		const { pointId } = await backedUp();
		const db = await dbId();
		await t.rig.h.host.docker.containerAction(db, "stop");
		let during = "";
		t.rig.databases.onLoad = async () => {
			during = (await states()).db as string;
		};
		const started = await load(pointId, "db");
		await t.rig.done(started.jobId);
		expect(t.rig.h.jobs.get(started.jobId)?.state).toBe("succeeded");
		expect(during).toBe("running");
		expect((await states()).db).toBe("exited");
	});

	test("a backup of another stack, or one without that dump, is refused before anything stops", async () => {
		const { pointId } = await backedUp();
		await t.rig.deploy("other", COMPOSE);
		const other = t.items
			.list()
			.find((i) => i.name === "other") as BackupItemView;
		await expect(
			t.items.restore({
				itemId: other.id,
				pointId,
				what: { kind: "dump", service: "db" },
				where: "in-place",
				confirm: "db",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// a backup of the shop from before the dump was switched on
		const c = await config();
		await t.items.setConfig(item().id, {
			...c,
			dumps: [{ service: "db", engine: "postgres", enabled: false }],
		});
		const run = await t.items.runNow(item().id);
		await t.rig.done(run.jobId);
		t.rig.h.now.value += 60_000;
		const newest = (await t.items.points(item().id))[0];
		expect(newest?.dumps).toEqual([]);
		await expect(load(newest?.pointId ?? "", "db")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(await states()).toEqual({ web: "running", db: "running" });
	});

	test("a service that is not a database is refused", async () => {
		const { pointId } = await backedUp();
		await expect(
			t.items.restore({
				itemId: item().id,
				pointId,
				what: { kind: "dump", service: "web" },
				where: "in-place",
				confirm: "web",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("a whole stack restored in place, with its dumps loaded after the files", () => {
	test("is one chain that ends with the load, and is done only then", async () => {
		const { pointId } = await backedUp();
		t.rig.databases.setRows(await dbId(), ["changed"]);
		const started = await t.items.restore({
			itemId: item().id,
			pointId,
			what: { kind: "whole", loadDumps: true },
			where: "in-place",
			confirm: "shop",
		});
		expect(started.chain).toBeDefined();
		const chain = started.chain as string;
		await waitFor(
			() => t.items.restoreChain(chain).state !== "running",
			"the chain to end",
		);
		expect(t.items.restoreChain(chain)).toMatchObject({
			state: "succeeded",
			// the project folder, the volume and the dump
			total: 3,
		});
		expect(t.items.restoreChain(chain).jobIds).toHaveLength(3);
		expect(t.rig.databases.rowsOf(await dbId())).toEqual([
			"order-1",
			"order-2",
		]);
		expect(await states()).toEqual({ web: "running", db: "running" });
	});

	test("without loadDumps the database is left as the restored files have it", async () => {
		const { pointId } = await backedUp();
		const started = await t.items.restore({
			itemId: item().id,
			pointId,
			what: { kind: "whole" },
			where: "in-place",
			confirm: "shop",
		});
		const chain = started.chain as string;
		await waitFor(
			() => t.items.restoreChain(chain).state !== "running",
			"the chain to end",
		);
		expect(t.items.restoreChain(chain).total).toBe(2);
		expect(t.rig.databases.calls.filter((c) => c.kind === "load")).toHaveLength(
			0,
		);
	});

	test("loading the dumps is refused for a copy", async () => {
		const { pointId } = await backedUp();
		await expect(
			t.items.restore({
				itemId: item().id,
				pointId,
				what: { kind: "whole", loadDumps: true },
				where: "copy",
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a failed load ends the chain as failed with the sentence of the load", async () => {
		const { pointId } = await backedUp();
		t.rig.databases.fail.set(await dbId(), {
			code: 1,
			stderr: "ERROR: disk full\n",
		});
		const started = await t.items.restore({
			itemId: item().id,
			pointId,
			what: { kind: "whole", loadDumps: true },
			where: "in-place",
			confirm: "shop",
		});
		const chain = started.chain as string;
		await waitFor(
			() => t.items.restoreChain(chain).state !== "running",
			"the chain to end",
		);
		expect(t.items.restoreChain(chain)).toMatchObject({
			state: "failed",
			message:
				"Loading the dump into db failed: ERROR: disk full (the database may hold part of the dump)",
		});
	});
});
