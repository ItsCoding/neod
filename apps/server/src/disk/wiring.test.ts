import type { HostDrivers } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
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
		expect(wiring.parts.store.latest("/")?.state).toBe("done");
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
		const owners = await wiring.parts.owners.of([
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
		await wiring.parts.owners.of(["/"]);
		expect(asked).toEqual([]);
	});

	test("start recovers scans a stopped neod left running and stop is safe to call twice", () => {
		const { wiring, db } = make();
		const id = wiring.parts.store.begin("/", "local");
		wiring.start();
		expect(wiring.parts.store.get(id)?.state).toBe("failed");
		wiring.stop();
		wiring.stop();
		expect(
			db.$client.prepare("select count(*) from disk_scan").pluck().get(),
		).toBe(1);
	});
});
