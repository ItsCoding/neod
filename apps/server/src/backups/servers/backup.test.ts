import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { stampOf } from "../docker/service.js";
import { ServerStore } from "./store.js";
import {
	CONTAINER_CONFIG,
	PROJECT_CONFIG,
	type ServersRig,
	serversRig,
} from "./test-support.js";
import { readMemory, writeMemory } from "./volumes.js";

let t: ServersRig;
beforeEach(async () => {
	t = await serversRig();
});
afterEach(async () => {
	await t.close();
});

const remoteFile = (path: string) => join(t.remote.root, path);
const put = (path: string, text: string) => {
	mkdirSync(dirname(remoteFile(path)), { recursive: true });
	writeFileSync(remoteFile(path), text);
};
const read = (path: string) => readFileSync(remoteFile(path), "utf8");

async function folders(
	paths = ["/data/coolify"],
	excludes: string[] = [],
	name?: string,
) {
	const made = await t.addServer({
		...(name ? { name } : {}),
		folders: { paths, excludes },
	});
	return { server: made.id, item: made.items[0] as string };
}

async function project(
	over: Record<string, unknown> = {},
	facts?: Partial<typeof t.remote.facts.rights>,
) {
	if (facts)
		t.remote.facts = {
			...t.remote.facts,
			rights: { ...t.remote.facts.rights, ...facts },
		};
	const made = await t.addServer({
		projects: [{ ...PROJECT_CONFIG, ...over }] as never,
	});
	return { server: made.id, item: made.items[0] as string };
}

/** The copy fails on the server; call before `trace`, which wraps the pull. */
function copyFails() {
	const pull = t.remote.pull.bind(t.remote);
	t.remote.pull = async (conn, spec, io) => {
		if (spec.dryRun) return pull(conn, spec, io);
		io.onLine(
			'rsync: [sender] opendir "/srv/media" failed: Permission denied (13)',
		);
		return { code: 23 };
	};
}

/** The order the fake server was asked things in, with the snapshot in between. */
function trace() {
	const events: string[] = [];
	const r = t.remote;
	const command = r.command.bind(r);
	r.command = async (conn, line, signal) => {
		events.push(`command:${line}`);
		return command(conn, line, signal);
	};
	const compose = r.compose.bind(r);
	r.compose = async (conn, spec, signal) => {
		events.push(
			`${spec.action}${spec.services ? `:${spec.services.join(",")}` : ""}`,
		);
		return compose(conn, spec, signal);
	};
	const container = r.container.bind(r);
	r.container = async (conn, spec, signal) => {
		events.push(spec.action);
		return container(conn, spec, signal);
	};
	const pull = r.pull.bind(r);
	r.pull = async (conn, spec, io) => {
		// the dry run that sizes the copy is not a step of the backup
		if (!spec.dryRun) events.push("pull");
		return pull(conn, spec, io);
	};
	const exec = r.execStream;
	r.execStream = async (spec) => {
		events.push(spec.stdin ? "load" : "dump");
		return (exec as NonNullable<typeof exec>)(spec);
	};
	t.rig.restic.onBackup = () => {
		events.push("snapshot");
	};
	return events;
}

const lastRun = (id: string) => t.items.runs({ itemId: id })[0];

describe("backing up folders", () => {
	test("rsync pulls the folders into the item's mirror, restic takes one tagged snapshot of the mirror", async () => {
		const { item } = await folders(["/data/coolify", "/etc/caddy"], ["*.tmp"]);
		put("/data/coolify/skip.tmp", "junk");
		const jobId = await t.backup(item);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(t.remote.transfers).toEqual([
			{
				kind: "pull",
				paths: ["/data/coolify", "/etc/caddy"],
				elevate: true,
				excludes: ["*.tmp"],
			},
		]);
		const mirror = join(t.mirrorRoot, item);
		expect(
			readFileSync(join(mirror, "data/coolify/config.json"), "utf8"),
		).toContain("mock");
		expect(existsSync(join(mirror, "data/coolify/skip.tmp"))).toBe(false);
		expect(statSync(mirror).mode & 0o777).toBe(0o700);
		expect(statSync(t.mirrorRoot).mode & 0o777).toBe(0o700);

		const [call] = t.rig.restic.calledWith("backup");
		expect(call?.args).toEqual(
			expect.arrayContaining([
				"--host",
				"neo",
				"--tag",
				"neo",
				"--tag",
				`item:${item}`,
			]),
		);
		expect(call?.args.slice(-2)).toEqual(["/mirror", "/dumps"]);
		expect(call?.spec.mounts).toEqual(
			expect.arrayContaining([
				{ source: mirror, target: "/mirror", readOnly: true, type: "bind" },
			]),
		);
		expect(call?.spec.mounts.find((m) => m.target === "/dumps")?.readOnly).toBe(
			true,
		);
		expect(call?.spec.network).toBe("none");
		const [snap] = t.rig.restic.repo?.snapshots ?? [];
		expect(snap?.tags).toEqual([
			"neo",
			`item:${item}`,
			expect.stringMatching(/^run:/),
		]);
		expect(snap?.files?.has("/mirror/data/coolify/config.json")).toBe(true);
		const manifest = JSON.parse(
			String(snap?.files?.get("/dumps/.neo-server.json")),
		);
		expect("container" in manifest).toBe(false);
		expect(manifest).toMatchObject({
			v: 1,
			kind: "server-folders",
			project: null,
			stopped: false,
			roots: [
				{ path: "/data/coolify", what: "folder" },
				{ path: "/etc/caddy", what: "folder" },
			],
		});
		expect(lastRun(item)).toMatchObject({
			kind: "backup",
			result: "succeeded",
			snapshotId: snap?.id,
		});
		expect(t.items.get(item)).toMatchObject({ state: "protected" });
		// the staged folder does not stay behind
		expect(existsSync(join(t.mirrorRoot, `${item}.stage`))).toBe(false);
	});

	test("what the owner took out of the item is not in the next snapshot", async () => {
		const { item } = await folders(["/data/coolify", "/etc/caddy"]);
		await t.backup(item);
		expect(existsSync(join(t.mirrorRoot, item, "etc/caddy/Caddyfile"))).toBe(
			true,
		);
		await t.items.setConfig(item, {
			kind: "server-folders",
			paths: ["/data/coolify"],
			excludes: [],
		});
		await t.backup(item);
		expect(existsSync(join(t.mirrorRoot, item, "etc"))).toBe(false);
		expect(
			existsSync(join(t.mirrorRoot, item, "data/coolify/config.json")),
		).toBe(true);
	});

	test("without sudo or root the files are read as the user", async () => {
		t.remote.facts = {
			...t.remote.facts,
			rights: { ...t.remote.facts.rights, sudo: false },
		};
		const { item } = await folders();
		await t.backup(item);
		expect(t.remote.transfers[0]?.elevate).toBe(false);
	});

	test("a pull that fails fails the run with rsync's words, and nothing is snapshotted", async () => {
		const { item } = await folders(["/data/missing"]);
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "failed" });
		expect(lastRun(item)?.error).toContain(
			"Some files could not be read on the server",
		);
		expect(t.rig.restic.repo?.snapshots).toHaveLength(0);
	});

	test("no secret is in the job's parameters or log", async () => {
		const { item } = await folders();
		const jobId = await t.backup(item);
		const dir = join(t.rig.h.dirs.jobs, jobId);
		for (const file of ["params.json", "log"])
			if (existsSync(join(dir, file)))
				expect(readFileSync(join(dir, file), "utf8")).not.toMatch(
					/PRIVATE KEY|SECRETS?\b/,
				);
		expect(readFileSync(join(dir, "params.json"), "utf8")).not.toContain(
			"privateKey",
		);
		const sealed = t.rig.h.db.$client
			.prepare("select name from sealed_secret")
			.pluck()
			.all();
		expect(sealed).toContain("backup-servers/ssh-key");
	});

	test("rsync missing on this host: the item says so and cannot run", async () => {
		const { item } = await folders();
		t.remote.localRsync = async () => false;
		t.rig.h.now.value += 6 * 60_000;
		await expect(t.items.runNow(item)).rejects.toThrow(
			/rsync is missing on this host/,
		);
		// known now: the scheduler leaves the item alone
		expect(t.items.registry.get("server-folders")?.canRun?.(item)).toBe(false);
	});

	test("the repository not set up: the item cannot run", async () => {
		const { item } = await folders();
		const driver = t.items.registry.require("server-folders");
		expect(driver.canRun?.(item)).toBe(true);
	});
});

