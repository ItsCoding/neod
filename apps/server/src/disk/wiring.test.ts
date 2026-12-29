import type { HostDrivers } from "@neo/host";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { JobImpl } from "../jobs/service.js";
import { createDisk } from "./wiring.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function make(over: Record<string, unknown> = {}) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const registered: JobImpl<unknown>[] = [];
	const calls: { op: string; args: unknown }[] = [];
	const host = {
		activity: {
			facts: async () => ({
				mounts: [
					{ mount: "/", fstype: "ext4", totalBytes: 100, usedBytes: 97 },
				],
			}),
		},
		helper: {
			available: async () => true,
			call: async (op: string, args: unknown) => {
				calls.push({ op, args });
				return {
					root: "/",
					fsType: "ext4",
					device: "d",
					total: { disk: 5, size: 5 },
					files: 1,
					dirs: 1,
					unreadable: 0,
					complete: true,
					tree: { name: "/", disk: 5, size: 5, dir: true },
				};
			},
		},
		docker: { containers: async () => [] },
		vm: {
			list: async () => [],
			dumpXml: async () => "",
			pools: async () => [],
		},
	} as unknown as HostDrivers;
	const wiring = createDisk({
		db,
		host,
		jobs: {
			register: (impl) => registered.push(impl),
			start: async () => ({ id: "abcdefghijkl" }) as never,
			list: () => [],
			cancel: async () => {},
			activeParams: () => [],
			activeOn: () => [],
		},
		storage: {
			list: async () =>
				[
					{
						spec: {
							name: "media",
							server: "s",
							export: "/e",
							version: "3",
							readOnly: false,
						},
						status: { state: "mounted", sizeBytes: null, freeBytes: null },
					},
					{
						spec: {
							name: "ghost",
							server: "s",
							export: "/g",
							version: "3",
							readOnly: false,
						},
						foreign: true,
						status: { state: "mounted", sizeBytes: null, freeBytes: null },
					},
				] as never,
		},
		clock: () => 1_000,
		roots: {
			stacks: "/srv/stacks",
			dockerRoot: "/var/lib/docker",
			dataDir: "/var/lib/neo",
			backupCache: "/var/lib/neo/restic-cache",
			notesDir: "/var/lib/neo/notes",
		},
		features: { docker: true, machines: true },
		log: () => {},
		onError: () => {},
		...over,
	});
	return { wiring, registered, calls, db };
}

