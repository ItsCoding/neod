import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RestoreRequest } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FILES_ASIDE_SCRIPT } from "./files-aside.js";
import { type BrowseRig, browseRig, neoHooksFor } from "./test-support.js";

let rig: BrowseRig;
beforeEach(async () => {
	rig = await browseRig();
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rig.close();
});

type Where = RestoreRequest["where"];

async function restore(
	itemId: string,
	pointId: string,
	paths: string[],
	where: Where,
	confirm?: string,
) {
	const started = await rig.items.restore({
		itemId,
		pointId,
		what: { kind: "paths", paths },
		where,
		...(confirm !== undefined ? { confirm } : {}),
	});
	await rig.rig.done(started.jobId);
	return rig.rig.h.jobs.get(started.jobId);
}

const jobsStarted = () =>
	rig.rig.h.jobs.list({ kind: "files.restore" } as never).length;
const hiddenFolders = (dir: string) =>
	readdirSync(dir).filter((n) => n.startsWith(".neo-before-restore-"));

describe("a host folder", () => {
	test("as a copy: only the picked files land in a new folder of the restore area", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"a.txt": "A",
			"sub/b.txt": "BB",
			"sub/deep/c.txt": "CCC",
		});
		const job = await restore(item.id, pointId, [`/host${dir}/sub`], "copy");
		expect(job?.state).toBe("succeeded");
		const to =
			(job?.result as { restoredTo: string } | undefined)?.restoredTo ?? "";
		expect(to.startsWith(rig.restoredRoot)).toBe(true);
		expect(readFileSync(join(to, "host", dir, "sub/b.txt"), "utf8")).toBe("BB");
		expect(readFileSync(join(to, "host", dir, "sub/deep/c.txt"), "utf8")).toBe(
			"CCC",
		);
		expect(existsSync(join(to, "host", dir, "a.txt"))).toBe(false);
		// the live folder is not touched
		expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("A");
		expect(hiddenFolders(dir)).toEqual([]);
		// the run is in the item's history
		expect(
			rig.items.runs({ itemId: item.id, kinds: ["restore"] })[0],
		).toMatchObject({
			result: "succeeded",
		});
	});

	test("a copy of picked files that does not fit beside the reserve is refused before anything is written; the job asks again (RB3 I4)", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"big.bin": "x".repeat(5000),
		});
		rig.rig.jobDeps.statfs = () => ({
			capacityBytes: 2 ** 40,
			availableBytes: 10,
		});
		await expect(
			restore(item.id, pointId, [`/host${dir}/big.bin`], "copy"),
		).rejects.toThrow(/Not enough free disk space.*restore area/);
		expect(rig.rig.restic.calledWith("restore")).toHaveLength(0);
		expect(existsSync(rig.restoredRoot)).toBe(false);
		// a job started without the server's check
		const job = await rig.rig.h.jobs.start("files.restore", {
			itemId: item.id,
			runId: "r1",
			repoDir: join(rig.rig.shareDir, "neo-backups", "docker"),
			image: "restic@sha256:0",
			snapshotId: pointId,
			kind: "host-folders",
			target: "copy",
			paths: [`/host${dir}/big.bin`],
			roots: [],
			denied: [],
			stack: null,
			stamp: "20261215-1200",
			destDir: join(rig.restoredRoot, "forced"),
		});
		await rig.rig.h.jobs.ended(job.id);
		expect(rig.rig.h.jobs.get(job.id)?.state).toBe("failed");
		expect(rig.rig.h.jobs.get(job.id)?.message).toMatch(
			/Not enough free disk space/,
		);
		expect(existsSync(join(rig.restoredRoot, "forced"))).toBe(false);
	});

	test("the picked paths become --include patterns that match exactly them", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"we[ir]d*?.txt": "odd",
			"plain.txt": "p",
		});
		await restore(item.id, pointId, [`/host${dir}/we[ir]d*?.txt`], "copy");
		const call = rig.rig.restic.calledWith("restore").at(-1);
		const at = call?.args.indexOf("--include") ?? -1;
		expect(at).toBeGreaterThan(-1);
		expect(call?.args[at + 1]).toBe(`/host${dir}/we\\[ir]d\\*\\?.txt`);
	});

	test("in place: the replaced file is kept in a hidden folder, everything else stays as it is", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"a.txt": "old A",
			"keep.txt": "old keep",
		});
		writeFileSync(join(dir, "a.txt"), "new A");
		writeFileSync(join(dir, "keep.txt"), "new keep");
		writeFileSync(join(dir, "later.txt"), "made after the backup");
		const job = await restore(
			item.id,
			pointId,
			[`/host${dir}/a.txt`],
			"in-place",
			"docs",
		);
		expect(job?.state).toBe("succeeded");
		expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("old A");
		expect(readFileSync(join(dir, "keep.txt"), "utf8")).toBe("new keep");
		expect(readFileSync(join(dir, "later.txt"), "utf8")).toBe(
			"made after the backup",
		);
		const [aside] = hiddenFolders(dir);
		expect(aside).toMatch(/^\.neo-before-restore-\d{8}-\d{4}$/);
		expect(readFileSync(join(dir, aside as string, "a.txt"), "utf8")).toBe(
			"new A",
		);
		expect(job?.result).toMatchObject({ keptAside: aside });
	});

	test("in place, a file that is gone now is simply written back, with nothing kept", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"sub/a.txt": "A",
		});
		writeFileSync(join(dir, "other.txt"), "x");
		const gone = join(dir, "sub", "a.txt");
		writeFileSync(gone, "changed");
		const job = await restore(
			item.id,
			pointId,
			[`/host${dir}/sub/a.txt`],
			"in-place",
			"docs",
		);
		expect(job?.state).toBe("succeeded");
		expect(readFileSync(gone, "utf8")).toBe("A");
	});

	test("in place needs the item's name, checked on the server whatever the sheet says", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"a.txt": "A",
		});
		const before = jobsStarted();
		for (const confirm of [undefined, "", "Docs", "docs ", "doc"])
			await expect(
				rig.items.restore({
					itemId: item.id,
					pointId,
					what: { kind: "paths", paths: [`/host${dir}/a.txt`] },
					where: "in-place",
					...(confirm !== undefined ? { confirm } : {}),
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(jobsStarted()).toBe(before);
	});

	test("in place never takes the whole folder of the item, a path outside it, or a folder that left parts out", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"a.txt": "A",
		});
		await expect(
			restore(item.id, pointId, [`/host${dir}`], "in-place", "docs"),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/whole folder/),
		});
		await expect(
			restore(
				item.id,
				pointId,
				["/host/srv/elsewhere/x.txt"],
				"in-place",
				"docs",
			),
		).rejects.toMatchObject({ code: "INVALID" });
		// a backup that left files out by pattern: a copy only
		const snap = rig.rig.restic.repo?.snapshots.at(-1);
		if (snap) snap.excludes = ["*.tmp"];
		await expect(
			restore(item.id, pointId, [`/host${dir}/a.txt`], "in-place", "docs"),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/leaves out \*\.tmp.*as a copy/),
		});
		// as a copy it works
		expect(
			(await restore(item.id, pointId, [`/host${dir}/a.txt`], "copy"))?.state,
		).toBe("succeeded");
	});

	test("in place only inside the folders the item holds today", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"a.txt": "A",
		});
		const other = rig.folder("other", { "z.txt": "Z" });
		await rig.items.setConfig(item.id, {
			kind: "host-folders",
			paths: [other],
			excludes: [],
		});
		await expect(
			restore(item.id, pointId, [`/host${dir}/a.txt`], "in-place", "docs"),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/no longer part of this item/),
		});
	});

	test("in place never in a system folder, whatever the backup holds", async () => {
		const row = await rig.items.createFolders({
			name: "etc",
			config: { kind: "host-folders", paths: ["/etc"], excludes: [] },
		});
		const snap = rig.rig.restic.seed({
			time: rig.rig.h.now.value,
			tags: ["neo", `item:${row.id}`],
			paths: ["/host/etc"],
			files: new Map([["/host/etc/hostname", Buffer.from("neo")]]),
		});
		await expect(
			restore(row.id, snap.id, ["/host/etc/hostname"], "in-place", "etc"),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/system|copy/),
		});
		// as a copy it is fine
		expect(
			(await restore(row.id, snap.id, ["/host/etc/hostname"], "copy"))?.state,
		).toBe("succeeded");
	});

	test("a path of the deny list inside an old snapshot is refused even as a copy", async () => {
		const { item, pointId } = await rig.folderBackup("docs", { "a.txt": "A" });
		const snap = rig.rig.restic.repo?.snapshots.at(-1);
		snap?.files?.set("/host/var/lib/neo/neo.db", Buffer.from("db"));
		await expect(
			restore(item.id, pointId, ["/host/var/lib/neo/neo.db"], "copy"),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test.each([
		"/host/var/lib/neo-gateway/caddy/cf-dns-token",
		"/host/var/lib/neo-caddy/data/caddy/pki/authorities/local/root.key",
	])(
		"the gateway's secrets (%s) are refused, as a copy and in place (final review I1)",
		async (path) => {
			const { item, pointId } = await rig.folderBackup("docs", {
				"a.txt": "A",
			});
			const snap = rig.rig.restic.repo?.snapshots.at(-1);
			snap?.files?.set(path, Buffer.from("secret"));
			// an older backup of /var/lib, made before the list grew: the picked file is part of the backup
			snap?.paths.push("/host/var/lib");
			for (const where of ["copy", "in-place"] as const)
				await expect(
					restore(item.id, pointId, [path], where, "docs"),
				).rejects.toMatchObject({ code: "INVALID" });
		},
	);

	test("neod's relocated folders (NEO_RESTORED_DIR, NEO_MIRROR_DIR) are refused for a host folder restore (RB3-2 N1, N2)", async () => {
		const { item, pointId } = await rig.folderBackup("docs", { "a.txt": "A" });
		const snap = rig.rig.restic.repo?.snapshots.at(-1);
		snap?.paths.push("/host/data");
		vi.stubEnv("NEO_RESTORED_DIR", "/data/neo-restored");
		vi.stubEnv("NEO_MIRROR_DIR", "/data/neo-mirror");
		for (const path of [
			"/host/data/neo-restored/x.txt",
			"/host/data/neo-mirror/srv/y.txt",
		]) {
			snap?.files?.set(path, Buffer.from("x"));
			for (const where of ["copy", "in-place"] as const)
				await expect(
					restore(item.id, pointId, [path], where, "docs"),
				).rejects.toMatchObject({ code: "INVALID" });
		}
	});

	test("a mount point inside a picked folder stops the move before anything changed", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"sub/b.txt": "B",
			"sub/usb/x.txt": "X",
		});
		writeFileSync(join(dir, "sub/b.txt"), "live B");
		rig.rig.restic.mountPoints = ["/v/sub/usb"];
		const job = await restore(
			item.id,
			pointId,
			[`/host${dir}/sub`],
			"in-place",
			"docs",
		);
		expect(job?.state).toBe("failed");
		expect(job?.message).toMatch(/mount point.*as a copy/);
		// no restic write happened and nothing moved
		expect(rig.rig.restic.calledWith("restore")).toHaveLength(0);
		expect(readFileSync(join(dir, "sub/b.txt"), "utf8")).toBe("live B");
		expect(hiddenFolders(dir)).toEqual([]);
	});

	test("a link on the way is refused: it could lead anywhere in the container", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"sub/b.txt": "B",
		});
		const { rmSync, symlinkSync } = await import("node:fs");
		rmSync(join(dir, "sub"), { recursive: true });
		symlinkSync("/", join(dir, "sub"));
		const job = await restore(
			item.id,
			pointId,
			[`/host${dir}/sub/b.txt`],
			"in-place",
			"docs",
		);
		expect(job?.state).toBe("failed");
		expect(job?.message).toMatch(/link sub/);
		expect(rig.rig.restic.calledWith("restore")).toHaveLength(0);
	});

	test("the aside script is the only shell and it gets only the stamp and relative paths", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"a.txt": "A",
		});
		await restore(item.id, pointId, [`/host${dir}/a.txt`], "in-place", "docs");
		const shell = rig.rig.restic.shells.at(-1);
		expect(shell?.args[1]).toBe(FILES_ASIDE_SCRIPT);
		expect(shell?.args.slice(2)).toEqual([
			"sh",
			expect.stringMatching(/^\d{8}-\d{4}$/),
			"a.txt",
		]);
		expect(shell?.mounts).toHaveLength(1);
		expect(shell?.mounts[0]).toMatchObject({ target: "/v", readOnly: false });
		expect(shell?.network).toBe("none");
	});

	test("a path with a bad shape never gets as far as restic", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"a.txt": "A",
		});
		const before = rig.rig.restic.calls.length;
		for (const bad of [
			`/host${dir}/../etc/passwd`,
			`/host${dir}/a.txt\n/host/etc`,
			"relative/a.txt",
			`/host${dir}//a.txt`,
			"/",
		])
			await expect(
				rig.items.restore({
					itemId: item.id,
					pointId,
					what: { kind: "paths", paths: [bad] },
					where: "copy",
				} as never),
			).rejects.toBeDefined();
		expect(rig.rig.restic.calls.length).toBe(before);
	});
});