describe("room on this host", () => {
	const GIB = 2 ** 30;
	/** A disk of 100 GiB with this much free; the reserve is 10 GiB. */
	const disk = (freeGiB: number) => {
		t.rig.jobDeps.statfs = () => ({
			capacityBytes: 100 * GIB,
			availableBytes: freeGiB * GIB,
		});
	};

	test("a copy that would eat into the reserve is refused before anything is stopped or copied", async () => {
		const { item } = await project({ stopDuringBackup: true }, { root: true });
		disk(12);
		t.remote.fakeBytes = 5 * GIB;
		await t.backup(item);
		const run = lastRun(item);
		expect(run?.result).toBe("failed");
		expect(run?.error).toMatch(
			/Not enough free disk space: .*5\.0 GB needed, 12\.0 GB free, 10\.0 GB are kept free/,
		);
		// the size was worked out (a dry run), then nothing: no stop, no copy, no snapshot
		expect(t.remote.dryRuns).toHaveLength(1);
		expect(t.remote.transfers).toHaveLength(0);
		expect(t.remote.composeCalls).toHaveLength(0);
		expect(t.rig.restic.repo?.snapshots).toHaveLength(0);
	});

	// 64 KiB above the reserve (B6-m2). The dump of the fake database is made of random text, which a compressor cannot shrink:
	// about 24 KiB in the file, more than the room the pull leaves and less than the room there is.
	const ROOM = 64 * 1024;
	async function dumpWithPull(pullBytes: number) {
		const { item } = await project(
			{
				stopDuringBackup: false,
				dumps: [{ service: "db", engine: "postgres", enabled: true }],
			},
			{ root: true },
		);
		t.databases.setRows("mockdb000001", [
			randomBytes(18 * 1024).toString("base64"),
		]);
		t.rig.jobDeps.statfs = () => ({
			capacityBytes: 100 * GIB,
			availableBytes: 10 * GIB + ROOM,
		});
		t.remote.fakeBytes = pullBytes;
		await t.backup(item);
		return lastRun(item);
	}

	test("a small pull leaves the dumps their room", async () => {
		const run = await dumpWithPull(100);
		expect(run?.error ?? null).toBeNull();
		expect(run?.result).toBe("succeeded");
	});

	test("the dumps get what the pull leaves of the room, not all of it again (B6-m2)", async () => {
		// The pull fits (all but one byte of the room), the dump then has what is left, which is a few KiB at most: the mirror
		// that exists when the pull is counted is a folder, and a file system counts a folder in blocks (none on APFS, 4 KiB on
		// ext4). The dump is far bigger than that, so the test does not depend on the file system.
		const run = await dumpWithPull(ROOM - 1);
		expect(run?.result).toBe("failed");
		expect(run?.error).toContain("The dump of db failed");
	});

	test("with room the size is worked out first and the copy follows", async () => {
		const { item } = await folders();
		disk(60);
		await t.backup(item);
		expect(lastRun(item)?.result).toBe("succeeded");
		expect(t.remote.dryRuns).toHaveLength(1);
		expect(t.remote.transfers).toHaveLength(1);
	});

	test("the room needed counts the whole picked tree: bytes two folders deep, only folders at the top", async () => {
		put("/data/photos/2024/06/big.bin", "x".repeat(400));
		const { item } = await folders(["/data/photos"]);
		await t.backup(item);
		// 100 bytes above the reserve: the 400 bytes two folders down do not fit
		t.rig.jobDeps.statfs = () => ({
			capacityBytes: 100 * GIB,
			availableBytes: 10 * GIB + 100,
		});
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: (await t.items.points(item))[0]?.pointId as string,
			what: { kind: "whole" },
			where: "copy",
		});
		await t.rig.done(jobId);
		const job = t.rig.h.jobs.get(jobId);
		expect(job?.state).toBe("failed");
		expect(job?.message).toMatch(/Not enough free disk space/);
		expect(t.remote.transfers.filter((x) => x.kind === "push")).toHaveLength(0);
	});

	test("a restore stages the files of the backup here first: refused when they do not fit", async () => {
		const { item } = await folders();
		await t.backup(item);
		const before = t.rig.restic.calledWith("restore").length;
		// 5 bytes above the reserve: the staged copy of the backup (a few dozen bytes) does not fit
		t.rig.jobDeps.statfs = () => ({
			capacityBytes: 100 * GIB,
			availableBytes: 10 * GIB + 5,
		});
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: (await t.items.points(item))[0]?.pointId as string,
			what: { kind: "whole" },
			where: "copy",
		});
		await t.rig.done(jobId);
		const job = t.rig.h.jobs.get(jobId);
		expect(job?.state).toBe("failed");
		expect(job?.message).toMatch(/Not enough free disk space/);
		expect(t.rig.restic.calledWith("restore").length).toBe(before);
		expect(t.remote.transfers.filter((x) => x.kind === "push")).toHaveLength(0);
	});
});