describe("createDisk", () => {
	test("registers the scan job, which runs against the helper with the managed NAS mount points and no foreign ones", async () => {
		const { wiring, registered, calls } = make();
		expect(registered.map((j) => j.kind)).toEqual(["disk.scan", "disk.attach"]);
		const job = registered[0] as JobImpl<{
			roots: { root: string; kind: "local" | "nas" }[];
		}>;
		await job.run({
			id: "j",
			params: { roots: [{ root: "/", kind: "local" }] },
			host: {} as never,
			signal: new AbortController().signal,
			progress() {},
			step() {},
			log() {},
		});
		expect(calls).toEqual([
			{
				op: "disk.scan",
				args: { root: "/", maxMs: 30 * 60_000, allowedNas: ["/mnt/neo/media"] },
			},
		]);
		expect(wiring.parts.store.latest("local", "/")?.state).toBe("done");
	});

	test("a finished scan refreshes Home's items (the full file system shows without waiting for the next read)", async () => {
		const { wiring, registered } = make();
		expect(wiring.parts.attention.attention()).toEqual([]);
		await (
			registered[0] as JobImpl<{
				roots: { root: string; kind: "local" | "nas" }[];
			}>
		).run({
			id: "j",
			params: { roots: [{ root: "/", kind: "local" }] },
			host: {} as never,
			signal: new AbortController().signal,
			progress() {},
			step() {},
			log() {},
		});
		expect(wiring.parts.attention.attention().map((i) => i.id)).toEqual([
			"disk-full:/",
		]);
	});

	test("the owner lookup is wired to the Docker driver, the stacks root and neod's folders", async () => {
		const { wiring } = make();
		const owners = await wiring.parts.owners.of("local", [
			"/var/lib/neo/restic-cache/x",
			"/var/lib/docker/overlay2",
		]);
		expect(owners["/var/lib/neo/restic-cache/x"]?.[0]).toMatchObject({
			area: "Backup cache",
		});
		expect(owners["/var/lib/docker/overlay2"]?.[0]).toMatchObject({
			kind: "neo",
			link: "/docker",
		});
	});

	test("without the docker and machines features those sources are not asked", async () => {
		const asked: string[] = [];
		const { wiring } = make({
			features: { docker: false, machines: false },
			host: {
				activity: { facts: async () => ({ mounts: [] }) },
				helper: { available: async () => true, call: async () => ({}) },
				docker: {
					containers: async () => {
						asked.push("docker");
						return [];
					},
				},
				vm: {
					list: async () => {
						asked.push("vm");
						return [];
					},
					dumpXml: async () => "",
					pools: async () => {
						asked.push("pools");
						return [];
					},
				},
			},
		});
		await wiring.parts.owners.of("local", ["/"]);
		expect(asked).toEqual([]);
	});

	test("start recovers scans a stopped neod left running and stop is safe to call twice", () => {
		const { wiring, db } = make();
		const id = wiring.parts.store.begin("local", "/", "local");
		wiring.start();
		expect(wiring.parts.store.get(id)?.state).toBe("failed");
		wiring.stop();
		wiring.stop();
		expect(
			db.$client.prepare("select count(*) from disk_scan").pluck().get(),
		).toBe(1);
	});

	test("the scans of a removed box go: one removed while neod was off at the start, another when it is removed", async () => {
		const [there, gone, later] = [
			"box-00000001",
			"box-00000002",
			"box-00000003",
		];
		let boxes = [{ id: "local" }, { id: there }, { id: later }];
		let changed = () => {};
		let off = 0;
		const { wiring } = make({
			listed: {
				list: () => boxes,
				onChange: (callback: () => void) => {
					changed = callback;
					return () => {
						off += 1;
					};
				},
			},
		});
		const { store } = wiring.parts;
		for (const box of ["local", there, gone, later])
			store.begin(box, "/", "local");
		wiring.start();
		expect(store.boxes()).toEqual([there, later, "local"]);
		boxes = [{ id: "local" }, { id: there }];
		changed();
		expect(store.boxes()).toEqual([there, "local"]);
		wiring.stop();
		expect(off).toBe(1);
	});

	test("a box that is removed while it is scanned: the scan ends, and what it still writes goes too", async () => {
		const box = "box-00000001";
		let boxes = [{ id: "local" }, { id: box }];
		let changed = () => {};
		const cancelled: string[] = [];
		const fails: ((error: Error) => void)[] = [];
		const registered: JobImpl<unknown>[] = [];
		const { wiring } = make({
			jobs: {
				register: (impl: JobImpl<unknown>) => registered.push(impl),
				start: async () => ({ id: "x" }),
				list: () => [{ id: "scan1", kind: "disk.scan" }],
				activeParams: () => [{ id: "scan1", params: { box } }],
				activeOn: () => [],
				cancel: async (id: string) => {
					cancelled.push(id);
				},
			},
			boxes: {
				list: () => boxes.slice(1).map(({ id }) => ({ id, name: "garage" })),
				filesystems: () => ({ mounts: [], state: "live", asOf: 1 }),
			},
			scanOnBox: () =>
				new Promise((_resolve, reject) => {
					fails.push(reject);
				}),
			listed: {
				list: () => boxes,
				onChange: (callback: () => void) => {
					changed = callback;
					return () => {};
				},
			},
		});
		const { store } = wiring.parts;
		wiring.start();
		const job = registered.find((j) => j.kind === "disk.scan");
		const running = job?.run({
			id: "scan1",
			params: {
				box,
				roots: ["/", "/srv"].map((root) => ({ root, kind: "local" })),
			},
			host: {} as never,
			// the cancel has not reached the job yet
			signal: new AbortController().signal,
			progress() {},
			step() {},
			log() {},
		});
		await vi.waitFor(() => expect(fails).toHaveLength(1));
		expect(store.boxes()).toEqual([box]);
		boxes = [{ id: "local" }];
		changed();
		expect(cancelled).toEqual(["scan1"]);
		expect(store.boxes()).toEqual([]);
		// the first root fails, and the second one begins a row for a box that is gone
		fails[0]?.(new Error("gone"));
		await vi.waitFor(() => expect(fails).toHaveLength(2));
		fails[1]?.(new Error("gone"));
		await expect(running).rejects.toThrow();
		expect(store.boxes()).toEqual([]);
		wiring.stop();
	});

	test("the owners of a second box are asked of its own drivers, and only while it answers", async () => {
		const box = "box-00000001";
		const asked: string[] = [];
		let state = "live";
		const docker = (name: string) => ({
			containers: async () => {
				asked.push(name);
				return [
					{
						name: `${name}-app`,
						project: null,
						mounts: [
							{ type: "bind", source: "/srv/x", target: "/x", rw: true },
						],
					},
				];
			},
		});
		const vm = (name: string) => ({
			list: async () => {
				asked.push(`vm of ${name}`);
				return [];
			},
			dumpXml: async () => "",
			pools: async () => [],
		});
		const { wiring } = make({
			host: {
				activity: { facts: async () => ({ mounts: [] }) },
				helper: { available: async () => true, call: async () => ({}) },
				docker: docker("here"),
				dockers: { on: () => docker("there") },
				vm: { ...vm("here"), on: (id: string) => vm(id) },
			},
			boxes: {
				list: () => [{ id: box, name: "garage" }],
				filesystems: () => ({ mounts: [], state, asOf: 1 }),
			},
		});
		const { owners } = wiring.parts;
		const names = async (of: string) =>
			(await owners.of(of, ["/srv/x/deep"]))["/srv/x/deep"]?.map(
				(o) => o.container,
			);
		expect(await names(box)).toEqual(["there-app"]);
		expect(asked).toEqual(["there", `vm of ${box}`]);
		expect(await names("local")).toEqual(["here-app"]);
		// a backup cache, the notes and the NAS shares are this server's
		const theirs = await owners.of(box, [
			"/var/lib/neo/x",
			"/mnt/neo/media/x",
			"/var/log",
		]);
		expect(theirs["/var/lib/neo/x"]?.map((o) => o.link)).toEqual([
			"/settings/boxes",
		]);
		expect(theirs["/mnt/neo/media/x"]).toEqual([]);
		expect(theirs["/var/log"]?.[0]?.link).toBe("/settings/boxes");
		state = "away";
		expect(await names(box)).toEqual([]);
	});
});
