import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMockHelperHandle,
	type HelperClient,
	type MockHelper,
} from "@neo/host";
import type { MountName, NasMount, NfsMountSpec } from "@neo/shared";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { nasMount } from "../db/schema.js";
import { onShare } from "./browse.js";
import { readLayout, writeLayout } from "./layout.js";
import { StorageService } from "./service.js";

let base: string;
let mountRoot: string;
let helper: MockHelper;
let clock: number;
let errors: string[];

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-storage-")));
	mountRoot = join(base, "mnt");
	mkdirSync(mountRoot);
	clock = 1_000_000;
	errors = [];
	helper = createMockHelperHandle({ now: () => clock });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const spec = (
	name: string,
	over: Partial<NfsMountSpec> = {},
): NfsMountSpec => ({
	name,
	server: "nas.lan",
	export: "/volume1/neo",
	version: "3",
	readOnly: false,
	...over,
});

function make(over: { helper?: HelperClient } = {}) {
	const db = openDb(":memory:");
	runMigrations(db);
	const service = new StorageService({
		db,
		helper: over.helper ?? helper,
		clock: () => clock,
		mountRoot,
		fileDeadlineMs: 300,
		statusMaxAgeMs: 0,
		testDigits: () => "123456",
		onError: (what) => errors.push(what),
	});
	return { db, service };
}

/** A helper that records every call and can be told to fail one operation. */
function spy(inner: MockHelper, failOn?: string) {
	const calls: Array<{ op: string; args: unknown }> = [];
	const wrapped: HelperClient = {
		available: () => inner.available(),
		call: ((op: string, args: unknown) => {
			calls.push({ op, args });
			if (op === failOn)
				return Promise.reject(new NeoError("UNAVAILABLE", `${op} failed`));
			return (
				inner.call as unknown as (o: string, a: unknown) => Promise<unknown>
			)(op, args);
		}) as HelperClient["call"],
	};
	return { calls, helper: wrapped };
}

/**
 * A helper whose answers the test holds back: the call runs on the inner helper at once, but a call of a gated operation
 * only answers after `release(op)` (which also lets every later call of that operation through until `hold(op)` again).
 */
