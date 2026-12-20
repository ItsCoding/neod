import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { bindKey } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { BIND_FILE_SCRIPT } from "../../jobs/kinds/volume-restore.js";
import { ASIDE_SCRIPT } from "../folders/aside.js";
import { stampOf } from "./service.js";
import { type DockerBackupRig, dockerBackupRig } from "./test-support.js";

let rig: DockerBackupRig;
beforeEach(async () => {
	rig = await dockerBackupRig();
});
afterEach(async () => {
	await rig.close();
});

const put = (path: string, text: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
};
const opId = () => crypto.randomUUID();

const composeWith = (source: string, target = "/media") =>
	`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ${source}:${target}\n`;

/** A stack `app` that binds `source`, the bind mount switched on and backed up once; returns the snapshot id. */
async function backedUp(source: string): Promise<string> {
	await rig.setUp();
	await rig.deploy("app", composeWith(source), ["bind_outside_roots"]);
	await rig.service.setBinds("app", [{ source, enabled: true }]);
	const { jobId } = await rig.service.runNow("app");
	await rig.done(jobId);
	const id = rig.restic.repo?.snapshots.at(-1)?.id;
	if (!id) throw new Error("no snapshot");
	return id;
}

const restoreArgs = (
	snapshotId: string,
	key: string,
	target: "copy" | "in-place",
	confirm = "",
) => ({
	snapshotId,
	stack: "app" as never,
	item: { kind: "bind" as const, key },
	target,
	confirm,
	opId: opId(),
});

describe("restoring a bind mount as a copy", () => {
	test("the files land in a new folder of the restore area; the original is not touched", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "old");
		put(join(media, "photos", "b.txt"), "photo");
		const snapshotId = await backedUp(media);
		put(join(media, "a.txt"), "newer");
		const destRoot = join(rig.h.dirs.base, "restored");
		mkdirSync(destRoot);
		const key = bindKey(media);
		const { jobId } = await rig.service.restore(
			restoreArgs(snapshotId, key, "copy"),
			{ destRoot },
		);
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const result = rig.h.jobs.get(jobId)?.result as { restoredTo: string };
		expect(result.restoredTo.startsWith(`${destRoot}/app-bind-${key}-`)).toBe(
			true,
		);
		expect(readFileSync(join(result.restoredTo, "a.txt"), "utf8")).toBe("old");
		expect(
			readFileSync(join(result.restoredTo, "photos", "b.txt"), "utf8"),
		).toBe("photo");
		// the live folder is as the owner left it, and nothing was moved or stopped
		expect(readFileSync(join(media, "a.txt"), "utf8")).toBe("newer");
		expect(readdirSync(media).sort()).toEqual(["a.txt", "photos"]);
		expect(rig.restic.shells.some((s) => s.args[1] === ASIDE_SCRIPT)).toBe(
			false,
		);
		expect(
			(await rig.h.host.docker.containers({ project: "app" })).map(
				(c) => c.state,
			),
		).toEqual(["running"]);
	});

	test("a bind mount the stack does not bind any more can still be restored as a copy", async () => {
		await rig.setUp();
		await rig.deploy("app", composeWith(join(rig.bindsDir, "other")), [
			"bind_outside_roots",
		]);
		// a backup that holds a folder the stack does not bind (any more)
		const gone = join(rig.bindsDir, "gone");
		const key = bindKey(gone);
		const seeded = rig.restic.seed({
			time: rig.h.now.value,
			tags: ["neo", "stack:app", `bind:${key}`],
			paths: [`/data/_bind/${key}`],
			files: new Map([[`/data/_bind/${key}/a.txt`, Buffer.from("kept")]]),
		});
		const destRoot = join(rig.h.dirs.base, "restored");
		mkdirSync(destRoot);
		await expect(
			rig.service.restore(restoreArgs(seeded.id, key, "in-place", "app")),
		).rejects.toThrow(/does not bind that folder any more/);
		const { jobId } = await rig.service.restore(
			restoreArgs(seeded.id, key, "copy"),
			{ destRoot },
		);
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const result = rig.h.jobs.get(jobId)?.result as { restoredTo: string };
		expect(readFileSync(join(result.restoredTo, "a.txt"), "utf8")).toBe("kept");
	});

	test("the restore area is needed, and a key the backup does not hold is refused", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "old");
		const snapshotId = await backedUp(media);
		await expect(
			rig.service.restore(restoreArgs(snapshotId, bindKey(media), "copy")),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			rig.service.restore(
				restoreArgs(snapshotId, bindKey(join(rig.bindsDir, "x")), "copy"),
				{ destRoot: rig.h.dirs.base },
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(rig.restic.calledWith("restore")).toHaveLength(0);
	});
});