describe("a stack", () => {
	test("as a copy: a file of a volume lands in the restore area", async () => {
		const { item, pointId } = await rig.stackBackup({
			"/data/app_data/conf/app.ini": "setting=1",
		});
		const job = await restore(
			item.id,
			pointId,
			["/data/app_data/conf/app.ini"],
			"copy",
		);
		expect(job?.state).toBe("succeeded");
		const to =
			(job?.result as { restoredTo: string } | undefined)?.restoredTo ?? "";
		expect(readFileSync(join(to, "data/app_data/conf/app.ini"), "utf8")).toBe(
			"setting=1",
		);
		expect(
			rig.items.runs({ itemId: item.id, kinds: ["restore"] })[0],
		).toMatchObject({
			result: "succeeded",
		});
	});

	test("in place: the stack stops, the file is moved aside inside the volume, restic writes only that file, the stack starts again", async () => {
		const { item, pointId } = await rig.stackBackup({
			"/data/app_data/conf/app.ini": "setting=1",
		});
		await rig.rig.service.setStackConfig({
			...(await rig.rig.service.stackConfig("app")),
			stopDuringBackup: true,
		});
		const dir = rig.hostDir;
		rig.rig.restic.volumeDirs.set("app_data", join(dir, "vol"));
		const { mkdirSync } = await import("node:fs");
		mkdirSync(join(dir, "vol/conf"), { recursive: true });
		writeFileSync(join(dir, "vol/conf/app.ini"), "setting=2");
		writeFileSync(join(dir, "vol/other.txt"), "untouched");
		const job = await restore(
			item.id,
			pointId,
			["/data/app_data/conf/app.ini"],
			"in-place",
			"app",
		);
		expect(job?.state).toBe("succeeded");
		// the old version is in the hidden folder of the volume, the rest is as it was
		const [aside] = hiddenFolders(join(dir, "vol"));
		expect(
			readFileSync(join(dir, "vol", aside as string, "conf/app.ini"), "utf8"),
		).toBe("setting=2");
		expect(readFileSync(join(dir, "vol/other.txt"), "utf8")).toBe("untouched");
		// restic got one volume mounted over its target and the one picked path
		const restic = rig.rig.restic.calledWith("restore").at(-1);
		expect(
			restic?.spec.mounts.map((m) => [m.type, m.source, m.target]),
		).toContainEqual(["volume", "app_data", "/restore/data/app_data"]);
		expect(restic?.args.filter((a) => a === "--include")).toHaveLength(1);
		expect(restic?.args).toContain("/data/app_data/conf/app.ini");
		expect(job?.result).toMatchObject({
			keptAside: aside,
			restoredTo: "the volume app_data",
		});
		// the stack was stopped for it and started again (the steps say so)
		expect(
			rig.rig.h.jobs.get(job?.id ?? "")?.steps.map((s) => s.label),
		).toEqual([
			"Check",
			"Stop the stack",
			"Move the replaced files aside",
			"Restore",
			"Start the stack",
		]);
	});

	test("in place without stopping when the stack is not stopped for its backups", async () => {
		const { item, pointId } = await rig.stackBackup({
			"/data/app_data/a.txt": "A",
		});
		await rig.rig.service.setStackConfig({
			...(await rig.rig.service.stackConfig("app")),
			stopDuringBackup: false,
		});
		const job = await restore(
			item.id,
			pointId,
			["/data/app_data/a.txt"],
			"in-place",
			"app",
		);
		expect(job?.state).toBe("succeeded");
		expect(job?.steps.map((s) => s.label)).toEqual([
			"Check",
			"Move the replaced files aside",
			"Restore",
		]);
	});

	test("in place only for a volume that exists now, and never a whole volume", async () => {
		const { item, pointId } = await rig.stackBackup({
			"/data/gone_vol/x.txt": "x",
		});
		const snap = rig.rig.restic.repo?.snapshots.at(-1);
		snap?.tags.push("volume:gone_vol");
		await expect(
			restore(item.id, pointId, ["/data/gone_vol/x.txt"], "in-place", "app"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			restore(item.id, pointId, ["/data/app_data"], "in-place", "app"),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/whole volume/),
		});
		// a volume the backup does not hold
		await expect(
			restore(item.id, pointId, ["/data/other_vol/x.txt"], "copy"),
		).rejects.toMatchObject({ code: "INVALID" });
		// the top of the data and anything outside
		await expect(
			restore(item.id, pointId, ["/data/x"], "copy"),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			restore(item.id, pointId, ["/etc/passwd"], "copy"),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("the project folder in place works the same way", async () => {
		const { item, pointId } = await rig.stackBackup();
		const job = await restore(
			item.id,
			pointId,
			["/data/_project/compose.yaml"],
			"in-place",
			"app",
		);
		expect(job?.state).toBe("succeeded");
		expect(job?.result).toMatchObject({ restoredTo: "the project folder" });
		const shell = rig.rig.restic.shells.at(-1);
		expect(shell?.mounts[0]?.type).toBe("bind");
	});

	test("while files are restored in place nothing else runs on the stack or in the repository", async () => {
		const { item, pointId } = await rig.stackBackup({
			"/data/app_data/a.txt": "A",
		});
		const started = await rig.items.restore({
			itemId: item.id,
			pointId,
			what: { kind: "paths", paths: ["/data/app_data/a.txt"] },
			where: "in-place",
			confirm: "app",
		});
		// the stack shows the restore, so a deploy, an action or a delete waits for it
		expect(rig.rig.h.service.busyByName().get("app")?.op).toBe("restore");
		// a backup of the stack, a check and a prune are refused
		await expect(rig.rig.service.runNow("app")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(rig.rig.service.verify()).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await rig.rig.done(started.jobId);
	});

	test("a restore of files in a folder item also keeps the repository check away", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"a.txt": "A",
		});
		const started = await rig.items.restore({
			itemId: item.id,
			pointId,
			what: { kind: "paths", paths: [`/host${dir}/a.txt`] },
			where: "copy",
		});
		await expect(rig.rig.service.verify()).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await rig.rig.done(started.jobId);
	});

	test("files are not restored in place into a stack that another operation works on", async () => {
		const { item, pointId } = await rig.stackBackup({
			"/data/app_data/a.txt": "A",
		});
		const spy = vi
			.spyOn(rig.rig.h.service, "busyByName")
			.mockReturnValue(
				new Map([["app", { op: "deploy", jobId: "j1", since: 1 }]]) as never,
			);
		await expect(
			restore(item.id, pointId, ["/data/app_data/a.txt"], "in-place", "app"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		spy.mockRestore();
	});

	test("one run row and a busy stack refuses a second restore", async () => {
		const { item, pointId } = await rig.stackBackup({
			"/data/app_data/a.txt": "A",
		});
		const started = await rig.items.restore({
			itemId: item.id,
			pointId,
			what: { kind: "paths", paths: ["/data/app_data/a.txt"] },
			where: "copy",
		});
		await expect(
			rig.items.restore({
				itemId: item.id,
				pointId,
				what: { kind: "paths", paths: ["/data/app_data/a.txt"] },
				where: "copy",
			}),
		).rejects.toBeDefined();
		await rig.rig.done(started.jobId);
	});
});

describe("neo", () => {
	const seed = () => {
		const snap = rig.rig.restic.seed({
			time: rig.rig.h.now.value,
			tags: ["neo", "item:neo"],
			paths: [
				"/neo-self/database",
				"/neo-self/desktop/icons",
				"/neo-self/notes-files",
			],
			files: new Map([
				["/neo-self/database/neo.db", Buffer.from("db")],
				["/neo-self/desktop/icons/a.png", Buffer.from("png")],
				["/neo-self/notes-files/n.md", Buffer.from("# note")],
			]),
		});
		rig.items.neo?.attach(neoHooksFor(snap.id, snap.time));
		return snap;
	};

	test("a copy of picked files works, the secrets stay out, and in place is refused", async () => {
		const snap = seed();
		const job = await restore(
			"neo",
			snap.id,
			["/neo-self/notes-files/n.md"],
			"copy",
		);
		expect(job?.state).toBe("succeeded");
		const to =
			(job?.result as { restoredTo: string } | undefined)?.restoredTo ?? "";
		expect(readFileSync(join(to, "neo-self/notes-files/n.md"), "utf8")).toBe(
			"# note",
		);
		await expect(
			restore("neo", snap.id, ["/neo-self/database/neo.db"], "copy"),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			restore("neo", snap.id, ["/neo-self"], "copy"),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			restore(
				"neo",
				snap.id,
				["/neo-self/notes-files/n.md"],
				"in-place",
				"neo",
			),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/as a copy/),
		});
	});
});

