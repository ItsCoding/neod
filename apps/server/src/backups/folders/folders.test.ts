import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { waitFor } from "../../stacks/test-support.js";
import { stampOf } from "../docker/service.js";
import { type ItemsRig, itemsRig } from "../items/test-support.js";

let t: ItemsRig;
beforeEach(async () => {
	t = await itemsRig();
});
afterEach(async () => {
	await t.close();
});

const config = (paths: string[], excludes: string[] = []) =>
	({ kind: "host-folders", paths, excludes }) as const;

async function make(
	paths: string[],
	name = "Documents",
	excludes: string[] = [],
) {
	return t.items.createFolders({ name, config: config(paths, excludes) });
}

async function backup(id: string) {
	const { jobId } = await t.items.runNow(id);
	await t.rig.done(jobId);
	t.rig.h.now.value += 60_000;
	return jobId;
}

describe("making folder items", () => {
	test("a new item has a derived group, the defaults of folders and servers, and is on", async () => {
		const dir = t.folder("docs", { "a.txt": "hello" });
		const view = await make([dir]);
		expect(view).toMatchObject({
			kind: "host-folders",
			name: "Documents",
			group: "this-host",
			enabled: true,
			state: "never",
			schedule: { mode: "defaults", at: "02:30", days: [] },
		});
		expect(view.id).toMatch(/^fld-[0-9a-f]{12}$/);
		expect(await t.items.getConfig(view.id)).toEqual(config([dir]));
	});

	test.each([
		["/", "the root"],
		["/proc/1", "below /proc"],
		["/var/lib/neo", "neod's state"],
		["/etc/neo/secrets", "neod's secrets"],
		["/var/lib/neo-gateway/caddy", "the gateway's token folder"],
		["/var/lib/neo-caddy/data", "Caddy's keys"],
		["/mnt/neo/nas", "a share mount"],
		["/etc/../root", "a .. segment"],
		["/etc//hosts", "a double slash"],
		["relative/path", "a relative path"],
	])("refuses %s (%s)", async (path) => {
		await expect(make([path])).rejects.toThrow();
	});

	test("refuses neod's folders wherever neo.env puts them, among them the restore area and the mirrors (RB3-2 N1, N2)", async () => {
		vi.stubEnv("NEO_RESTORED_DIR", "/data/neo-restored");
		vi.stubEnv("NEO_MIRROR_DIR", "/data/neo-mirror");
		vi.stubEnv("NEO_JOBS_DIR", "/data/neo-jobs");
		try {
			for (const path of [
				"/data/neo-restored",
				"/data/neo-mirror/srv",
				"/data/neo-jobs/x",
			])
				await expect(make([path])).rejects.toMatchObject({ code: "INVALID" });
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("a folder that holds a folder of neod's leaves it out of the backup (RB3-2 N1)", async () => {
		const dir = t.folder("docs", { "a.txt": "x" });
		const view = await make([dir]);
		vi.stubEnv("NEO_MIRROR_DIR", join(dir, "mirror"));
		try {
			await backup(view.id);
		} finally {
			vi.unstubAllEnvs();
		}
		const [call] = t.rig.restic.calledWith("backup");
		expect(call?.args).toContain(`--exclude=/host${join(dir, "mirror")}`);
	});

	test("refuses the share the repository itself lives on, and anything below it", async () => {
		await expect(make([t.rig.shareDir])).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(make([join(t.rig.shareDir, "sub")])).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("refuses a path that leads into a denied place through a link", async () => {
		const dir = t.folder("link", { "a.txt": "x" });
		t.links.set(dir, "/var/lib/neo");
		await expect(make([dir])).rejects.toMatchObject({ code: "INVALID" });
	});

	test("refuses a configuration of another kind", async () => {
		const dir = t.folder("docs", { "a.txt": "x" });
		const view = await make([dir]);
		await expect(
			t.items.setConfig(view.id, { kind: "neo" }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			t.items.setConfig(view.id, {
				kind: "stack",
				stack: "app",
				volumes: [],
				projectDir: true,
				stopDuringBackup: false,
				bindMounts: [],
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("changing the folders checks every path again", async () => {
		const dir = t.folder("docs", { "a.txt": "x" });
		const view = await make([dir]);
		await expect(
			t.items.setConfig(view.id, config([dir, "/proc/self"])),
		).rejects.toMatchObject({ code: "INVALID" });
		const other = t.folder("more", { "b.txt": "y" });
		await t.items.setConfig(view.id, config([dir, other], ["*.tmp"]));
		expect(await t.items.getConfig(view.id)).toEqual(
			config([dir, other], ["*.tmp"]),
		);
	});

	test("removing needs the item's name and keeps the backups in the repository", async () => {
		const dir = t.folder("docs", { "a.txt": "hello" });
		const view = await make([dir]);
		await backup(view.id);
		await expect(t.items.removeFolders(view.id, "nope")).rejects.toMatchObject({
			code: "INVALID",
		});
		await t.items.removeFolders(view.id, "Documents");
		expect(t.items.list().find((i) => i.id === view.id)).toBeUndefined();
		expect(t.rig.restic.repo?.snapshots).toHaveLength(1);
	});
});

describe("backing up", () => {
	test("is one snapshot tagged for the item, from read-only folders, one file system, host neod", async () => {
		const dir = t.folder("docs", { "a.txt": "hello", "sub/b.txt": "there" });
		const view = await make([dir], "Documents", ["*.tmp"]);
		const jobId = await backup(view.id);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const [call] = t.rig.restic.calledWith("backup");
		expect(call?.args).toEqual(
			expect.arrayContaining([
				"--host",
				"neo",
				"--tag",
				"neo",
				"--tag",
				`item:${view.id}`,
				"--one-file-system",
				"--exclude=*.tmp",
				// what an in-place restore moved aside is no part of the folder's backups
				"--exclude=.neo-before-restore-*",
			]),
		);
		expect(call?.args.at(-1)).toBe(`/host${dir}`);
		expect(call?.spec.mounts).toContainEqual({
			source: dir,
			target: `/host${dir}`,
			readOnly: true,
			type: "bind",
		});
		expect(call?.spec.network).toBe("none");
		const [snap] = t.rig.restic.repo?.snapshots ?? [];
		expect(snap?.tags).toEqual([
			"neo",
			`item:${view.id}`,
			expect.stringMatching(/^run:/),
		]);
		const [run] = t.items.runs({ itemId: view.id });
		expect(run).toMatchObject({
			kind: "backup",
			trigger: "manual",
			result: "succeeded",
			addedBytes: 4096,
			snapshotId: snap?.id,
			pruned: false,
		});
		expect(t.items.get(view.id)).toMatchObject({
			state: "protected",
			newest: { addedBytes: 4096 },
		});
	});

	test("a folder that contains neod's own state leaves it out", async () => {
		const view = await make(["/var/lib"], "Libs");
		await backup(view.id);
		const [call] = t.rig.restic.calledWith("backup");
		expect(call?.args).toEqual(
			expect.arrayContaining([
				"--exclude=/host/var/lib/neo",
				"--exclude=/host/var/lib/neo-cloudflared",
				"--exclude=/host/var/lib/neo-gateway",
				"--exclude=/host/var/lib/neo-caddy",
				"--exclude=/host/var/lib/docker",
			]),
		);
	});

	test("a path inside another path is not mounted twice", async () => {
		const dir = t.folder("docs", { "sub/b.txt": "x" });
		const view = await make([dir, join(dir, "sub")]);
		await backup(view.id);
		const [call] = t.rig.restic.calledWith("backup");
		const targets = call?.spec.mounts
			.filter((m) => m.target.startsWith("/host"))
			.map((m) => m.target);
		expect(targets).toEqual([`/host${dir}`]);
	});

	test("every run checks the paths again: a path that leads into a denied place now is refused and nothing starts", async () => {
		const dir = t.folder("docs", { "a.txt": "x" });
		const view = await make([dir]);
		t.links.set(dir, "/proc/1");
		await expect(t.items.runNow(view.id)).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(t.rig.restic.calledWith("backup")).toHaveLength(0);
		expect(t.items.runs({ itemId: view.id })).toEqual([]);
	});

	test("the job checks the paths itself too: what the server handed over is not trusted", async () => {
		const { repoDir, image } = await t.rig.service.repoReady();
		const params = (paths: string[]) => ({
			itemId: "fld-aaaaaaaaaaaa",
			runId: "r1",
			repoDir,
			image,
			denied: [],
			paths,
			excludes: [],
			retention: { daily: 1, weekly: 0, monthly: 0 },
			trigger: "manual" as const,
		});
		// a path that is denied by its text never gets a job
		await expect(
			t.rig.h.jobs.start("folder.backup", params(["/proc/1"])),
		).rejects.toThrow();
		// a folder that really leads into /dev (a link made after the server looked) fails the job before any container
		const link = join(t.hostDir, "devlink");
		symlinkSync("/dev", link);
		const job = await t.rig.h.jobs.start("folder.backup", params([link]));
		await t.rig.h.jobs.ended(job.id);
		expect(t.rig.h.jobs.get(job.id)).toMatchObject({
			state: "failed",
			message: expect.stringMatching(/never reads/),
		});
		expect(t.rig.restic.calledWith("backup")).toHaveLength(0);
	});

	test("the job refuses the repository's own share through a path too", async () => {
		const { repoDir, image } = await t.rig.service.repoReady();
		const job = await t.rig.h.jobs.start("folder.backup", {
			itemId: "fld-aaaaaaaaaaaa",
			runId: "r1",
			repoDir,
			image,
			denied: [t.rig.shareDir],
			paths: [join(t.rig.shareDir, "neo-backups")],
			excludes: [],
			retention: { daily: 1, weekly: 0, monthly: 0 },
			trigger: "manual",
		});
		await t.rig.h.jobs.ended(job.id);
		expect(t.rig.h.jobs.get(job.id)?.state).toBe("failed");
		expect(t.rig.restic.calledWith("backup")).toHaveLength(0);
	});

	test("one backup at a time per item", async () => {
		const dir = t.folder("docs", { "a.txt": "x" });
		const view = await make([dir]);
		let release: () => void = () => {};
		t.rig.restic.onBackup = () =>
			new Promise<void>((resolve) => {
				release = resolve;
			});
		const first = await t.items.runNow(view.id);
		await waitFor(
			() => t.rig.restic.calledWith("backup").length === 1,
			"the backup to start",
		);
		await expect(t.items.runNow(view.id)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/busy/),
		});
		expect(t.items.get(view.id).running).toBe(true);
		release();
		await t.rig.done(first.jobId);
		expect(t.items.get(view.id).running).toBe(false);
	});

	test("without a repository nothing starts and the reason is told", async () => {
		await t.close();
		t = await itemsRig({ repository: false });
		const dir = t.folder("docs", { "a.txt": "x" });
		const view = await make([dir]);
		await expect(t.items.runNow(view.id)).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/repository is not set up/),
		});
	});
});

describe("retention", () => {
	test("forgets by the item's tag as one series, never splitting by paths, and leaves other snapshots alone", async () => {
		const dir = t.folder("docs", { "a.txt": "x" });
		const view = await make([dir]);
		await t.items.setSchedule(view.id, {
			mode: "own",
			at: "04:00",
			days: [],
			retention: { daily: 1, weekly: 0, monthly: 0 },
		});
		const legacy = t.rig.restic.seed({
			time: t.rig.h.now.value - 40 * 86_400_000,
			tags: ["neo", "stack:app"],
			paths: ["/data/x"],
		});
		const other = t.rig.restic.seed({
			time: t.rig.h.now.value - 40 * 86_400_000,
			tags: ["neo", "item:fld-someoneelse1"],
			paths: ["/host/elsewhere"],
		});
		const scheduled = async () => {
			const driver = t.items.registry.require("host-folders");
			const { jobId } = (await driver.start(view.id, "scheduled")) as {
				jobId: string;
			};
			await t.rig.done(jobId);
			t.rig.h.now.value += 60_000;
			t.items.ledger.settle();
			return t.rig.restic.repo?.snapshots.at(-1)?.id as string;
		};
		const first = await scheduled();
		// the paths change between runs: the series is still one
		const more = t.folder("more", { "b.txt": "y" });
		await t.items.setConfig(view.id, config([dir, more]));
		const second = await scheduled();
		await scheduled();
		// exactly the ids the rule picked, and no policy of restic's own
		expect(t.rig.restic.forgets.map((x) => x.ids)).toEqual([[first], [second]]);
		expect(
			t.rig.restic
				.calledWith("forget")
				.some((c) => c.args.some((a) => a.startsWith("--keep"))),
		).toBe(false);
		const mine = (t.rig.restic.repo?.snapshots ?? []).filter((s) =>
			s.tags.includes(`item:${view.id}`),
		);
		expect(mine).toHaveLength(1);
		const ids = (t.rig.restic.repo?.snapshots ?? []).map((s) => s.id);
		expect(ids).toContain(legacy.id);
		expect(ids).toContain(other.id);
		// the runs that made the forgotten snapshots say so
		const points = await t.items.points(view.id);
		expect(points).toHaveLength(1);
		const runs = t.items.runs({ itemId: view.id });
		expect(runs.map((r) => r.pruned)).toEqual([false, true, true]);
		// a pruned run still counts for the strip, and the newest backup is a restorable one
		expect(t.items.get(view.id).strip.at(-1)).toBe("done");
		expect(t.items.get(view.id).newest?.at).toBe(runs[0]?.startedAt);
	});
});

describe("restoring", () => {
	async function backedUp() {
		const dir = t.folder("docs", { "a.txt": "original", "sub/b.txt": "deep" });
		const view = await make([dir]);
		await backup(view.id);
		const [point] = await t.items.points(view.id);
		return { dir, view, pointId: point?.pointId ?? "" };
	}

	test("as a copy goes into the restore area, next to nothing else, and is owned by neod", async () => {
		const { dir, view, pointId } = await backedUp();
		writeFileSync(join(dir, "a.txt"), "changed since");
		const { jobId } = await t.items.restore({
			itemId: view.id,
			pointId,
			what: { kind: "whole" },
			where: "copy",
		});
		await t.rig.done(jobId);
		const result = t.rig.h.jobs.get(jobId)?.result as { restoredTo: string };
		expect(result.restoredTo.startsWith(t.restoredRoot)).toBe(true);
		expect(result.restoredTo).toMatch(new RegExp(`${view.id}-\\d{8}-\\d{4}$`));
		expect(
			readFileSync(join(result.restoredTo, "host", dir, "a.txt"), "utf8"),
		).toBe("original");
		expect(
			readFileSync(join(result.restoredTo, "host", dir, "sub/b.txt"), "utf8"),
		).toBe("deep");
		// the live folder is untouched
		expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("changed since");
		// restic wrote below a folder of the job, from a read-only repository, and neo's user got the files
		const [call] = t.rig.restic.calledWith("restore");
		expect(call?.spec.mounts).toContainEqual({
			source: result.restoredTo,
			target: "/out",
			readOnly: false,
			type: "bind",
		});
		expect(t.rig.restic.shells.at(-1)?.args[1]).toMatch(/chown/);
		expect(
			t.items.runs({ itemId: view.id, kinds: ["restore"] })[0],
		).toMatchObject({
			kind: "restore",
			result: "succeeded",
		});
	});

	test("in place is refused without the item's exact name, whatever the sheet said", async () => {
		const { view, pointId } = await backedUp();
		for (const confirm of [undefined, "", "documents", "Documents ", "Docs"])
			await expect(
				t.items.restore({
					itemId: view.id,
					pointId,
					what: { kind: "whole" },
					where: "in-place",
					...(confirm !== undefined ? { confirm } : {}),
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(t.rig.restic.calledWith("restore")).toHaveLength(0);
		expect(t.rig.restic.shells).toHaveLength(0);
	});

	const restoreInPlace = async (view: { id: string }, pointId: string) => {
		const { jobId } = await t.items.restore({
			itemId: view.id,
			pointId,
			what: { kind: "whole" },
			where: "in-place",
			confirm: "Documents",
		});
		await t.rig.done(jobId);
		return t.rig.h.jobs.get(jobId);
	};

	test("in place moves the current content into a hidden folder of the folder itself (a rename on one file system), then replaces it", async () => {
		const { dir, view, pointId } = await backedUp();
		writeFileSync(join(dir, "a.txt"), "changed since");
		writeFileSync(join(dir, "new.txt"), "made later");
		const job = await restoreInPlace(view, pointId);
		expect(job?.state, job?.message).toBe("succeeded");
		const result = job?.result as { restoredTo: string; keptAside: string };
		expect(result.keptAside).toMatch(
			new RegExp(`^${dir}/\\.neo-before-restore-\\d{8}-\\d{4}$`),
		);
		// the old content is kept
		expect(readFileSync(join(result.keptAside, "a.txt"), "utf8")).toBe(
			"changed since",
		);
		expect(readFileSync(join(result.keptAside, "new.txt"), "utf8")).toBe(
			"made later",
		);
		// the folder holds the snapshot's content again, and the kept content
		expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("original");
		expect(readFileSync(join(dir, "sub/b.txt"), "utf8")).toBe("deep");
		expect(existsSync(join(dir, "new.txt"))).toBe(false);
		// one mount for the move (the folder itself: no second mount that would make the move a copy and a delete), one for restic
		const [shell] = t.rig.restic.shells;
		expect(shell?.mounts.map((m) => m.target)).toEqual([`/host${dir}`]);
		const [call] = t.rig.restic.calledWith("restore");
		expect(call?.spec.mounts).toContainEqual({
			source: dir,
			target: `/restore/host${dir}`,
			readOnly: false,
			type: "bind",
		});
	});

	test("in place stops with the old content named when the restore fails after it was moved", async () => {
		const { dir, view, pointId } = await backedUp();
		t.rig.restic.fail.restore = "disk full";
		const job = await restoreInPlace(view, pointId);
		expect(job?.state).toBe("failed");
		expect(job?.message).toMatch(/disk full/);
		expect(job?.message).toMatch(
			/previous content is kept in .*\.neo-before-restore-/,
		);
		expect(readdirSync(dir)).toEqual([
			expect.stringMatching(/^\.neo-before-restore-/),
		]);
	});

	test("in place refuses a folder with a mount point of another file system inside, before anything moves", async () => {
		const { dir, view, pointId } = await backedUp();
		mkdirSync(join(dir, "usb"));
		writeFileSync(join(dir, "usb", "movie.mkv"), "the drive");
		writeFileSync(join(dir, "a.txt"), "changed since");
		// what the container sees: a drive mounted below the folder
		t.rig.restic.mountPoints = [`/host${dir}/usb`];
		const job = await restoreInPlace(view, pointId);
		expect(job?.state).toBe("failed");
		expect(job?.message).toMatch(/mount point/);
		expect(job?.message).toMatch(/as a copy/);
		expect(t.rig.restic.calledWith("restore")).toHaveLength(0);
		expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("changed since");
		expect(readFileSync(join(dir, "usb", "movie.mkv"), "utf8")).toBe(
			"the drive",
		);
		expect(readdirSync(dir).sort()).toEqual(["a.txt", "sub", "usb"]);
	});

	test("in place never moves a folder of the system, or one that holds a place a backup never reads; a copy is offered", async () => {
		const parent = dirname(t.rig.shareDir);
		const view = await make([parent, "/mnt"], "Documents");
		for (const path of [parent, "/mnt"]) {
			const snap = t.rig.restic.seed({
				time: t.rig.h.now.value,
				tags: ["neo", `item:${view.id}`],
				paths: [`/host${path}`],
			});
			await expect(
				t.items.restore({
					itemId: view.id,
					pointId: snap.id,
					what: { kind: "whole" },
					where: "in-place",
					confirm: "Documents",
				}),
			).rejects.toMatchObject({
				code: "INVALID",
				message: expect.stringMatching(/as a copy/),
			});
		}
		expect(t.rig.restic.shells).toHaveLength(0);
		expect(t.rig.restic.calledWith("restore")).toHaveLength(0);
	});

	test("in place refuses a backup that left parts out with patterns, and the job refuses it on its own too", async () => {
		const dir = t.folder("docs", { "a.txt": "keep", "x.tmp": "excluded" });
		const view = await make([dir], "Documents", ["*.tmp"]);
		await backup(view.id);
		const [point] = await t.items.points(view.id);
		await expect(
			t.items.restore({
				itemId: view.id,
				pointId: point?.pointId ?? "",
				what: { kind: "whole" },
				where: "in-place",
				confirm: "Documents",
			}),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/as a copy/),
		});
		// the job does not trust the server's check
		const snap = t.rig.restic.repo?.snapshots[0];
		const started = await t.rig.h.jobs.start("folder.restore", {
			itemId: view.id,
			runId: "r1",
			repoDir: join(t.rig.shareDir, "restic"),
			image: "restic/restic@sha256:aa",
			denied: [],
			snapshotId: snap?.id,
			paths: [dir],
			target: "in-place",
			destDir: join(t.restoredRoot, "x"),
			stamp: "20261215-1200",
		});
		await t.rig.done(started.id);
		expect(t.rig.h.jobs.get(started.id)?.state).toBe("failed");
		expect(t.rig.h.jobs.get(started.id)?.message).toMatch(/as a copy/);
		expect(t.rig.restic.shells).toHaveLength(0);
		expect(readdirSync(dir).sort()).toEqual(["a.txt", "x.tmp"]);
	});

	test("a move that fails half way puts back what it moved, and restic writes nothing", async () => {
		const { dir, view, pointId } = await backedUp();
		writeFileSync(join(dir, "a.txt"), "changed since");
		// a `mv` that cannot move `sub` (the second entry)
		const bin = join(t.hostDir, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "mv"),
			'#!/bin/sh\ncase "$*" in *"/sub "*) echo "mv: cannot move sub" >&2; exit 1;; esac\nexec /bin/mv "$@"\n',
			{ mode: 0o755 },
		);
		t.rig.restic.shellEnv = { PATH: `${bin}:/usr/bin:/bin` };
		const job = await restoreInPlace(view, pointId);
		expect(job?.state).toBe("failed");
		expect(job?.message).toMatch(/could not be moved aside/);
		expect(t.rig.restic.calledWith("restore")).toHaveLength(0);
		// everything is where it was
		expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("changed since");
		expect(readFileSync(join(dir, "sub", "b.txt"), "utf8")).toBe("deep");
		expect(readdirSync(dir).sort()).toEqual(["a.txt", "sub"]);
	});

	test("a put-back that fails too says so and names the hidden folder instead of claiming that nothing changed", async () => {
		const { dir, view, pointId } = await backedUp();
		const bin = join(t.hostDir, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "mv"),
			'#!/bin/sh\ncase "$*" in *"/sub "*) echo "mv: cannot move sub" >&2; exit 1;; *"restore-"*"/a.txt /"*) echo "mv: cannot put back" >&2; exit 1;; esac\nexec /bin/mv "$@"\n',
			{ mode: 0o755 },
		);
		t.rig.restic.shellEnv = { PATH: `${bin}:/usr/bin:/bin` };
		const job = await restoreInPlace(view, pointId);
		expect(job?.state).toBe("failed");
		expect(job?.message).toMatch(/could not all be put back/);
		expect(job?.message).not.toMatch(/nothing was changed/);
		expect(job?.message).toContain(".neo-before-restore-");
		expect(t.rig.restic.calledWith("restore")).toHaveLength(0);
	});

	test("a move that cannot start (the hidden folder is taken) stops the restore with the content in place", async () => {
		const { dir, view, pointId } = await backedUp();
		const stamp = stampOf(t.rig.h.now.value, t.rig.zone.value);
		writeFileSync(join(dir, `.neo-before-restore-${stamp}`), "in the way");
		const job = await restoreInPlace(view, pointId);
		expect(job?.state).toBe("failed");
		expect(t.rig.restic.calledWith("restore")).toHaveLength(0);
		expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("original");
	});

	test("refuses a backup that names a folder neod never reads, whatever its tags say", async () => {
		const { view } = await backedUp();
		const forged = t.rig.restic.seed({
			time: t.rig.h.now.value,
			tags: ["neo", `item:${view.id}`],
			paths: ["/host/var/lib/neo"],
		});
		for (const where of ["copy", "in-place"] as const)
			await expect(
				t.items.restore({
					itemId: view.id,
					pointId: forged.id,
					what: { kind: "whole" },
					where,
					confirm: "Documents",
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(t.rig.restic.calledWith("restore")).toHaveLength(0);
	});

	test("a copy that does not fit beside the reserve is refused before anything is written, and the job asks again (RB3 I4)", async () => {
		const { view, pointId } = await backedUp();
		t.rig.jobDeps.statfs = () => ({
			capacityBytes: 2 ** 40,
			availableBytes: 10,
		});
		await expect(
			t.items.restore({
				itemId: view.id,
				pointId,
				what: { kind: "whole" },
				where: "copy",
			}),
		).rejects.toThrow(/Not enough free disk space.*restore area/);
		expect(t.rig.restic.calledWith("restore")).toHaveLength(0);
		expect(existsSync(t.restoredRoot)).toBe(false);
		// a job started without the server's check
		const dir = join(t.hostDir, "docs");
		const job = await t.rig.h.jobs.start("folder.restore", {
			itemId: view.id,
			runId: "r1",
			repoDir: join(t.rig.shareDir, "neo-backups", "docker"),
			image: "restic@sha256:0",
			denied: [],
			snapshotId: pointId,
			paths: [dir],
			target: "copy",
			destDir: join(t.restoredRoot, "forced"),
			stamp: "20261215-1200",
		});
		await t.rig.h.jobs.ended(job.id);
		expect(t.rig.h.jobs.get(job.id)?.state).toBe("failed");
		expect(t.rig.h.jobs.get(job.id)?.message).toMatch(
			/Not enough free disk space/,
		);
		expect(existsSync(join(t.restoredRoot, "forced"))).toBe(false);
	});

	test("a short start of an id does not pick a backup: eight characters or the whole id", async () => {
		const { view, pointId } = await backedUp();
		await expect(
			t.items.restore({
				itemId: view.id,
				pointId: pointId.slice(0, 3),
				what: { kind: "whole" },
				where: "copy",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const { jobId } = await t.items.restore({
			itemId: view.id,
			pointId: pointId.slice(0, 8),
			what: { kind: "whole" },
			where: "copy",
		});
		await t.rig.done(jobId);
	});

	test("refuses a backup of another item and one that is not in the repository", async () => {
		const { view } = await backedUp();
		const stranger = t.rig.restic.seed({
			time: t.rig.h.now.value,
			tags: ["neo", "item:fld-someoneelse1"],
			paths: ["/host/elsewhere"],
		});
		await expect(
			t.items.restore({
				itemId: view.id,
				pointId: stranger.id,
				what: { kind: "whole" },
				where: "copy",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			t.items.restore({
				itemId: view.id,
				pointId: "deadbeef",
				what: { kind: "whole" },
				where: "copy",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("in place only restores folders the item holds today; a copy may restore any of the backup", async () => {
		const { view } = await backedUp();
		const old = t.rig.restic.seed({
			time: t.rig.h.now.value + 1000,
			tags: ["neo", `item:${view.id}`],
			paths: ["/host/srv/gone"],
		});
		await expect(
			t.items.restore({
				itemId: view.id,
				pointId: old.id,
				what: { kind: "whole" },
				where: "in-place",
				confirm: "Documents",
			}),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/restore it as a copy/),
		});
		const { jobId } = await t.items.restore({
			itemId: view.id,
			pointId: old.id,
			what: { kind: "whole" },
			where: "copy",
		});
		await t.rig.done(jobId);
	});

	test("files and dumps are not restorable yet, and a folder is not a machine", async () => {
		const { view, pointId } = await backedUp();
		await expect(
			t.items.restore({
				itemId: view.id,
				pointId,
				what: { kind: "paths", paths: ["/a"] },
				where: "copy",
			}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(
			t.items.restore({
				itemId: view.id,
				pointId,
				what: { kind: "volume", name: "x" },
				where: "copy",
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			t.items.restore({
				itemId: view.id,
				pointId,
				what: { kind: "whole" },
				where: { vm: "new", name: "x", start: false },
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a point is forgotten only when the item owns it", async () => {
		const { view, pointId } = await backedUp();
		const stranger = t.rig.restic.seed({
			time: t.rig.h.now.value,
			tags: ["neo", "item:fld-someoneelse1"],
			paths: ["/host/elsewhere"],
		});
		await expect(
			t.items.deletePoint(view.id, stranger.id),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(t.rig.restic.repo?.snapshots.some((s) => s.id === stranger.id)).toBe(
			true,
		);
		await t.items.deletePoint(view.id, pointId);
		expect(await t.items.points(view.id)).toEqual([]);
	});
});

describe("a backup of your own and the schedule", () => {
	test("a manual backup at 18:00 does not remove the scheduled one of 02:00", async () => {
		const dir = t.folder("docs", { "a.txt": "x" });
		const view = await make([dir]);
		const run = async (at: number, trigger: "scheduled" | "manual") => {
			t.rig.h.now.value = at;
			const driver = t.items.registry.require("host-folders");
			const { jobId } = (await driver.start(view.id, trigger)) as {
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