describe("restoring a bind mount in place", () => {
	test("needs the stack's name typed", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "old");
		const snapshotId = await backedUp(media);
		for (const confirm of ["", "App", "other"])
			await expect(
				rig.service.restore(
					restoreArgs(snapshotId, bindKey(media), "in-place", confirm),
				),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(rig.restic.calledWith("restore")).toHaveLength(0);
	});

	test("stops the stack, keeps the old content in a hidden folder of the folder itself, restores, starts again", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "old");
		const snapshotId = await backedUp(media);
		put(join(media, "a.txt"), "newer");
		put(join(media, "extra.txt"), "added later");
		const key = bindKey(media);
		let during: string[] = [];
		rig.restic.onRestore = async () => {
			during = (
				await rig.h.host.docker.containers({ project: "app", all: true })
			).map((c) => c.state);
		};
		const { jobId } = await rig.service.restore(
			restoreArgs(snapshotId, key, "in-place", "app"),
		);
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(during).toEqual(["exited"]);
		expect(
			(await rig.h.host.docker.containers({ project: "app" })).map(
				(c) => c.state,
			),
		).toEqual(["running"]);
		const stamp = stampOf(rig.h.now.value, "UTC");
		const aside = join(media, `.neo-before-restore-${stamp}`);
		// what was there is kept, what the backup holds is back
		expect(readFileSync(join(aside, "a.txt"), "utf8")).toBe("newer");
		expect(readFileSync(join(aside, "extra.txt"), "utf8")).toBe("added later");
		expect(readFileSync(join(media, "a.txt"), "utf8")).toBe("old");
		expect(existsSync(join(media, "extra.txt"))).toBe(false);
		// one bind mount for the move, the folder's own script, no network
		const shell = rig.restic.shells.find((s) => s.args[1] === ASIDE_SCRIPT);
		expect(shell).toMatchObject({
			network: "none",
			mounts: [{ source: media, target: `/host${media}`, readOnly: false }],
		});
		expect(shell?.args.slice(2)).toEqual(["sh", stamp, media]);
		const [call] = rig.restic.calledWith("restore");
		expect(
			call?.spec.mounts.find((m) => m.target === `/restore/data/_bind/${key}`),
		).toMatchObject({ source: media, type: "bind", readOnly: false });
		expect(rig.h.jobs.get(jobId)?.result).toMatchObject({
			restoredTo: media,
			keptAside: `.neo-before-restore-${stamp}`,
			keptAsideAll: [aside],
		});
	});

	test("a folder the stack does not bind any more, or a single file, is copy-only", async () => {
		const file = join(rig.bindsDir, "conf", "app.toml");
		put(file, "x = 1\n");
		await rig.setUp();
		await rig.deploy("app", composeWith(file, "/etc/app.toml"), [
			"bind_outside_roots",
		]);
		await rig.service.setBinds("app", [{ source: file, enabled: true }]);
		const { jobId: backup } = await rig.service.runNow("app");
		await rig.done(backup);
		const snapshotId = rig.restic.repo?.snapshots.at(-1)?.id as string;
		await expect(
			rig.service.restore(
				restoreArgs(snapshotId, bindKey(file), "in-place", "app"),
			),
		).rejects.toThrow(/one file; restore it as a copy/);
		await expect(
			rig.service.restore(
				restoreArgs(
					snapshotId,
					bindKey(join(rig.bindsDir, "nope")),
					"in-place",
					"app",
				),
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(rig.restic.calledWith("restore")).toHaveLength(0);
		expect(rig.restic.shells).toEqual([]);
	});

	test("a copy of one file lands under its own name", async () => {
		const file = join(rig.bindsDir, "conf", "app.toml");
		put(file, "x = 1\n");
		await rig.setUp();
		await rig.deploy("app", composeWith(file, "/etc/app.toml"), [
			"bind_outside_roots",
		]);
		await rig.service.setBinds("app", [{ source: file, enabled: true }]);
		const { jobId: backup } = await rig.service.runNow("app");
		await rig.done(backup);
		const snapshotId = rig.restic.repo?.snapshots.at(-1)?.id as string;
		const destRoot = join(rig.h.dirs.base, "restored");
		mkdirSync(destRoot);
		const { jobId } = await rig.service.restore(
			restoreArgs(snapshotId, bindKey(file), "copy"),
			{ destRoot },
		);
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const move = rig.restic.shells.find((s) => s.args[3] === bindKey(file));
		expect(move?.args.slice(-2)).toEqual([bindKey(file), "app.toml"]);
	});

	test("the job checks again: a folder switched off, or not in the stored switches, is never written", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "old");
		const snapshotId = await backedUp(media);
		const row = rig.h.service.store.byName("app") as { id: string };
		// the stack's switches no longer name the folder
		rig.service.setBindMounts(row.id, []);
		const job = await rig.h.jobs.start("volume.restore", {
			stack: "app",
			stackId: row.id,
			runId: "r1",
			repoDir: join(rig.shareDir, "neo-backups", "docker"),
			image: "restic@sha256:0",
			snapshotId,
			item: { kind: "bind", key: bindKey(media) },
			target: "in-place",
			projectDir: null,
			stamp: "20261215-1200",
			bindSource: media,
		});
		await rig.h.jobs.ended(job.id);
		expect(rig.h.jobs.get(job.id)?.state).toBe("failed");
		expect(rig.h.jobs.get(job.id)?.message).toMatch(
			/not a bind mount of this stack/,
		);
		expect(rig.restic.calledWith("restore")).toHaveLength(0);
		expect(rig.restic.shells).toEqual([]);
	});
});