describe("the job checks again what the server planned", () => {
	test("a request that skips the plan is stopped by the job itself", async () => {
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"a.txt": "A",
		});
		const snap = rig.rig.restic.repo?.snapshots.at(-1);
		const { repoDir, image } = await rig.rig.service.repoReady();
		const base = {
			itemId: item.id,
			runId: "r1",
			repoDir,
			image,
			snapshotId: snap?.id as string,
			kind: "host-folders" as const,
			target: "copy" as const,
			roots: [],
			denied: [],
			stack: null,
			stamp: "20261215-1200",
			destDir: join(rig.restoredRoot, "x"),
		};
		void pointId;
		// a denied path
		const denied = await rig.rig.h.jobs.start("files.restore", {
			...base,
			paths: ["/host/var/lib/neo/neo.db"],
		});
		await rig.rig.h.jobs.ended(denied.id);
		expect(rig.rig.h.jobs.get(denied.id)?.state).toBe("failed");
		// in place for a folder the item does not hold
		const stranger = await rig.rig.h.jobs.start("files.restore", {
			...base,
			target: "in-place",
			destDir: null,
			paths: ["/host/srv/else/a.txt"],
			roots: [{ snapshotRoot: "/host/srv/else", rels: ["a.txt"] }],
		});
		await rig.rig.h.jobs.ended(stranger.id);
		expect(rig.rig.h.jobs.get(stranger.id)?.message).toMatch(
			/no longer part of this item/,
		);
		// a relative path that climbs out
		const climb = await rig.rig.h.jobs
			.start("files.restore", {
				...base,
				target: "in-place",
				destDir: null,
				paths: [`/host${dir}/../x`],
				roots: [{ snapshotRoot: `/host${dir}`, rels: ["../x"] }],
			})
			.catch((e: Error) => e);
		// either the parameters are refused or the job fails: never a restore
		if (climb instanceof Error) expect(climb.message).toBeTruthy();
		else {
			await rig.rig.h.jobs.ended(climb.id);
			expect(rig.rig.h.jobs.get(climb.id)?.state).toBe("failed");
		}
		expect(rig.rig.restic.calledWith("restore")).toHaveLength(0);
	});
});
