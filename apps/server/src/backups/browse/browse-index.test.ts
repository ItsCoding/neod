import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { type BrowseRig, browseRig } from "./test-support.js";

let rig: BrowseRig;
afterEach(async () => {
	await rig.close();
});

/** The `ls` calls of restic that list a whole snapshot (the index), and those that list one folder. */
const wholeLs = (r: BrowseRig) =>
	r.rig.restic.calledWith("ls").filter((c) => c.args.includes("--recursive"));
const lsCount = (r: BrowseRig) => r.rig.restic.calledWith("ls").length;
const folderLs = (r: BrowseRig) =>
	r.rig.restic.calledWith("ls").filter((c) => !c.args.includes("--recursive"));

const FILES = {
	"/data/app_data/zeta.txt": "z",
	"/data/app_data/alpha/inner.txt": "inner",
	"/data/app_data/alpha/deep/x.txt": "x",
	"/data/app_data/beta.txt": "bb",
};

describe("browsing with an index of the snapshot", () => {
	test("the first folder is listed on its own while the index is made; every folder after it comes from the index", async () => {
		rig = await browseRig({ index: {} });
		const { item, pointId, snapshotId } = await rig.stackBackup(FILES);
		const first = await rig.browse.browse({
			id: item.id,
			pointId,
			path: "/data/app_data",
		});
		// the old way: one restic for this folder, and one for the whole snapshot in the background
		expect(folderLs(rig)).toHaveLength(1);
		await rig.browse.idle();
		expect(wholeLs(rig)).toHaveLength(1);
		expect(wholeLs(rig)[0]?.args.slice(-4)).toEqual([
			"ls",
			"--json",
			snapshotId,
			"--recursive",
		]);
		expect(existsSync(join(rig.indexDir))).toBe(true);

		const before = lsCount(rig);
		const again = await rig.browse.browse({
			id: item.id,
			pointId,
			path: "/data/app_data",
		});
		const alpha = await rig.browse.browse({
			id: item.id,
			pointId,
			path: "/data/app_data/alpha",
		});
		const top = await rig.browse.browse({ id: item.id, pointId, path: "/" });
		const deep = await rig.browse.browse({
			id: item.id,
			pointId,
			path: "/data/app_data/alpha/deep",
		});
		// no listing by restic for those
		expect(lsCount(rig)).toBe(before);
		expect(again).toEqual(first);
		expect(alpha.entries.map((e) => [e.name, e.type, e.size])).toEqual([
			["deep", "dir", 0],
			["inner.txt", "file", 5],
		]);
		expect(top.entries.map((e) => e.path)).toEqual(["/data"]);
		expect(deep.entries.map((e) => e.name)).toEqual(["x.txt"]);
		// and the same rules as before
		await expect(
			rig.browse.browse({ id: item.id, pointId, path: "/data/nothing" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			rig.browse.browse({
				id: item.id,
				pointId,
				path: "/data/app_data/beta.txt",
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(rig.indexErrors).toEqual([]);
	});

	test("while the index is being made, folders are listed on their own, so the first clicks are not slower", async () => {
		rig = await browseRig({ index: {} });
		const { item, pointId } = await rig.stackBackup(FILES);
		let release: () => void = () => {};
		rig.rig.restic.holdLs = new Promise<void>((resolve) => {
			release = resolve;
		});
		for (const path of ["/data/app_data", "/data/app_data/alpha"])
			await rig.browse.browse({ id: item.id, pointId, path });
		expect(folderLs(rig)).toHaveLength(2);
		// one index is being made, not one per click
		expect(wholeLs(rig)).toHaveLength(1);
		release();
		await rig.browse.idle();
		const before = lsCount(rig);
		await rig.browse.browse({
			id: item.id,
			pointId,
			path: "/data/app_data/alpha/deep",
		});
		expect(lsCount(rig)).toBe(before);
	});

	test("a snapshot with more entries than the cap keeps being listed folder by folder, and is not tried again", async () => {
		rig = await browseRig({ index: { maxEntries: 3 } });
		const { item, pointId } = await rig.stackBackup(FILES);
		const input = { id: item.id, pointId, path: "/data/app_data/alpha" };
		const first = await rig.browse.browse(input);
		await rig.browse.idle();
		rig.rig.h.now.value += 11 * 60_000;
		const second = await rig.browse.browse(input);
		await rig.browse.idle();
		expect(second).toEqual(first);
		expect(first.entries.map((e) => e.name)).toEqual(["deep", "inner.txt"]);
		expect(wholeLs(rig)).toHaveLength(1);
		expect(folderLs(rig)).toHaveLength(2);
		expect(readdirSync(join(rig.indexDir)).length).toBe(1);
	});

	test("a failed listing of the snapshot is reported, leaves no index and is tried again only after a while", async () => {
		rig = await browseRig({ index: {} });
		const { item, pointId } = await rig.stackBackup(FILES);
		rig.rig.restic.holdLs = Promise.reject(new Error("restic died"));
		rig.rig.restic.holdLs.catch(() => {});
		const input = { id: item.id, pointId, path: "/data/app_data" };
		const out = await rig.browse.browse(input);
		await rig.browse.idle();
		expect(out.entries.length).toBeGreaterThan(0);
		expect(rig.indexErrors).toHaveLength(1);
		expect(rig.indexErrors[0]?.[0]).toMatch(/index/);
		// not again at once
		rig.rig.h.now.value += 11 * 60_000;
		rig.rig.restic.holdLs = null;
		await rig.browse.browse({ ...input, path: "/data" });
		await rig.browse.idle();
		expect(wholeLs(rig)).toHaveLength(2);
		const before = lsCount(rig);
		await rig.browse.browse(input);
		expect(lsCount(rig)).toBe(before);
	});

	test("a folder item of this host: the same listing as without an index", async () => {
		rig = await browseRig({ index: {} });
		const { item, pointId, dir } = await rig.folderBackup("docs", {
			"a.txt": "A",
			"sub/b.txt": "BB",
		});
		await rig.browse.browse({ id: item.id, pointId, path: "/" });
		await rig.browse.idle();
		const inner = await rig.browse.browse({
			id: item.id,
			pointId,
			path: `/host${dir}`,
		});
		expect(inner.entries.map((e) => [e.name, e.type])).toEqual([
			["sub", "dir"],
			["a.txt", "file"],
		]);
		// a download looks its path up in the index too
		const link = await rig.browse.downloadLink("s", {
			id: item.id,
			pointId,
			paths: [`/host${dir}/a.txt`],
		});
		expect(link.url).toContain("/api/backups/download/");
	});

	test("the index files are private to neod", async () => {
		rig = await browseRig({ index: {} });
		const { item, pointId } = await rig.stackBackup(FILES);
		await rig.browse.browse({ id: item.id, pointId, path: "/" });
		await rig.browse.idle();
		expect(statSync(rig.indexDir).mode & 0o777).toBe(0o700);
		const repos = readdirSync(rig.indexDir);
		expect(repos).toHaveLength(1);
		const folder = join(rig.indexDir, repos[0] ?? "");
		expect(statSync(folder).mode & 0o777).toBe(0o700);
		const files = readdirSync(folder);
		expect(files).toHaveLength(1);
		expect(statSync(join(folder, files[0] ?? "")).mode & 0o777).toBe(0o600);
	});

	test("a backup that succeeded gets its index at once, in the background", async () => {
		rig = await browseRig({ index: {} });
		rig.items.poll();
		const { item, pointId } = await rig.stackBackup(FILES);
		rig.items.poll();
		await vi.waitFor(() => expect(wholeLs(rig)).toHaveLength(1));
		await rig.browse.idle();
		const before = lsCount(rig);
		const out = await rig.browse.browse({
			id: item.id,
			pointId,
			path: "/data/app_data",
		});
		// the first browse is already served from the index
		expect(lsCount(rig)).toBe(before);
		expect(out.entries.map((e) => e.name)).toContain("beta.txt");
	});

	test("indexes of snapshots that no longer exist are removed", async () => {
		rig = await browseRig({ index: {} });
		const stack = await rig.stackBackup(FILES);
		await rig.browse.browse({
			id: stack.item.id,
			pointId: stack.pointId,
			path: "/",
		});
		await rig.browse.idle();
		const repo = readdirSync(rig.indexDir)[0] ?? "";
		const gone = join(rig.indexDir, repo, `${stack.snapshotId}.db`);
		expect(existsSync(gone)).toBe(true);
		// the backup is forgotten; a later browse of another one clears what is left
		const snaps = rig.rig.restic.repo?.snapshots ?? [];
		const keep = await rig.folderBackup("docs", { "a.txt": "A" });
		if (rig.rig.restic.repo)
			rig.rig.restic.repo.snapshots = snaps.filter(
				(s) => s.id !== stack.snapshotId,
			);
		rig.rig.h.now.value += 2 * 3_600_000;
		await rig.browse.browse({
			id: keep.item.id,
			pointId: keep.pointId,
			path: "/",
		});
		await rig.browse.idle();
		await vi.waitFor(() => expect(existsSync(gone)).toBe(false));
	});
});