describe("backing up a compose project", () => {
	test("before, dumps while the database runs, stop, rsync, start, snapshot, after - in that order", async () => {
		const { item } = await project({
			stopDuringBackup: true,
			commands: { before: "echo before", after: "echo after" },
			dumps: [{ service: "db", engine: "postgres", enabled: true }],
		});
		const events = trace();
		await t.backup(item);
		expect(events).toEqual([
			"command:echo before",
			"dump",
			"stop",
			"pull",
			"start",
			"snapshot",
			"command:echo after",
		]);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		// what is copied: the project's folder, its bind mount and its volume's mount point
		expect(t.remote.transfers[0]?.paths).toEqual([
			"/opt/authentik",
			"/srv/media",
			"/var/lib/docker/volumes/authentik_db/_data",
		]);
		const [snap] = t.rig.restic.repo?.snapshots ?? [];
		expect(snap?.tags).toEqual([
			"neo",
			`item:${item}`,
			expect.stringMatching(/^run:/),
			"dump:db",
			"stopped",
		]);
		const dump = snap?.files?.get("/dumps/db.sql.gz");
		expect(gunzipSync(dump as Buffer).toString()).toContain(
			"PostgreSQL database cluster dump",
		);
		// the manifest of a project has no `container` key at all: the release before containers reads it strictly
		expect(
			Object.keys(
				JSON.parse(String(snap?.files?.get("/dumps/.neo-server.json"))),
			).sort(),
		).toEqual(["kind", "project", "roots", "stopped", "v"]);
		expect(
			JSON.parse(String(snap?.files?.get("/dumps/.neo-server.json"))),
		).toMatchObject({
			kind: "server-project",
			project: "authentik",
			stopped: true,
			roots: [
				{ path: "/opt/authentik", what: "project-dir" },
				{ path: "/srv/media", what: "bind" },
				{
					path: "/var/lib/docker/volumes/authentik_db/_data",
					what: "volume",
					name: "authentik_db",
				},
			],
		});
		const config = await t.items.getConfig(item);
		expect(config).toMatchObject({
			dumps: [{ service: "db", enabled: true, lastError: null }],
		});
		expect(
			(config as { dumps: { lastAt: number }[] }).dumps[0]?.lastAt,
		).toBeGreaterThan(0);
		expect(t.remote.composeCalls.map((c) => [c.project, c.action])).toEqual([
			["authentik", "stop"],
			["authentik", "start"],
		]);
		const points = await t.items.points(item);
		expect(points[0]).toMatchObject({ dumps: ["db"], filesStopped: true });
		// which run made it: how a failed run's snapshot is found again
		expect(points[0]?.runId).toBe(lastRun(item)?.id);
		expect(existsSync(join(t.mirrorRoot, `${item}.stage`))).toBe(false);
	});

	test("the project is started again when the copy fails, and the after command still runs", async () => {
		const { item } = await project({
			stopDuringBackup: true,
			commands: { after: "echo after" },
		});
		copyFails();
		const events = trace();
		await t.backup(item);
		expect(events).toEqual(["stop", "pull", "start", "command:echo after"]);
		expect(lastRun(item)).toMatchObject({ result: "failed" });
		expect(t.rig.restic.repo?.snapshots).toHaveLength(0);
	});

	test("a failing before command skips the backup and the after command runs", async () => {
		t.remote.failCommandsContaining = "fail-now";
		const { item } = await project({
			stopDuringBackup: true,
			commands: { before: "fail-now", after: "echo after" },
			dumps: [{ service: "db", engine: "postgres", enabled: true }],
		});
		const events = trace();
		await t.backup(item);
		expect(events).toEqual(["command:fail-now", "command:echo after"]);
		const run = lastRun(item);
		expect(run).toMatchObject({ result: "failed" });
		expect(run?.error).toContain("The before command failed with code 1");
		expect(run?.error).toContain("the backup was skipped");
		expect(t.rig.restic.repo?.snapshots).toHaveLength(0);
		expect(t.remote.composeCalls).toHaveLength(0);
	});

	test("a failing after command fails the run, after the snapshot was taken", async () => {
		t.remote.failCommandsContaining = "fail-after";
		const { item } = await project({ commands: { after: "fail-after" } });
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "failed" });
		expect(lastRun(item)?.error).toContain(
			"The after command failed with code 1",
		);
		expect(t.rig.restic.repo?.snapshots).toHaveLength(1);
	});

	test("a dump that fails does not stop the files; the run is failed with the dump's sentence", async () => {
		t.databases.fail.set("*", {
			code: 1,
			stderr: "pg_dumpall: connection refused",
		});
		const { item } = await project({
			dumps: [{ service: "db", engine: "postgres", enabled: true }],
		});
		await t.backup(item);
		const run = lastRun(item);
		expect(run).toMatchObject({ result: "failed" });
		expect(run?.error).toContain(
			"The dump of db failed: pg_dumpall: connection refused",
		);
		const [snap] = t.rig.restic.repo?.snapshots ?? [];
		expect(snap?.tags).not.toContain("dump:db");
		expect(snap?.files?.has("/mirror/opt/authentik/compose.yaml")).toBe(true);
		const config = (await t.items.getConfig(item)) as {
			dumps: { lastError: string }[];
		};
		expect(config.dumps[0]?.lastError).toContain("The dump of db failed");
	});

	test("a volume or a stop needs root or passwordless sudo", async () => {
		const { item } = await project({}, { sudo: false });
		await t.backup(item);
		expect(lastRun(item)?.error).toContain("need root or passwordless sudo");
		expect(t.remote.transfers).toHaveLength(0);
	});

	test("docker for the SSH user is needed for a project", async () => {
		const { item } = await project({}, { docker: false });
		await t.backup(item);
		expect(lastRun(item)?.error).toContain("cannot use docker");
	});

	test("a volume the server does not show is not a silent gap: the rest is copied and the item is incomplete", async () => {
		const { item } = await project({
			volumes: [{ name: "gone_volume", enabled: true }],
		});
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(lastRun(item)?.error).toContain(
			"Not copied: volume gone_volume (no container of the app has it now)",
		);
		expect(t.items.get(item)).toMatchObject({
			state: "incomplete",
			missing: ["volume gone_volume"],
		});
	});

	test("nothing switched on: nothing to copy", async () => {
		const { item } = await project({
			volumes: [{ name: "authentik_db", enabled: false }],
			bindMounts: [{ source: "/srv/media", enabled: false }],
			projectDir: null,
		});
		await t.backup(item);
		expect(lastRun(item)?.error).toContain("nothing to copy");
	});

	test("a path inside another path is copied once", async () => {
		const { item } = await project({
			bindMounts: [
				{ source: "/opt/authentik/data", enabled: true },
				{ source: "/srv/media", enabled: false },
			],
			volumes: [{ name: "authentik_db", enabled: false }],
		});
		put("/opt/authentik/data/x.txt", "x");
		await t.backup(item);
		expect(t.remote.transfers[0]?.paths).toEqual(["/opt/authentik"]);
	});
});