describe("room for a copy in neod's restore area (RB3 I4)", () => {
	const tight = () => {
		rig.jobDeps.statfs = () => ({
			capacityBytes: 2 ** 40,
			availableBytes: 1000,
		});
	};
	const NO_ROOM = /Not enough free disk space.*restore area/;

	test("a bind copy that does not fit beside the reserve is refused before anything is written", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "x".repeat(5000));
		const snapshotId = await backedUp(media);
		const destRoot = join(rig.h.dirs.base, "restored");
		mkdirSync(destRoot);
		tight();
		await expect(
			rig.service.restore(restoreArgs(snapshotId, bindKey(media), "copy"), {
				destRoot,
			}),
		).rejects.toThrow(NO_ROOM);
		expect(readdirSync(destRoot)).toEqual([]);
		expect(rig.restic.calledWith("restore")).toHaveLength(0);
	});

	test("the job checks again: a job started without the server's check writes nothing", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "x".repeat(5000));
		const snapshotId = await backedUp(media);
		const row = rig.h.service.store.byName("app") as { id: string };
		const destDir = join(rig.h.dirs.base, "restored", "copy-1");
		const start = async (dest: string) => {
			const job = await rig.h.jobs.start("volume.restore", {
				stack: "app",
				stackId: row.id,
				runId: "r1",
				repoDir: join(rig.shareDir, "neo-backups", "docker"),
				image: "restic@sha256:0",
				snapshotId,
				item: { kind: "bind", key: bindKey(media) },
				target: "copy",
				projectDir: null,
				stamp: "20261215-1200",
				bindSource: null,
				destDir: dest,
				denied: [],
			});
			await rig.h.jobs.ended(job.id);
			return rig.h.jobs.get(job.id);
		};
		tight();
		const refused = await start(destDir);
		expect(refused?.state).toBe("failed");
		expect(refused?.message).toMatch(NO_ROOM);
		expect(existsSync(destDir)).toBe(false);
		expect(rig.restic.calledWith("restore")).toHaveLength(0);
	});

	test("the job re-checks the copy's folder: outside the restore area nothing is written (RB3 m6)", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "a");
		const snapshotId = await backedUp(media);
		const row = rig.h.service.store.byName("app") as { id: string };
		const elsewhere = join(rig.h.dirs.base, "elsewhere", "copy");
		const job = await rig.h.jobs.start("volume.restore", {
			stack: "app",
			stackId: row.id,
			runId: "r1",
			repoDir: join(rig.shareDir, "neo-backups", "docker"),
			image: "restic@sha256:0",
			snapshotId,
			item: { kind: "bind", key: bindKey(media) },
			target: "copy",
			projectDir: null,
			stamp: "20261215-1200",
			bindSource: null,
			destDir: elsewhere,
			denied: [],
		});
		await rig.h.jobs.ended(job.id);
		expect(rig.h.jobs.get(job.id)?.state).toBe("failed");
		expect(rig.h.jobs.get(job.id)?.message).toMatch(/restore area/);
		expect(existsSync(elsewhere)).toBe(false);
	});
});

describe("the copy of one file is put at the top under its own name, whatever the name (RB3 m5)", () => {
	const place = (name: string) => {
		const out = join(rig.h.dirs.base, `out-${name}`);
		const key = "srv-conf-12345678";
		put(join(out, "data", "_bind", key), "x = 1\n");
		// the script works in /out inside the container: here the same script runs in a folder of the test
		const done = spawnSync(
			"sh",
			["-c", BIND_FILE_SCRIPT.replace("/out", out), "sh", key, name],
			{ encoding: "utf8" },
		);
		return { out, done };
	};

	test.each(["data", "app.toml", "_bind"])("a file named %s", (name) => {
		const { out, done } = place(name);
		expect(done.status, done.stderr).toBe(0);
		expect(readFileSync(join(out, name), "utf8")).toBe("x = 1\n");
		expect(readdirSync(out)).toEqual([name]);
	});
});

describe("a bind mount that is neod's own place today is not restored, not even as a copy (RB3 I1)", () => {
	test("in place and as a copy are refused, and nothing is written", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "secret");
		const snapshotId = await backedUp(media);
		const destRoot = join(rig.h.dirs.base, "restored");
		mkdirSync(destRoot);
		const before = process.env.NEO_NOTES_DIR;
		process.env.NEO_NOTES_DIR = media;
		try {
			for (const target of ["copy", "in-place"] as const)
				await expect(
					rig.service.restore(
						restoreArgs(snapshotId, bindKey(media), target, "app"),
						{ destRoot },
					),
				).rejects.toThrow(/never reads/);
		} finally {
			if (before === undefined) delete process.env.NEO_NOTES_DIR;
			else process.env.NEO_NOTES_DIR = before;
		}
		expect(readdirSync(destRoot)).toEqual([]);
		expect(rig.restic.calledWith("restore")).toHaveLength(0);
	});
});
