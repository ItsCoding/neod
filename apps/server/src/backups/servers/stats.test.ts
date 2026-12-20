import { ServerStats } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	CONTAINER_CONFIG,
	PROJECT_CONFIG,
	type ServersRig,
	serversRig,
} from "./test-support.js";

// The disks of a saved server (B3): one read-only `df` over SSH, at most once a minute, with each scan and when the page opens.

let t: ServersRig;
beforeEach(async () => {
	t = await serversRig();
	t.rig.h.now.value = Date.UTC(2026, 11, 16, 10, 0);
});
afterEach(async () => {
	await t.close();
});

describe("the disks of a server", () => {
	test("answers with the file systems and when they were read, in the shape the page validates", async () => {
		const { id } = await t.addServer();
		const stats = await t.servers.stats(id);
		expect(ServerStats.parse(stats)).toEqual({
			at: Date.UTC(2026, 11, 16, 10, 0),
			error: null,
			disks: t.remote.diskList,
		});
	});

	test("asks for the folders, bind mounts, project folders and the volume folder of its items, each once", async () => {
		const { id } = await t.addServer({
			folders: {
				paths: ["/home/backup/documents", "/srv/media"],
				excludes: [],
			},
			projects: [
				{
					...PROJECT_CONFIG,
					volumes: [...PROJECT_CONFIG.volumes],
					dumps: [],
					bindMounts: [
						{ source: "/srv/media", enabled: true },
						{ source: "/srv/off", enabled: false },
					],
				},
			],
			containers: [
				{
					...CONTAINER_CONFIG,
					volumes: [...CONTAINER_CONFIG.volumes],
					bindMounts: [],
					dumps: [],
				},
			],
		});
		await t.servers.stats(id);
		const [paths] = t.remote.diskCalls;
		expect([...(paths ?? [])].sort()).toEqual(
			[
				"/home/backup/documents",
				"/opt/authentik",
				"/srv/media",
				"/var/lib/docker/volumes",
			].sort(),
		);
	});

	test("a switched off volume or folder is not asked for; a server without items is asked about the SSH user's home", async () => {
		const { id } = await t.addServer({
			projects: [
				{
					...PROJECT_CONFIG,
					volumes: [{ name: "authentik_db", enabled: false }],
					bindMounts: [],
					dumps: [],
					projectDir: { path: "/opt/authentik", enabled: false },
				},
			],
		});
		await t.servers.stats(id);
		expect(t.remote.diskCalls[0]).toEqual([]);
		const bare = await t.addServer({
			name: "bare",
			address: "bare.example.org",
		});
		await t.servers.stats(bare.id);
		expect(t.remote.diskCalls[1]).toEqual([]);
	});

	test("asks the server at most once a minute, also when several ask together", async () => {
		const { id } = await t.addServer();
		const [a, b] = await Promise.all([
			t.servers.stats(id),
			t.servers.stats(id),
		]);
		expect(a).toEqual(b);
		expect(t.remote.diskCalls).toHaveLength(1);
		t.rig.h.now.value += 59_000;
		await t.servers.stats(id);
		expect(t.remote.diskCalls).toHaveLength(1);
		t.rig.h.now.value += 2_000;
		const later = await t.servers.stats(id);
		expect(t.remote.diskCalls).toHaveLength(2);
		expect(later.at).toBe(t.rig.h.now.value);
	});

	test("a server that does not answer says why and keeps the last disks it had", async () => {
		const { id } = await t.addServer();
		await t.servers.stats(id);
		t.rig.h.now.value += 61_000;
		t.remote.failDisks = "df is missing";
		const failed = await t.servers.stats(id);
		expect(failed.error).toContain("df is missing");
		expect(failed.disks).toEqual(t.remote.diskList);
		// the failure is kept for the minute too: the server is not asked again at once
		await t.servers.stats(id);
		expect(t.remote.diskCalls).toHaveLength(2);
		t.rig.h.now.value += 61_000;
		t.remote.failDisks = null;
		expect((await t.servers.stats(id)).error).toBeNull();
	});

	test("a server that never answered has no disks and says why", async () => {
		const { id } = await t.addServer();
		t.remote.failDisks = "denied";
		const failed = await t.servers.stats(id);
		expect(failed).toMatchObject({
			disks: [],
			error: expect.stringContaining("denied"),
		});
	});

	test("every scan reads the disks, when a minute has passed; a scan that failed does not", async () => {
		const { id } = await t.addServer();
		await t.servers.stats(id);
		t.rig.h.now.value += 120_000;
		await t.servers.rescan(id);
		expect(t.remote.diskCalls).toHaveLength(2);
		t.rig.h.now.value += 120_000;
		t.remote.failProjects = "docker did not answer";
		await t.servers.rescan(id);
		expect(t.remote.diskCalls).toHaveLength(2);
	});

	test("what the server prints is validated again: nothing but numbers and a path reaches the page", async () => {
		const { id } = await t.addServer();
		t.remote.diskList = [
			{ mount: "/", totalBytes: 10, usedBytes: 4, freeBytes: 6 },
			{ mount: "not a path", totalBytes: 10, usedBytes: 4, freeBytes: 6 },
			{ mount: "/x", totalBytes: -1, usedBytes: 4, freeBytes: 6 },
			{ mount: "/y", totalBytes: Number.NaN, usedBytes: 4, freeBytes: 6 },
		];
		const stats = await t.servers.stats(id);
		expect(stats.disks.map((d) => d.mount)).toEqual(["/"]);
	});

	test("a server that is not there is not found", async () => {
		await expect(t.servers.stats("srv-aaaaaaaaaaaa")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("a removed server forgets its disks", async () => {
		const { id } = await t.addServer();
		await t.servers.stats(id);
		t.servers.remove(id, "example-server");
		await expect(t.servers.stats(id)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});