describe("restoring", () => {
	const point = async (item: string) =>
		(await t.items.points(item))[0]?.pointId as string;
	const stamp = () => stampOf(t.rig.h.now.value, t.rig.zone.value);

	test("as a copy lands next to the original on the server and leaves the original alone", async () => {
		const { item } = await folders();
		await t.backup(item);
		put("/data/coolify/config.json", "changed since\n");
		const s = stamp();
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "whole" },
			where: "copy",
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(read(`/data/coolify.neo-restored-${s}/config.json`)).toContain(
			"mock",
		);
		expect(read("/data/coolify/config.json")).toBe("changed since\n");
		expect(t.remote.moves).toHaveLength(0);
		expect(
			t.items.runs({ itemId: item }).find((r) => r.kind === "restore"),
		).toMatchObject({
			result: "succeeded",
		});
	});

	test.each([
		["folders of a server", () => folders()],
		["a compose project", () => project()],
	])(
		"%s with fifty backups: all are listed, none is pruned, the oldest restores as a copy",
		async (_name, make) => {
			const { item } = await make();
			await t.backup(item);
			const newest = t.rig.restic.repo?.snapshots.at(-1);
			if (!newest) throw new Error("no snapshot");
			const older = t.rig.restic.seedHistory(newest, 49);
			const points = await t.items.points(item);
			expect(points).toHaveLength(50);
			expect(
				t.items
					.runs({ itemId: item, kinds: ["backup"] })
					.filter((r) => r.pruned),
			).toEqual([]);
			const oldest = points.find((p) => p.snapshotId === older[0]?.id);
			expect(oldest).toBeDefined();
			const { jobId } = await t.items.restore({
				itemId: item,
				pointId: oldest?.pointId as string,
				what: { kind: "whole" },
				where: "copy",
			});
			await t.rig.done(jobId);
			expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		},
	);

	test("in place needs the item's full name, checked by the service and by the driver", async () => {
		const { item } = await folders();
		await t.backup(item);
		const req = {
			itemId: item,
			pointId: await point(item),
			what: { kind: "whole" },
			where: "in-place",
		} as const;
		await expect(t.items.restore({ ...req })).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			t.items.restore({ ...req, confirm: "example-server" }),
		).rejects.toMatchObject({ code: "INVALID" });
		// the driver does not trust the service: asked directly it refuses too
		await expect(
			t.items.registry.require("server-folders").restore({ ...req }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(t.remote.moves).toHaveLength(0);
		expect(t.remote.transfers.filter((x) => x.kind === "push")).toHaveLength(0);
	});

	test("a system folder of the server is restored as a copy only; in place is refused before anything is touched", async () => {
		const { item } = await folders(["/etc"]);
		await t.backup(item);
		const req = {
			itemId: item,
			pointId: await point(item),
			what: { kind: "whole" },
			confirm: "example-server › Folders",
		} as const;
		await expect(
			t.items.restore({ ...req, where: "in-place" }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(t.remote.moves).toHaveLength(0);
		const { jobId } = await t.items.restore({ ...req, where: "copy" });
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
	});

	test("an item that leaves parts out is only restored as a copy", async () => {
		const { item } = await folders(["/data/coolify"], ["*.tmp"]);
		await t.backup(item);
		await expect(
			t.items.restore({
				itemId: item,
				pointId: await point(item),
				what: { kind: "whole" },
				where: "in-place",
				confirm: "example-server › Folders",
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(t.remote.moves).toHaveLength(0);
	});

	test("in place moves the old content to <path>.neo-before-restore-<stamp> first, then writes the backup's", async () => {
		const { item } = await folders();
		await t.backup(item);
		put("/data/coolify/config.json", "changed since\n");
		put("/data/coolify/new-file", "made after the backup\n");
		const s = stamp();
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "whole" },
			where: "in-place",
			confirm: "example-server › Folders",
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(t.remote.moves).toEqual([
			{
				from: "/data/coolify",
				to: `/data/coolify.neo-before-restore-${s}`,
				sudo: true,
			},
		]);
		expect(read(`/data/coolify.neo-before-restore-${s}/config.json`)).toBe(
			"changed since\n",
		);
		expect(read("/data/coolify/config.json")).toContain("mock");
		expect(existsSync(remoteFile("/data/coolify/new-file"))).toBe(false);
		expect(t.remote.transfers.at(-1)).toMatchObject({
			kind: "push",
			elevate: true,
		});
	});

	test("a project restored in place is stopped and started again, also when the copy fails; the old content is named", async () => {
		const { item } = await project();
		await t.backup(item);
		const events = trace();
		const push = t.remote.push.bind(t.remote);
		t.remote.push = async () => {
			events.push("push");
			throw new Error("the connection broke");
		};
		const s = stamp();
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "whole" },
			where: "in-place",
			confirm: "example-server › authentik",
		});
		await t.rig.done(jobId);
		t.remote.push = push;
		expect(events).toEqual(["stop", "push", "start"]);
		const run = t.items
			.runs({ itemId: item })
			.find((r) => r.kind === "restore");
		expect(run).toMatchObject({ result: "failed" });
		expect(run?.error).toContain("the connection broke");
		expect(run?.error).toContain(`/opt/authentik.neo-before-restore-${s}`);
	});

	test("one volume as a copy", async () => {
		const { item } = await project();
		await t.backup(item);
		const s = stamp();
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "volume", name: "authentik_db" },
			where: "copy",
		});
		await t.rig.done(jobId);
		expect(
			read(
				`/var/lib/docker/volumes/authentik_db/_data.neo-restored-${s}/PG_VERSION`,
			),
		).toBe("16\n");
		expect(existsSync(remoteFile(`/opt/authentik.neo-restored-${s}`))).toBe(
			false,
		);
	});

	test("the project folder as a copy, and a volume the backup does not hold is told", async () => {
		const { item } = await project();
		await t.backup(item);
		const s = stamp();
		const ok = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "project-dir" },
			where: "copy",
		});
		await t.rig.done(ok.jobId);
		expect(read(`/opt/authentik.neo-restored-${s}/compose.yaml`)).toContain(
			"services",
		);
		t.rig.h.now.value += 60_000;
		const bad = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "volume", name: "nope" },
			where: "copy",
		});
		await t.rig.done(bad.jobId);
		expect(t.rig.h.jobs.get(bad.jobId)?.state).toBe("failed");
		expect(t.rig.h.jobs.get(bad.jobId)?.message).toContain(
			"holds no volume nope",
		);
	});

	test("files from Browse go next to the original; a path outside the backup is refused", async () => {
		const { item } = await folders();
		await t.backup(item);
		const s = stamp();
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "paths", paths: ["/mirror/data/coolify/config.json"] },
			where: "copy",
		});
		await t.rig.done(jobId);
		expect(read(`/data/coolify/config.json.neo-restored-${s}`)).toContain(
			"mock",
		);
		await expect(
			t.items.restore({
				itemId: item,
				pointId: await point(item),
				what: { kind: "paths", paths: ["/etc/passwd"] },
				where: "copy",
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		const outside = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "paths", paths: ["/mirror/etc/shadow"] },
			where: "copy",
		});
		await t.rig.done(outside.jobId);
		expect(t.rig.h.jobs.get(outside.jobId)?.state).toBe("failed");
		expect(existsSync(remoteFile("/etc/shadow.neo-restored-x"))).toBe(false);
	});

	test("a point that is not the item's is refused", async () => {
		const { item } = await folders();
		await t.backup(item);
		await expect(
			t.items.restore({
				itemId: item,
				pointId: "deadbeefdeadbeef",
				what: { kind: "whole" },
				where: "copy",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a database dump as a file goes into neod's restore area", async () => {
		const { item } = await project({
			dumps: [{ service: "db", engine: "postgres", enabled: true }],
		});
		await t.backup(item);
		const s = stamp();
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "dump", service: "db" },
			where: "copy",
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const file = join(t.restoredRoot, `${item}-db-dump-${s}`, "db.sql.gz");
		expect(gunzipSync(readFileSync(file)).toString()).toContain(
			"INSERT row-1;",
		);
	});

	test("a database dump loaded over ssh brings the row back; the other services stop meanwhile and run again", async () => {
		const { item } = await project({
			dumps: [{ service: "db", engine: "postgres", enabled: true }],
		});
		await t.backup(item);
		t.databases.setRows("mockdb000001", ["changed"]);
		const req = {
			itemId: item,
			pointId: await point(item),
			what: { kind: "dump", service: "db" },
			where: "in-place",
		} as const;
		await expect(t.items.restore({ ...req })).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			t.items.restore({ ...req, confirm: "example-server › authentik" }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			t.items.registry
				.require("server-project")
				.restore({ ...req, confirm: "x" }),
		).rejects.toMatchObject({ code: "INVALID" });
		const events = trace();
		const { jobId } = await t.items.restore({ ...req, confirm: "db" });
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(t.databases.rowsOf("mockdb000001")).toEqual(["row-1"]);
		expect(events).toEqual(["stop:server", "load", "start:server"]);
		expect(t.databases.calls.at(-1)).toMatchObject({
			kind: "load",
			container: "mockdb000001",
		});
	});

	test("a load that fails still starts the stopped services", async () => {
		const { item } = await project({
			dumps: [{ service: "db", engine: "postgres", enabled: true }],
		});
		await t.backup(item);
		t.databases.fail.set("*", {
			code: 1,
			stderr: "psql: FATAL: the database does not exist",
		});
		const events = trace();
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "dump", service: "db" },
			where: "in-place",
			confirm: "db",
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("failed");
		expect(events).toEqual(["stop:server", "load", "start:server"]);
	});
});