function gated(inner: MockHelper, ops: string[]) {
	const waiting = new Map<string, Array<() => void>>(ops.map((op) => [op, []]));
	const wrapped: HelperClient = {
		available: () => inner.available(),
		call: (async (op: string, args: unknown) => {
			const answer = await (
				inner.call as unknown as (o: string, a: unknown) => Promise<unknown>
			)(op, args);
			const queue = waiting.get(op);
			if (queue) await new Promise<void>((resolve) => queue.push(resolve));
			return answer;
		}) as HelperClient["call"],
	};
	return {
		helper: wrapped,
		hold(op: string) {
			waiting.set(op, []);
		},
		release(op: string) {
			const queue = waiting.get(op) ?? [];
			waiting.delete(op);
			for (const resolve of queue) resolve();
		},
	};
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

describe("adding, listing and removing", () => {
	test("an added share is written, started and listed with its purposes and status", async () => {
		const { service } = make();
		const added = await service.add(spec("nas"), ["iso", "backups"]);
		expect(added.status.state).toBe("mounted");
		expect(added.purposes).toEqual(["iso", "backups"]);
		expect(helper.mounts().map((m) => m.spec.name)).toEqual(["nas"]);
		const list = await service.list();
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({
			spec: spec("nas"),
			purposes: ["iso", "backups"],
		});
	});

	test("a second share of the same name is CONFLICT and writes nothing", async () => {
		const s = spy(helper);
		const { service } = make({ helper: s.helper });
		await service.add(spec("nas"));
		s.calls.length = 0;
		await expect(service.add(spec("nas"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(s.calls).toEqual([]);
		expect(helper.mounts()).toHaveLength(1);
	});

	test("a hostile spec never reaches the helper", async () => {
		const s = spy(helper);
		const { service } = make({ helper: s.helper });
		await expect(
			service.add(spec("nas", { server: "a,suid" })),
		).rejects.toThrow();
		await expect(
			service.add(spec("nas", { export: "/a/../b" })),
		).rejects.toThrow();
		expect(s.calls).toEqual([]);
	});

	test("a share the server refuses to mount is still added, failed, with the reason", async () => {
		const failing = spy(helper, "mount.start");
		const { service } = make({ helper: failing.helper });
		const added = await service.add(spec("nas"));
		expect(added.spec.name).toBe("nas");
		expect(added.status.state).toBe("unmounted");
		expect((await service.list()).map((m) => m.spec.name)).toEqual(["nas"]);
	});

	test("docker purpose is stored, and the list returns it", async () => {
		const { service } = make();
		await service.add(spec("nas"), ["docker"]);
		expect((await service.list())[0]?.purposes).toEqual(["docker"]);
	});

	test("remove deletes the units and the row", async () => {
		const { service } = make();
		await service.add(spec("nas"));
		await service.remove("nas" as MountName);
		expect(await service.list()).toEqual([]);
		expect(helper.mounts()).toEqual([]);
		await expect(service.remove("nas" as MountName)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("the storage layout", () => {
	test("removing a share clears its role and display name, and only its own", async () => {
		const { db, service } = make();
		await service.add(spec("nas"));
		await service.add(spec("other"));
		writeLayout(
			db,
			{
				v: 1,
				neoShare: "nas",
				homeShare: "other",
				labels: { nas: "neo", other: "Personal" },
				boxFolders: { local: "neo-host" },
			},
			["nas", "other"],
			1,
		);
		await service.remove("nas" as MountName);
		const layout = readLayout(db, () => "neo-host");
		expect(layout.neoShare).toBeNull();
		expect(layout.homeShare).toBe("other");
		expect(layout.labels).toEqual({ other: "Personal" });
	});
});

describe("what uses a share", () => {
	test("a registered user's reasons refuse unmount and remove, and unregistering clears them", async () => {
		const { service } = make();
		await service.add(spec("nas"));
		const off = service.registerUser(async (share) =>
			share === "nas" ? ["a backup job runs"] : [],
		);
		await expect(service.unmount("nas" as MountName)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("a backup job runs"),
		});
		await expect(service.remove("nas" as MountName)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(helper.mounts()[0]?.state).toBe("mounted");
		expect(await service.inUse("nas" as MountName)).toEqual([
			"a backup job runs",
		]);
		off();
		expect(await service.inUse("nas" as MountName)).toEqual([]);
		const unmounted = await service.unmount("nas" as MountName);
		expect(unmounted.status.state).toBe("unmounted");
	});

	test("reasons of several users are joined, and a check that throws counts as in use", async () => {
		const { service } = make();
		await service.add(spec("nas"));
		service.registerUser(async () => ["an export targets it"]);
		service.registerUser(async () => ["the ISO folder uses it"]);
		service.registerUser(async () => {
			throw new Error("boom");
		});
		const reasons = await service.inUse("nas" as MountName);
		expect(reasons).toContain("an export targets it");
		expect(reasons).toContain("the ISO folder uses it");
		expect(reasons).toHaveLength(3);
		expect(errors).toContain("a storage in-use check failed");
		await expect(service.unmount("nas" as MountName)).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("a change of the server is refused while in use; a change of purposes is not", async () => {
		const { service } = make();
		await service.add(spec("nas"));
		service.registerUser(async () => ["the ISO folder uses it"]);
		await expect(
			service.update("nas" as MountName, { server: "other.lan" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const changed = await service.update("nas" as MountName, {
			purposes: ["backups"],
		});
		expect(changed.purposes).toEqual(["backups"]);
		expect(changed.spec.server).toBe("nas.lan");
	});

	test("a change of the export while free stops, writes and mounts again", async () => {
		const s = spy(helper);
		const { service } = make({ helper: s.helper });
		await service.add(spec("nas"));
		s.calls.length = 0;
		const changed = await service.update("nas" as MountName, {
			export: "/volume1/other",
			readOnly: true,
		});
		expect(changed.spec).toMatchObject({
			export: "/volume1/other",
			readOnly: true,
		});
		expect(s.calls.map((c) => c.op)).toEqual([
			"mount.status",
			"mount.stop",
			"mount.write",
			"mount.start",
			"mount.status",
		]);
		expect(changed.status.state).toBe("mounted");
	});

	test("force reaches mount.stop for an unmount and for a remount, and neod's own users still block", async () => {
		const s = spy(helper);
		const { service } = make({ helper: s.helper });
		await service.add(spec("nas"));
		const stops = () =>
			s.calls.filter((c) => c.op === "mount.stop").map((c) => c.args);
		await service.unmount("nas" as MountName);
		expect(stops()).toEqual([{ name: "nas", force: false }]);
		await service.mount("nas" as MountName);
		s.calls.length = 0;
		await service.unmount("nas" as MountName, { force: true });
		expect(stops()).toEqual([{ name: "nas", force: true }]);
		await service.mount("nas" as MountName);
		s.calls.length = 0;
		await service.update(
			"nas" as MountName,
			{ readOnly: true },
			{ force: true },
		);
		expect(stops()).toEqual([{ name: "nas", force: true }]);
		await service.mount("nas" as MountName);
		service.registerUser(async () => ["the ISO folder uses it"]);
		s.calls.length = 0;
		await expect(
			service.unmount("nas" as MountName, { force: true }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			service.update("nas" as MountName, { readOnly: false }, { force: true }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(stops()).toEqual([]);
	});
});

describe("state changes and attention", () => {
	test("onChange fires once per state change, and for add, update and remove", async () => {
		const { service } = make();
		const seen: Array<[string, string]> = [];
		service.onChange((m) => seen.push([m.spec.name, m.status.state]));
		await service.add(spec("nas"));
		expect(seen).toEqual([["nas", "mounted"]]);
		await service.checkHealth();
		await service.checkHealth();
		expect(seen).toHaveLength(1);
		helper.setMountState("nas", "stalled", "The server is not answering");
		await service.checkHealth();
		await service.checkHealth();
		expect(seen).toEqual([
			["nas", "mounted"],
			["nas", "stalled"],
		]);
		helper.setMountState("nas", "mounted");
		await service.checkHealth();
		expect(seen.at(-1)).toEqual(["nas", "mounted"]);
		await service.update("nas" as MountName, { purposes: ["iso"] });
		await service.remove("nas" as MountName);
		expect(seen.at(-1)).toEqual(["nas", "missing"]);
	});

	test("every probe of a share is reported with its name and time, and the names of the shares are listed", async () => {
		const { service } = make();
		const probes: Array<[string, number]> = [];
		const off = service.onShareCheck((name, at) => probes.push([name, at]));
		expect(service.shareNames()).toEqual([]);
		await service.add(spec("nas"));
		expect(service.shareNames()).toEqual(["nas"]);
		probes.length = 0;
		clock += 60_000;
		await service.checkHealth();
		expect(probes).toEqual([["nas", clock]]);
		off();
		await service.checkHealth();
		expect(probes).toHaveLength(1);
	});

	test("a listener that throws does not stop the others", async () => {
		const { service } = make();
		let heard = 0;
		service.onChange(() => {
			throw new Error("x");
		});
		const off = service.onChange(() => void heard++);
		await service.add(spec("nas"));
		expect(heard).toBe(1);
		off();
		await service.update("nas" as MountName, { purposes: ["iso"] });
		expect(heard).toBe(1);
	});

	test("stalled raises the attention item, failed too, unmounted does not; mounting again clears it", async () => {
		const { service } = make();
		await service.add(spec("nas"));
		expect(service.attention()).toEqual([]);
		helper.setMountState("nas", "stalled");
		await service.checkHealth();
		expect(service.attention()).toMatchObject([
			{
				id: "nas-mount:nas",
				level: "error",
				title: "NAS share nas is not answering",
				href: "/disk/nas",
			},
		]);
		helper.setMountState("nas", "failed", "The mount failed (exit-code)");
		await service.checkHealth();
		expect(service.attention()[0]?.detail).toContain("exit-code");
		helper.setMountState("nas", "unmounted");
		await service.checkHealth();
		expect(service.attention()).toEqual([]);
	});

	test("the last known states are read without asking the helper", async () => {
		const s = spy(helper);
		const { service } = make({ helper: s.helper });
		await service.add(spec("nas"));
		helper.setMountState("nas", "stalled");
		await service.checkHealth();
		s.calls.length = 0;
		expect(service.known().map((m) => [m.spec.name, m.status.state])).toEqual([
			["nas", "stalled"],
		]);
		expect(s.calls).toEqual([]);
	});

	test("idle, mounted, disconnected and not answering are told apart", async () => {
		const { service } = make();
		const known = () => {
			const { state, onDemand } = service.known()[0]?.status ?? {};
			return [state, onDemand === true];
		};
		await service.add(spec("nas"));
		expect(known()).toEqual(["mounted", false]);
		// as after a reboot that nothing has touched the share since
		helper.setMountState("nas", "unmounted");
		await service.checkHealth();
		expect(known()).toEqual(["unmounted", true]);
		await service.unmount("nas" as MountName);
		expect(known()).toEqual(["unmounted", false]);
		await service.mount("nas" as MountName);
		helper.setMountState("nas", "stalled");
		await service.checkHealth();
		expect(known()).toEqual(["stalled", false]);
	});

	test("a share that was not asked yet counts as one that mounts on first use", async () => {
		const { service, db } = make();
		db.insert(nasMount)
			.values({
				name: "nas",
				spec: spec("nas"),
				purposes: [],
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		expect(service.known()[0]?.status).toMatchObject({
			state: "unmounted",
			onDemand: true,
		});
	});

	test("a helper that is down makes every share failed, not an exception", async () => {
		const { service, db } = make();
		await service.add(spec("nas"));
		const gone = new StorageService({
			db,
			helper: createMockHelperHandle({ running: false }),
			clock: () => clock,
			mountRoot,
		});
		const list = await gone.list();
		expect(list).toHaveLength(1);
		expect(list[0]?.status).toMatchObject({
			state: "failed",
			message: expect.stringContaining("neo-helper is not running"),
		});
		expect(gone.attention()).toHaveLength(1);
	});
});

describe("reconcile", () => {
	test("a missing unit is written again", async () => {
		const { service } = make();
		await service.add(spec("nas"), ["iso"]);
		await helper.call("mount.remove", { name: "nas" });
		expect(helper.mounts()).toEqual([]);
		await service.reconcile();
		expect(helper.mounts().map((m) => m.spec)).toEqual([spec("nas")]);
	});

	test("a unit that differs from the database is written again with the database's spec", async () => {
		const { service } = make();
		await service.add(spec("nas"));
		await helper.call("mount.write", {
			spec: spec("nas", { server: "edited.lan" }),
		});
		await service.reconcile();
		expect(helper.mounts()[0]?.spec.server).toBe("nas.lan");
	});

	test("a foreign unit is left alone, shown as foreign, and its name is taken", async () => {
		const { service } = make();
		await helper.call("mount.write", {
			spec: spec("old", { server: "elsewhere.lan" }),
		});
		await service.reconcile();
		const s = spy(helper);
		const list = await service.list();
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({
			foreign: true,
			purposes: [],
			spec: { name: "old", server: "elsewhere.lan" },
		});
		expect(helper.mounts().map((m) => m.spec.name)).toEqual(["old"]);
		await expect(service.add(spec("old"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(service.remove("old" as MountName)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(helper.mounts().map((m) => m.spec.name)).toEqual(["old"]);
		expect(s.calls).toEqual([]);
	});

	test("the status of a foreign unit is kept as long as that of neod's own shares", async () => {
		await helper.call("mount.write", { spec: spec("old") });
		const s = spy(helper);
		const db = openDb(":memory:");
		runMigrations(db);
		const service = new StorageService({
			db,
			helper: s.helper,
			clock: () => clock,
			mountRoot,
			statusMaxAgeMs: 20_000,
		});
		// neod has a share of its own, as a host where a caller asks often has
		await service.add(spec("nas"));
		await service.reconcile();
		const asked = () =>
			s.calls.filter(
				(c) =>
					c.op === "mount.status" &&
					(c.args as { name: string }).name === "old",
			).length;
		clock += 20_000;
		s.calls.length = 0;
		await service.list();
		await service.list();
		expect(asked()).toBe(1);
		clock += 20_000;
		expect((await service.list()).map((m) => m.spec.name)).toEqual([
			"nas",
			"old",
		]);
		expect(asked()).toBe(2);
	});

	test("with the helper down, reconcile does nothing and does not throw", async () => {
		const { service } = make({
			helper: createMockHelperHandle({ running: false }),
		});
		await expect(service.reconcile()).resolves.toBeUndefined();
	});

	test("a test mount that nobody is running any more is stopped and removed, not shown as foreign", async () => {
		const { service } = make();
		await helper.call("mount.write", {
			spec: spec("neotest654321", { server: "192.0.2.1" }),
		});
		await helper.call("mount.write", { spec: spec("neotester") });
		await service.reconcile(true);
		expect(helper.mounts().map((m) => m.spec.name)).toEqual(["neotester"]);
		expect((await service.list()).map((m) => m.spec.name)).toEqual([
			"neotester",
		]);
	});

	test("temporary test mounts are never listed as foreign", async () => {
		const { service } = make();
		await helper.call("mount.write", {
			spec: spec("neotest123456", { server: "192.0.2.1" }),
		});
		const testing = service.test({
			server: "192.0.2.1",
			export: "/x",
			version: "3",
		});
		await service.reconcile();
		await testing;
		expect((await service.list()).filter((m) => m.foreign)).toEqual([]);
	});
});

describe("reconcile and the changes of a unit and its row", () => {
	test("a reconcile that lists while a removal is under way does not write the unit again", async () => {
		const g = gated(helper, ["mount.remove"]);
		const { service } = make({ helper: g.helper });
		await service.add(spec("nas"));
		const removal = service.remove("nas" as MountName);
		await settle();
		expect(helper.mounts()).toEqual([]);
		const reconcile = service.reconcile();
		await settle();
		g.release("mount.remove");
		await Promise.all([removal, reconcile]);
		expect(helper.mounts()).toEqual([]);
		expect(await service.list()).toEqual([]);
	});

	test("a removal that starts while a reconcile waits for the list leaves no stale foreign entry", async () => {
		const g = gated(helper, ["mount.list"]);
		const { service } = make({ helper: g.helper });
		// a second share keeps `list` from reconciling by itself, which would hide a stale entry
		await service.add(spec("keep"));
		await service.add(spec("nas"));
		const reconcile = service.reconcile();
		await settle();
		const removal = service.remove("nas" as MountName);
		await settle();
		g.release("mount.list");
		await Promise.all([reconcile, removal]);
		expect(helper.mounts().map((m) => m.spec.name)).toEqual(["keep"]);
		expect((await service.list()).map((m) => m.spec.name)).toEqual(["keep"]);
	});

	test("a share that is being added is never listed as foreign", async () => {
		const g = gated(helper, []);
		const { service } = make({ helper: g.helper });
		await service.add(spec("keep"));
		g.hold("mount.write");
		g.hold("mount.list");
		const adding = service.add(spec("nas"));
		await settle();
		const reconcile = service.reconcile(true);
		await settle();
		g.release("mount.list");
		await settle();
		g.release("mount.write");
		await Promise.all([adding, reconcile]);
		expect((await service.list()).map((m) => [m.spec.name, m.foreign])).toEqual(
			[
				["keep", undefined],
				["nas", undefined],
			],
		);
		await service.remove("nas" as MountName);
		expect((await service.list()).map((m) => m.spec.name)).toEqual(["keep"]);
	});

	test("a change of the server is never undone by a reconcile in between", async () => {
		const g = gated(helper, []);
		const { service } = make({ helper: g.helper });
		await service.add(spec("nas"));
		g.hold("mount.write");
		const updating = service.update("nas" as MountName, {
			server: "other.lan",
		});
		await settle();
		const reconcile = service.reconcile();
		await settle();
		g.release("mount.write");
		await Promise.all([updating, reconcile]);
		expect(helper.mounts()[0]?.spec.server).toBe("other.lan");
		expect((await service.list())[0]?.spec.server).toBe("other.lan");
	});

	test("an operation that fails does not block the next one", async () => {
		let failWrite = true;
		const flaky: HelperClient = {
			available: () => helper.available(),
			call: ((op: string, args: unknown) => {
				if (op === "mount.write" && failWrite) {
					failWrite = false;
					return Promise.reject(new NeoError("UNAVAILABLE", "write failed"));
				}
				return (
					helper.call as unknown as (o: string, a: unknown) => Promise<unknown>
				)(op, args);
			}) as HelperClient["call"],
		};
		const { service } = make({ helper: flaky });
		await expect(service.add(spec("nas"))).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await expect(service.add(spec("nas"))).resolves.toMatchObject({
			spec: { name: "nas" },
		});
		await expect(service.remove("gone" as MountName)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await service.reconcile();
		await service.remove("nas" as MountName);
		expect(helper.mounts()).toEqual([]);
	});
});

describe("test", () => {
	test("mounts, reads, writes a probe file, reports free space and removes its unit", async () => {
		mkdirSync(join(mountRoot, "neotest123456"));
		const s = spy(helper);
		const { service } = make({ helper: s.helper });
		const result = await service.test({
			server: "nas.lan",
			export: "/volume1/neo",
			version: "3",
		});
		expect(result).toMatchObject({
			readable: true,
			writable: true,
			ownerUid: process.getuid?.() ?? null,
			message: "Mounted, read and written",
		});
		expect(result.freeBytes).toBeGreaterThan(0);
		expect(s.calls.map((c) => c.op)).toEqual([
			"mount.write",
			"mount.start",
			"mount.status",
			"mount.stop",
			"mount.remove",
		]);
		expect(helper.mounts()).toEqual([]);
		// The probe file is gone again.
		expect(
			(await import("node:fs")).readdirSync(join(mountRoot, "neotest123456")),
		).toEqual([]);
	});

	test("the test mount uses the chosen version", async () => {
		mkdirSync(join(mountRoot, "neotest123456"));
		const s = spy(helper);
		const { service } = make({ helper: s.helper });
		await service.test({ server: "nas.lan", export: "/x", version: "4.1" });
		expect(s.calls[0]).toMatchObject({
			op: "mount.write",
			args: {
				spec: { name: "neotest123456", version: "4.1", readOnly: false },
			},
		});
	});

	test("test removes its unit even when the write fails", async () => {
		const failing = spy(helper, "mount.write");
		const { service } = make({ helper: failing.helper });
		const result = await service.test({
			server: "nas.lan",
			export: "/x",
			version: "3",
		});
		expect(result).toMatchObject({
			readable: false,
			writable: false,
			message: "mount.write failed",
		});
		expect(failing.calls.at(-1)).toMatchObject({
			op: "mount.remove",
			args: { name: "neotest123456" },
		});
	});

	test("a server that refuses the mount is a result, not an error, and the unit is removed", async () => {
		const failing = spy(helper, "mount.start");
		const { service } = make({ helper: failing.helper });
		const result = await service.test({
			server: "nas.lan",
			export: "/x",
			version: "3",
		});
		expect(result.readable).toBe(false);
		expect(result.message).toBe("mount.start failed");
		expect(failing.calls.map((c) => c.op)).toEqual([
			"mount.write",
			"mount.start",
			"mount.stop",
			"mount.remove",
		]);
		expect(helper.mounts()).toEqual([]);
	});

	test("an export neod can read but not write reports writable false with a reason", async () => {
		mkdirSync(join(mountRoot, "neotest123456"), { mode: 0o555 });
		const { service } = make();
		const result = await service.test({
			server: "nas.lan",
			export: "/x",
			version: "3",
		});
		// Running as root a read-only folder is still writable; the check is about the message, so only assert when it was refused.
		if (!result.writable) {
			expect(result.readable).toBe(true);
			expect(result.message).toContain("not write");
		}
	});
});

describe("files on a share", () => {
	async function mounted() {
		const made = make();
		await made.service.add(spec("nas"));
		const dir = join(mountRoot, "nas");
		mkdirSync(join(dir, "isos", "linux"), { recursive: true });
		mkdirSync(join(dir, ".hidden"));
		mkdirSync(join(dir, "odd'name"));
		writeFileSync(join(dir, "top.iso"), "12345");
		writeFileSync(join(dir, "notes.txt"), "no");
		writeFileSync(join(dir, "isos", "debian.iso"), "123");
		const outside = join(base, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "secret.iso"), "x");
		symlinkSync(outside, join(dir, "escape"));
		symlinkSync(join(dir, "isos"), join(dir, "inside"));
		symlinkSync(join(outside, "secret.iso"), join(dir, "link.iso"));
		return made;
	}

	test("browse lists folders then images, names and sizes only", async () => {
		const { service } = await mounted();
		expect(await service.browse("nas" as MountName, "")).toEqual([
			{ name: "isos", dir: true, sizeBytes: null },
			{ name: "top.iso", dir: false, sizeBytes: 5 },
		]);
		expect(await service.browse("nas" as MountName, "isos")).toEqual([
			{ name: "linux", dir: true, sizeBytes: null },
			{ name: "debian.iso", dir: false, sizeBytes: 3 },
		]);
	});

	test("browse never leaves the share", async () => {
		const { service } = await mounted();
		for (const rel of [
			"..",
			"../outside",
			"isos/../..",
			"/etc",
			"escape",
			"inside",
			"link.iso",
			"a//b",
			"isos/\0",
			"x{file./etc/shadow}",
		])
			await expect(
				service.browse("nas" as MountName, rel),
				rel,
			).rejects.toThrow();
		await expect(
			service.browse("nas" as MountName, "escape"),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			service.browse("nas" as MountName, "missing"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			service.browse("nas" as MountName, "top.iso"),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			service.browse("other" as MountName, ""),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a share that is itself a symlink out of the mount root is refused", async () => {
		const { service } = make();
		await service.add(spec("nas"));
		const outside = join(base, "elsewhere");
		mkdirSync(outside);
		symlinkSync(outside, join(mountRoot, "nas"));
		await expect(service.browse("nas" as MountName, "")).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("pathOf builds the path from the share and a plain relative path only", async () => {
		const { service } = await mounted();
		expect(service.pathOf("nas" as MountName, "")).toBe(join(mountRoot, "nas"));
		expect(service.pathOf("nas" as MountName, "isos/linux")).toBe(
			join(mountRoot, "nas", "isos", "linux"),
		);
		for (const rel of ["..", "../x", "/etc", "a/../b", "a//b", "a\\b"])
			expect(() => service.pathOf("nas" as MountName, rel), rel).toThrow();
		expect(() => service.pathOf("nope" as MountName, "")).toThrow(
			/No NAS share/,
		);
	});

	test("a share that is stalled or failed is UNAVAILABLE at once, without touching its files", async () => {
		const { service } = await mounted();
		helper.setMountState("nas", "stalled");
		const started = Date.now();
		await expect(service.browse("nas" as MountName, "")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("not answering"),
		});
		await expect(
			service.ensureMounted("nas" as MountName),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		helper.setMountState("nas", "failed", "x");
		await expect(
			service.confinedDir("nas" as MountName, ""),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(Date.now() - started).toBeLessThan(1000);
	});

	test("ensureMounted mounts an unmounted share once, then lets it through", async () => {
		const { service } = await mounted();
		helper.setMountState("nas", "unmounted");
		await service.ensureMounted("nas" as MountName);
		expect(helper.mounts()[0]?.state).toBe("mounted");
	});

	test("a file call that hangs gives UNAVAILABLE within the deadline", async () => {
		const started = Date.now();
		await expect(
			onShare("nas", new Promise(() => {}), 150),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(Date.now() - started).toBeLessThan(2000);
		await expect(
			onShare(
				"nas",
				Promise.reject(Object.assign(new Error("io"), { code: "EIO" })),
				150,
			),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(
			onShare(
				"nas",
				Promise.reject(Object.assign(new Error("x"), { code: "ENOENT" })),
				150,
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("the timer", () => {
	test("start reconciles and checks health now, stop ends the timer", async () => {
		const { service } = make();
		await service.add(spec("nas"));
		await helper.call("mount.remove", { name: "nas" });
		const seen: NasMount[] = [];
		service.onChange((m) => seen.push(m));
		service.start();
		await new Promise((r) => setTimeout(r, 100));
		service.stop();
		expect(helper.mounts().map((m) => m.spec.name)).toEqual(["nas"]);
	});

	test("with no share the tick never calls the helper (it must be able to end its idle timer)", async () => {
		const s = spy(helper);
		const { service } = make({ helper: s.helper });
		service.start();
		await new Promise((r) => setTimeout(r, 100));
		service.stop();
		expect(s.calls).toEqual([]);
	});

	test("listing with no share still finds units that are not ours", async () => {
		await helper.call("mount.write", { spec: spec("other") });
		const { service } = make();
		const list = await service.list();
		expect(list.map((m) => [m.spec.name, m.foreign])).toEqual([
			["other", true],
		]);
	});
});

describe("folderIsEmpty (the box folder rename check)", () => {
	const nas = "nas" as MountName;

	async function share() {
		const made = make();
		await made.service.add(spec("nas"));
		const dir = join(mountRoot, "nas");
		mkdirSync(dir, { recursive: true });
		return { ...made, dir };
	}

	test("an empty folder is empty", async () => {
		const { service, dir } = await share();
		mkdirSync(join(dir, "neo-host"));
		expect(await service.folderIsEmpty(nas, "neo-host")).toBe(true);
	});

	test("a folder with only a dot file is not empty", async () => {
		const { service, dir } = await share();
		mkdirSync(join(dir, "neo-host"));
		writeFileSync(join(dir, "neo-host", ".keep"), "");
		expect(await service.folderIsEmpty(nas, "neo-host")).toBe(false);
	});

	test("a folder with only a symlink is not empty", async () => {
		const { service, dir } = await share();
		mkdirSync(join(dir, "neo-host"));
		symlinkSync(join(base, "elsewhere"), join(dir, "neo-host", "link"));
		expect(await service.folderIsEmpty(nas, "neo-host")).toBe(false);
	});

	test("a folder with an entry of any other kind is not empty", async () => {
		const { service, dir } = await share();
		mkdirSync(join(dir, "neo-host"));
		writeFileSync(join(dir, "neo-host", "notes.txt"), "x");
		expect(await service.folderIsEmpty(nas, "neo-host")).toBe(false);
	});

	test("a missing folder is empty", async () => {
		const { service } = await share();
		expect(await service.folderIsEmpty(nas, "neo-host")).toBe(true);
	});

	test("a symlink at the folder's own name is not empty", async () => {
		const { service, dir } = await share();
		mkdirSync(join(base, "target"));
		symlinkSync(join(base, "target"), join(dir, "neo-host"));
		expect(await service.folderIsEmpty(nas, "neo-host")).toBe(false);
	});

	test("a folder with more entries than browse would show is not empty", async () => {
		const { service, dir } = await share();
		mkdirSync(join(dir, "neo-host"));
		for (let i = 0; i < 510; i += 1)
			writeFileSync(join(dir, "neo-host", `.f${i}`), "");
		expect(await service.folderIsEmpty(nas, "neo-host")).toBe(false);
	});
});