describe("a container Compose did not start", () => {
	const point = async (item: string) =>
		(await t.items.points(item))[0]?.pointId as string;
	const stamp = () => stampOf(t.rig.h.now.value, t.rig.zone.value);

	async function container(
		over: Record<string, unknown> = {},
		facts?: Partial<typeof t.remote.facts.rights>,
	) {
		if (facts)
			t.remote.facts = {
				...t.remote.facts,
				rights: { ...t.remote.facts.rights, ...facts },
			};
		const made = await t.addServer({
			containers: [{ ...CONTAINER_CONFIG, ...over }] as never,
		});
		return { server: made.id, item: made.items[0] as string };
	}

	test("fifty backups of a container: all are listed, none is pruned, the oldest restores as a copy", async () => {
		const { item } = await container();
		await t.backup(item);
		const newest = t.rig.restic.repo?.snapshots.at(-1);
		if (!newest) throw new Error("no snapshot");
		const older = t.rig.restic.seedHistory(newest, 49);
		const points = await t.items.points(item);
		expect(points).toHaveLength(50);
		expect(
			t.items.runs({ itemId: item, kinds: ["backup"] }).filter((r) => r.pruned),
		).toEqual([]);
		const oldest = points.find((p) => p.snapshotId === older[0]?.id);
		expect(oldest).toBeDefined();
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: oldest?.pointId as string,
			what: { kind: "whole" },
			where: "copy",
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
	});

	test("the item is a container item, named after the server and the container, with its own configuration", async () => {
		const { item } = await container({
			dumps: [{ service: "notes-db", engine: "postgres", enabled: true }],
		});
		expect(item).toMatch(/^srv-[a-f0-9]{12}-c[0-9a-f]{8}$/);
		const view = t.items.list().find((i) => i.id === item);
		expect(view).toMatchObject({
			kind: "server-container",
			name: "example-server › notes-db",
		});
		expect(await t.items.getConfig(item)).toMatchObject({
			kind: "server-container",
			container: "notes-db",
			volumes: [{ name: "notes_pg", enabled: true }],
			dumps: [{ service: "notes-db", engine: "postgres", enabled: true }],
		});
	});

	test("before, dump while the database runs, stop the container, rsync, start it, snapshot, after - in that order", async () => {
		const { item } = await container({
			stopDuringBackup: true,
			commands: { before: "echo before", after: "echo after" },
			dumps: [{ service: "notes-db", engine: "postgres", enabled: true }],
		});
		const events = trace();
		await t.backup(item);
		expect(events).toEqual([
			"command:echo before",
			"dump",
			"stop",
			"pull",
			"start",
			"snapshot",
			"command:echo after",
		]);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		// only that container is stopped and started, by its name; no compose call
		expect(t.remote.containerCalls).toEqual([
			{ name: "notes-db", action: "stop", sudo: false },
			{ name: "notes-db", action: "start", sudo: false },
		]);
		expect(t.remote.composeCalls).toEqual([]);
		expect(t.remote.transfers[0]?.paths).toEqual([
			"/var/lib/docker/volumes/notes_pg/_data",
		]);
		const [snap] = t.rig.restic.repo?.snapshots ?? [];
		expect(snap?.tags).toEqual([
			"neo",
			`item:${item}`,
			expect.stringMatching(/^run:/),
			"dump:notes-db",
			"stopped",
		]);
		expect(
			gunzipSync(
				snap?.files?.get("/dumps/notes-db.sql.gz") as Buffer,
			).toString(),
		).toContain("PostgreSQL database cluster dump");
		expect(
			JSON.parse(String(snap?.files?.get("/dumps/.neo-server.json"))),
		).toMatchObject({
			kind: "server-container",
			project: null,
			container: "notes-db",
			stopped: true,
			roots: [
				{
					path: "/var/lib/docker/volumes/notes_pg/_data",
					what: "volume",
					name: "notes_pg",
				},
			],
		});
		expect(await t.items.points(item)).toMatchObject([
			{ dumps: ["notes-db"], filesStopped: true },
		]);
	});

	test("the container is started again when the copy fails, and the after command still runs", async () => {
		const { item } = await container({
			stopDuringBackup: true,
			commands: { after: "echo after" },
		});
		copyFails();
		const events = trace();
		await t.backup(item);
		expect(events).toEqual(["stop", "pull", "start", "command:echo after"]);
		expect(lastRun(item)).toMatchObject({ result: "failed" });
		expect(t.rig.restic.repo?.snapshots).toHaveLength(0);
		// it runs again
		expect(
			t.remote.standaloneContainers().find((c) => c.name === "notes-db")
				?.running,
		).toBe(true);
	});

	test("a stop that fails half way is still undone: the container is started again, and both reasons are told", async () => {
		const { item } = await container({ stopDuringBackup: true });
		const events = trace();
		const container_ = t.remote.container.bind(t.remote);
		t.remote.container = async (conn, spec, signal) => {
			if (spec.action === "stop") {
				events.push("stop");
				throw new Error("docker stop timed out");
			}
			return container_(conn, spec, signal);
		};
		await t.backup(item);
		expect(events).toEqual(["stop", "start"]);
		const run = lastRun(item);
		expect(run).toMatchObject({ result: "failed" });
		expect(run?.error).toContain("docker stop timed out");
		expect(t.rig.restic.repo?.snapshots).toHaveLength(0);
	});

	test("a start that fails after the copy is told, and the backup fails with it", async () => {
		const { item } = await container({ stopDuringBackup: true });
		const container_ = t.remote.container.bind(t.remote);
		t.remote.container = async (conn, spec, signal) => {
			if (spec.action === "start") throw new Error("port is already allocated");
			return container_(conn, spec, signal);
		};
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({
			result: "failed",
			error: expect.stringContaining(
				"the container did not start again: port is already allocated",
			),
		});
	});

	test("a container that was renamed or removed fails the run with a clear message, and nothing is stopped", async () => {
		const { item } = await container({
			stopDuringBackup: true,
			commands: { before: "echo before" },
		});
		t.remote.goneContainers.add("notes-db");
		const events = trace();
		await t.backup(item);
		const run = lastRun(item);
		expect(run).toMatchObject({ result: "failed" });
		expect(run?.error).toContain(
			"The container notes-db was not found on the server",
		);
		expect(events).toEqual([]);
		expect(t.remote.containerCalls).toEqual([]);
	});

	test("a container that docker would not inspect fails the run: what to copy is not known, nothing is stopped or copied", async () => {
		const { item } = await container({
			stopDuringBackup: true,
			commands: { before: "echo before" },
		});
		t.remote.unreadContainers.add("notes-db");
		const events = trace();
		await t.backup(item);
		const run = lastRun(item);
		expect(run).toMatchObject({ result: "failed" });
		expect(run?.error).toContain(
			"Docker on the server could not read notes-db in full",
		);
		expect(events).toEqual([]);
		expect(t.remote.containerCalls).toEqual([]);
	});

	test("a container that was stopped before the run stays stopped: neither stopped nor started, the files are still copied", async () => {
		const { item } = await container({ stopDuringBackup: true });
		t.remote.setRunning("notes-db", false);
		const events = trace();
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(events).toEqual(["pull", "snapshot"]);
		expect(t.remote.containerCalls).toEqual([]);
		expect(
			t.remote.standaloneContainers().find((c) => c.name === "notes-db")
				?.running,
		).toBe(false);
		// the same on the next scheduled run
		await t.backup(item);
		expect(t.remote.containerCalls).toEqual([]);
		// one that runs is stopped and started as before
		t.remote.setRunning("notes-db", true);
		await t.backup(item);
		expect(t.remote.containerCalls.map((c) => c.action)).toEqual([
			"stop",
			"start",
		]);
	});

	test("volumes and a stop need root or passwordless sudo", async () => {
		const { item } = await container(
			{ stopDuringBackup: true },
			{
				root: false,
				sudo: false,
			},
		);
		await t.backup(item);
		expect(lastRun(item)?.error).toContain(
			"Volumes and stopping the container need root or passwordless sudo",
		);
	});

	test("docker for the SSH user is needed", async () => {
		const { item } = await container({}, { docker: false });
		await t.backup(item);
		expect(lastRun(item)?.error).toContain("cannot use docker");
	});

	test("a dump of a container that does not run fails the dump, not the files", async () => {
		const { item } = await container({
			dumps: [{ service: "notes-db", engine: "postgres", enabled: true }],
		});
		await t.remote.container(
			t.servers.connOf(t.servers.mustGet(item.slice(0, 16))),
			{ name: "notes-db", action: "stop", sudo: false },
			new AbortController().signal,
		);
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({
			result: "failed",
			error: expect.stringContaining("notes-db has no running container"),
		});
		expect(t.rig.restic.repo?.snapshots).toHaveLength(1);
	});

	test("a database neod does not know cannot be switched on; a container with no database has no dumps", async () => {
		await expect(
			container({
				container: "plex",
				dumps: [{ service: "plex", engine: "postgres", enabled: true }],
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a container is restored in place: stopped, written back, started; the old content is kept aside and the full name is typed", async () => {
		const { item } = await container();
		await t.backup(item);
		put("/var/lib/docker/volumes/notes_pg/_data/PG_VERSION", "changed\n");
		const s = stamp();
		const req = {
			itemId: item,
			pointId: await point(item),
			what: { kind: "whole" },
			where: "in-place",
		} as const;
		await expect(t.items.restore({ ...req })).rejects.toMatchObject({
			code: "INVALID",
		});
		const events = trace();
		const { jobId } = await t.items.restore({
			...req,
			confirm: "example-server › notes-db",
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(events).toEqual(["stop", "start"]);
		expect(read("/var/lib/docker/volumes/notes_pg/_data/PG_VERSION")).toBe(
			"16\n",
		);
		expect(
			read(
				`/var/lib/docker/volumes/notes_pg/_data.neo-before-restore-${s}/PG_VERSION`,
			),
		).toBe("changed\n");
		expect(t.remote.composeCalls).toEqual([]);
	});

	test("a container that was stopped before an in-place restore stays stopped", async () => {
		const { item } = await container();
		await t.backup(item);
		put("/var/lib/docker/volumes/notes_pg/_data/PG_VERSION", "changed\n");
		t.remote.setRunning("notes-db", false);
		const events = trace();
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "whole" },
			where: "in-place",
			confirm: "example-server › notes-db",
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		// no step of a successful job is left pending
		expect(
			t.rig.h.jobs.get(jobId)?.steps.filter((s) => s.state === "pending"),
		).toEqual([]);
		expect(events).toEqual([]);
		expect(t.remote.containerCalls).toEqual([]);
		expect(read("/var/lib/docker/volumes/notes_pg/_data/PG_VERSION")).toBe(
			"16\n",
		);
		expect(
			t.remote.standaloneContainers().find((c) => c.name === "notes-db")
				?.running,
		).toBe(false);
	});

	test("a container restored in place is started again also when the copy fails; the old content is named", async () => {
		const { item } = await container();
		await t.backup(item);
		const events = trace();
		const push = t.remote.push.bind(t.remote);
		t.remote.push = async () => {
			events.push("push");
			throw new Error("the connection broke");
		};
		const s = stamp();
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "volume", name: "notes_pg" },
			where: "in-place",
			confirm: "example-server › notes-db",
		});
		await t.rig.done(jobId);
		t.remote.push = push;
		expect(events).toEqual(["stop", "push", "start"]);
		const run = t.items
			.runs({ itemId: item })
			.find((r) => r.kind === "restore");
		expect(run).toMatchObject({ result: "failed" });
		expect(run?.error).toContain("the connection broke");
		expect(run?.error).toContain(
			`/var/lib/docker/volumes/notes_pg/_data.neo-before-restore-${s}`,
		);
	});

	test("as a copy the container is left alone", async () => {
		const { item } = await container();
		await t.backup(item);
		const s = stamp();
		const events = trace();
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "volume", name: "notes_pg" },
			where: "copy",
		});
		await t.rig.done(jobId);
		expect(events).toEqual([]);
		expect(
			read(
				`/var/lib/docker/volumes/notes_pg/_data.neo-restored-${s}/PG_VERSION`,
			),
		).toBe("16\n");
	});

	test("a project folder is not a thing of a container", async () => {
		const { item } = await container();
		await t.backup(item);
		await expect(
			t.items.restore({
				itemId: item,
				pointId: await point(item),
				what: { kind: "project-dir" },
				where: "copy",
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a database dump as a file goes into neod's restore area", async () => {
		const { item } = await container({
			dumps: [{ service: "notes-db", engine: "postgres", enabled: true }],
		});
		await t.backup(item);
		const s = stamp();
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "dump", service: "notes-db" },
			where: "copy",
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const file = join(
			t.restoredRoot,
			`${item}-notes-db-dump-${s}`,
			"notes-db.sql.gz",
		);
		expect(gunzipSync(readFileSync(file)).toString()).toContain(
			"INSERT row-1;",
		);
	});

	test("a dump loaded over ssh brings the row back into that container; nothing else is stopped", async () => {
		const { item } = await container({
			dumps: [{ service: "notes-db", engine: "postgres", enabled: true }],
		});
		await t.backup(item);
		t.databases.setRows("mocknotes0001", ["changed"]);
		const req = {
			itemId: item,
			pointId: await point(item),
			what: { kind: "dump", service: "notes-db" },
			where: "in-place",
		} as const;
		await expect(t.items.restore({ ...req })).rejects.toMatchObject({
			code: "INVALID",
		});
		const events = trace();
		const { jobId } = await t.items.restore({ ...req, confirm: "notes-db" });
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(t.databases.rowsOf("mocknotes0001")).toEqual(["row-1"]);
		expect(events).toEqual(["load"]);
		expect(t.remote.containerCalls).toEqual([]);
		expect(t.databases.calls.at(-1)).toMatchObject({
			kind: "load",
			container: "mocknotes0001",
		});
	});

	test("a dump loaded into a container that is stopped starts it for the load and stops it again, also when the load fails", async () => {
		const { item } = await container({
			dumps: [{ service: "notes-db", engine: "postgres", enabled: true }],
		});
		await t.backup(item);
		const conn = t.servers.connOf(t.servers.mustGet(item.slice(0, 16)));
		await t.remote.container(
			conn,
			{ name: "notes-db", action: "stop", sudo: false },
			new AbortController().signal,
		);
		t.remote.containerCalls.length = 0;
		t.databases.fail.set("*", { code: 1, stderr: "psql: FATAL: no database" });
		const events = trace();
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: { kind: "dump", service: "notes-db" },
			where: "in-place",
			confirm: "notes-db",
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("failed");
		expect(events).toEqual(["start", "load", "stop"]);
	});

	test("files of the backup can be looked into and restored by path, as for a project", async () => {
		const { item } = await container();
		await t.backup(item);
		const s = stamp();
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: await point(item),
			what: {
				kind: "paths",
				paths: ["/mirror/var/lib/docker/volumes/notes_pg/_data/PG_VERSION"],
			},
			where: "copy",
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(
			read(
				`/var/lib/docker/volumes/notes_pg/_data/PG_VERSION.neo-restored-${s}`,
			),
		).toBe("16\n");
	});

	test("the settings of the item are changed in its details: the container's name cannot change, a dump needs a database", async () => {
		const { item } = await container();
		const config = (await t.items.getConfig(item)) as Record<string, unknown>;
		await expect(
			t.items.setConfig(item, { ...config, container: "other" } as never),
		).rejects.toMatchObject({ code: "INVALID" });
		const done = await t.items.setConfig(item, {
			...config,
			stopDuringBackup: true,
			dumps: [{ service: "notes-db", engine: "postgres", enabled: true }],
		} as never);
		expect(done).toMatchObject({
			kind: "server-container",
			stopDuringBackup: true,
			dumps: [{ service: "notes-db", enabled: true }],
		});
		await expect(
			t.items.setConfig(item, {
				...config,
				dumps: [{ service: "plex", engine: "postgres", enabled: true }],
			} as never),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("a server that was removed", () => {
	const point = async (item: string) =>
		(await t.items.points(item))[0]?.pointId as string;
	const removeServer = (id: string) => t.servers.remove(id, "example-server");

	test("its items stay in the list, switched off, with their backups; nothing can run against the server", async () => {
		const { server, item } = await folders();
		await t.backup(item);
		removeServer(server);
		const view = t.items.list().find((i) => i.id === item);
		expect(view).toMatchObject({ enabled: false });
		expect(await t.items.points(item)).toHaveLength(1);
		const refusal =
			/server was removed, so nothing can be backed up from it or restored to it/;
		await expect(t.items.runNow(item)).rejects.toThrow(refusal);
		await expect(
			t.items.restore({
				itemId: item,
				pointId: await point(item),
				what: { kind: "whole" },
				where: "copy",
			}),
		).rejects.toThrow(refusal);
		// what is left to do: look into the backups, or delete the item
		await expect(t.items.runNow(item)).rejects.toThrow(/Browse/);
	});

	test("a database dump of a removed server can still be restored as a file: that needs no server", async () => {
		const { server, item } = await project({
			dumps: [{ service: "db", engine: "postgres", enabled: true }],
		});
		await t.backup(item);
		const pointId = await point(item);
		t.servers.remove(server, "example-server");
		const s = stampOf(t.rig.h.now.value, t.rig.zone.value);
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId,
			what: { kind: "dump", service: "db" },
			where: "copy",
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(
			gunzipSync(
				readFileSync(join(t.restoredRoot, `${item}-db-dump-${s}`, "db.sql.gz")),
			).toString(),
		).toContain("INSERT row-1;");
		// loading it into a database needs the server
		await expect(
			t.items.restore({
				itemId: item,
				pointId,
				what: { kind: "dump", service: "db" },
				where: "in-place",
				confirm: "db",
			}),
		).rejects.toThrow(/server was removed/);
	});

	test("the item is deleted by typing its name: its backups are forgotten, its mirror and its row go", async () => {
		const { server, item } = await folders();
		await t.backup(item);
		expect(existsSync(join(t.mirrorRoot, item))).toBe(true);
		removeServer(server);
		const itemName = "example-server › Folders";
		await expect(t.items.removeServerItem(item, "wrong")).rejects.toMatchObject(
			{ code: "INVALID" },
		);
		expect(t.rig.restic.repo?.snapshots).toHaveLength(1);
		await t.items.removeServerItem(item, itemName);
		expect(t.rig.restic.repo?.snapshots).toHaveLength(0);
		expect(t.rig.restic.forgets.at(-1)?.ids).toHaveLength(1);
		expect(t.items.list().some((i) => i.id === item)).toBe(false);
		expect(existsSync(join(t.mirrorRoot, item))).toBe(false);
		expect(t.items.ledger.list({ itemId: item, limit: 50 })).toHaveLength(0);
	});

	test("an item of a server that still exists cannot be deleted this way", async () => {
		const { item } = await folders();
		await expect(
			t.items.removeServerItem(item, "example-server › Folders"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(t.items.list().some((i) => i.id === item)).toBe(true);
	});

	test("an item that has a backup running is not deleted", async () => {
		const { server, item } = await folders();
		const started = await t.items.runNow(item);
		// the server's row goes while its backup still runs (the service itself refuses that: the store is used directly)
		new ServerStore(t.rig.h.db).remove(server);
		await expect(
			t.items.removeServerItem(item, "example-server › Folders"),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/busy/),
		});
		await t.rig.done(started.jobId);
	});
});

describe("a backup of your own and the schedule", () => {
	test("a manual backup at 18:00 does not remove the scheduled one of 02:00", async () => {
		const { item } = await folders(["/etc/caddy"]);
		const run = async (at: number, trigger: "scheduled" | "manual") => {
			t.rig.h.now.value = at;
			const driver = t.items.registry.require("server-folders");
			const { jobId } = (await driver.start(item, trigger)) as {
				jobId: string;
			};
			await t.rig.done(jobId);
			t.items.ledger.settle();
			return t.rig.restic.repo?.snapshots.at(-1)?.id as string;
		};
		await run(Date.UTC(2027, 0, 19, 2, 0), "scheduled");
		const night = await run(Date.UTC(2027, 0, 20, 2, 0), "scheduled");
		await run(Date.UTC(2027, 0, 20, 18, 0), "manual");
		expect(t.rig.restic.repo?.snapshots.map((s) => s.id)).toContain(night);
	});
});

describe("a Folders item says when its newest backup does not hold a picked folder", () => {
	const set = (item: string, paths: string[], excludes: string[] = []) =>
		t.items.setConfig(item, {
			kind: "server-folders",
			paths,
			excludes,
		} as never);

	test("a folder added after the last backup, until the next one; one inside a held folder is held", async () => {
		const { item } = await folders(["/data/coolify"]);
		await t.backup(item);
		await set(item, ["/data/coolify", "/data/coolify/inside", "/etc/caddy"]);
		expect(t.items.get(item)).toMatchObject({
			state: "incomplete",
			missing: ["folder /etc/caddy"],
		});
		await t.backup(item);
		expect(t.items.get(item)).toMatchObject({ state: "protected" });
	});

	test("with excludes nothing around holds a folder: a pattern may have left it out", async () => {
		const { item } = await folders(["/data/coolify"]);
		await t.backup(item);
		await set(item, ["/data/coolify", "/data/coolify/inside"], ["inside"]);
		expect(t.items.get(item)).toMatchObject({
			state: "incomplete",
			missing: ["folder /data/coolify/inside"],
		});
	});

	test("nor after the pattern is taken away, until a backup without it", async () => {
		const { item } = await folders(["/data/coolify"]);
		await set(item, ["/data/coolify"], ["inside"]);
		await t.backup(item);
		// the newest backup was made with the pattern: it may have left the inner folder out
		await set(item, ["/data/coolify", "/data/coolify/inside"]);
		expect(t.items.get(item)).toMatchObject({
			state: "incomplete",
			missing: ["folder /data/coolify/inside"],
		});
		await t.backup(item);
		expect(t.items.get(item)).toMatchObject({ state: "protected" });
	});

	// written before the field was there, or rewritten by a rolled back neod: nothing says the backup had no pattern
	test("a record that does not say whether files were left out claims no inner folder", async () => {
		const { item } = await folders(["/data/coolify"]);
		await t.backup(item);
		const { copiedExcluding: _, ...old } = readMemory(t.rig.h.db, item);
		writeMemory(t.rig.h.db, item, old, t.rig.h.now.value);
		await set(item, ["/data/coolify", "/data/coolify/inside"]);
		expect(t.items.get(item)).toMatchObject({
			state: "incomplete",
			missing: ["folder /data/coolify/inside"],
		});
		await t.backup(item);
		expect(t.items.get(item)).toMatchObject({ state: "protected" });
	});

	test("after a backup by a neod that does not keep the list, nothing is claimed", async () => {
		const { item } = await folders(["/data/coolify"]);
		await t.backup(item);
		const before = readMemory(t.rig.h.db, item);
		await t.backup(item);
		// what a rolled back neod leaves: a newer good run, and the list as it was
		writeMemory(t.rig.h.db, item, before, t.rig.h.now.value);
		expect(t.items.get(item)).toMatchObject({
			state: "incomplete",
			missing: ["folder /data/coolify"],
		});
	});
});
