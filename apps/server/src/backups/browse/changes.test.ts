import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChangesView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { placeTag } from "../docker/unnamed.js";
import type { ItemKindDriver } from "../items/kinds.js";
import { type BrowseRig, browseRig, neoHooksFor } from "./test-support.js";

let rig: BrowseRig;
beforeEach(async () => {
	rig = await browseRig();
});
afterEach(async () => {
	await rig.close();
});

async function backUpAgain(id: string) {
	// a day later: the retention keeps the newest backup of each day, so the first one stays
	rig.rig.h.now.value += 86_400_000;
	const { jobId } = await rig.items.runNow(id);
	await rig.rig.done(jobId);
	const points = await rig.items.points(id);
	return points[0]?.pointId as string;
}

describe("what changed", () => {
	test("between a backup and the newest, and since the newest", async () => {
		const first = await rig.folderBackup("docs", {
			"keep.txt": "same",
			"edit.txt": "v1",
			"gone.txt": "bye",
		});
		const { dir, item } = first;
		writeFileSync(join(dir, "edit.txt"), "v2");
		writeFileSync(join(dir, "new1.txt"), "n");
		const { rmSync } = await import("node:fs");
		rmSync(join(dir, "gone.txt"));
		const second = await backUpAgain(item.id);
		// after the second backup: one more edit and one new file in the live folder
		writeFileSync(join(dir, "edit.txt"), "v3 after the backup");
		writeFileSync(join(dir, "late.txt"), "l");

		const old = await rig.browse.changes({
			id: item.id,
			pointId: first.pointId,
		});
		expect(old.isNewest).toBe(false);
		expect(old.newestPointId).toBe(second);
		expect(old.betweenPoints).toMatchObject({
			new: 1,
			modified: 1,
			removed: 1,
		});
		expect(
			old.betweenPoints?.entries.map(
				(e) => `${e.status}:${e.path.split("/").at(-1)}`,
			),
		).toEqual(["modified:edit.txt", "removed:gone.txt", "new:new1.txt"]);
		// the live folder against the newest backup: what a dry run of a backup would save; what is gone is unknown
		expect(old.sinceNewest).toMatchObject({
			new: 1,
			modified: 1,
			removed: null,
		});
		expect(
			old.sinceNewest?.entries.map((e) => e.path.split("/").at(-1)).sort(),
		).toEqual(["edit.txt", "late.txt"]);

		const newest = await rig.browse.changes({ id: item.id, pointId: second });
		expect(newest.isNewest).toBe(true);
		expect(newest.betweenPoints).toEqual({
			new: 0,
			modified: 0,
			removed: 0,
			entries: [],
			truncated: false,
		});
		expect(newest.sinceNewest?.new).toBe(1);
	});

	test("the dry run saves nothing: no snapshot, a read-only mount and the newest as parent", async () => {
		const { item, pointId } = await rig.folderBackup("docs", { "a.txt": "A" });
		const before = rig.rig.restic.repo?.snapshots.length;
		await rig.browse.changes({ id: item.id, pointId });
		expect(rig.rig.restic.repo?.snapshots.length).toBe(before);
		const dry = rig.rig.restic.calledWith("backup").at(-1);
		expect(dry?.args).toContain("--dry-run");
		const parent = dry?.args.indexOf("--parent") ?? -1;
		expect(dry?.args[parent + 1]).toBe(
			rig.rig.restic.repo?.snapshots.at(-1)?.id,
		);
		expect(
			dry?.spec.mounts
				.filter((m) => m.target.startsWith("/host"))
				.every((m) => m.readOnly),
		).toBe(true);
		expect(dry?.spec.mounts.find((m) => m.target === "/repo")?.readOnly).toBe(
			true,
		);
		expect(dry?.args).toContain("--no-lock");
	});

	test("lists are capped at 500, the totals are not", async () => {
		const first = await rig.folderBackup("docs", { "a.txt": "A" });
		const older = rig.rig.restic.repo?.snapshots.at(-1);
		const second = await backUpAgain(first.item.id);
		const newer = rig.rig.restic.repo?.snapshots.at(-1);
		for (let i = 0; i < 620; i++)
			newer?.files?.set(`/host${first.dir}/many/f${i}`, Buffer.from("x"));
		expect(older?.id).not.toBe(newer?.id);
		const out = await rig.browse.changes({
			id: first.item.id,
			pointId: first.pointId,
		});
		expect(out.newestPointId).toBe(second);
		expect(out.betweenPoints?.new).toBe(620);
		expect(out.betweenPoints?.entries).toHaveLength(500);
		expect(out.betweenPoints?.truncated).toBe(true);
	});

	test("limited to the picked paths", async () => {
		const first = await rig.folderBackup("docs", {
			"a/x.txt": "1",
			"b/y.txt": "2",
		});
		const { dir } = first;
		writeFileSync(join(dir, "a/x.txt"), "changed");
		writeFileSync(join(dir, "b/y.txt"), "changed");
		await backUpAgain(first.item.id);
		const all = await rig.browse.changes({
			id: first.item.id,
			pointId: first.pointId,
		});
		expect(all.betweenPoints?.modified).toBe(2);
		const some = await rig.browse.changes({
			id: first.item.id,
			pointId: first.pointId,
			paths: [`/host${dir}/a`],
		});
		expect(some.betweenPoints?.modified).toBe(1);
		expect(some.betweenPoints?.entries[0]?.path).toBe(`/host${dir}/a/x.txt`);
	});

	test("a stack: the live volume and project folder are mounted read-only, a volume that is gone is left out and said so", async () => {
		const { item, pointId } = await rig.stackBackup();
		const snap = rig.rig.restic.repo?.snapshots.at(-1);
		// the backup also held a volume that has been removed since: Docker would make it again if it were mounted
		snap?.paths.push("/data/gone_vol");
		snap?.tags.push("volume:gone_vol");
		const out = await rig.browse.changes({ id: item.id, pointId });
		const dry = rig.rig.restic.calledWith("backup").at(-1);
		const mounts =
			dry?.spec.mounts.filter((m) => m.target.startsWith("/data")) ?? [];
		expect(mounts.map((m) => [m.type, m.target, m.readOnly]).sort()).toEqual([
			["bind", "/data/_project", true],
			["volume", "/data/app_data", true],
		]);
		expect(mounts.some((m) => m.source === "gone_vol")).toBe(false);
		expect(out.notes.join(" ")).toMatch(/gone_vol is not there now/);
		expect(out.isNewest).toBe(true);
	});

	// restic compares by path: after a redeploy every file of an unnamed volume reads as removed and new
	test("a stack: a volume without a name that is a new one since the backup is said to be one", async () => {
		const { item, pointId } = await rig.stackBackup();
		await backUpAgain(item.id);
		const [then, newest] = rig.rig.restic.repo?.snapshots.slice(-2) ?? [];
		const holds = (name: string) => [
			`volume:${name}`,
			placeTag(name, { service: "web", path: "/cache", number: 1 }),
		];
		then?.tags.push(...holds("a".repeat(64)));
		newest?.tags.push(...holds("a".repeat(64)));
		const same = await rig.browse.changes({ id: item.id, pointId });
		expect(same.notes.join(" ")).not.toContain("new volume");
		newest?.tags.splice(-2, 2, ...holds("b".repeat(64)));
		const out = await rig.browse.changes({ id: item.id, pointId });
		// nothing is said about what the list holds: picked paths narrow it, and a long one is cut
		expect(out.notes).toContain(
			"web · /cache has a new volume since then, so its files count as removed and new.",
		);
		// a second container since: the first one's volume is called "(container 1)" then
		newest?.tags.push(
			`volume:${"c".repeat(64)}`,
			placeTag("c".repeat(64), { service: "web", path: "/cache", number: 2 }),
		);
		const two = await rig.browse.changes({ id: item.id, pointId });
		expect(two.notes).toContain(
			"web · /cache has a new volume since then, so its files count as removed and new.",
		);
	});

	// the answer takes five notes of 300 characters: a view over that fails as a whole
	test("a stack: many new volumes, also at very long paths, are said in one note that fits", async () => {
		const { item, pointId } = await rig.stackBackup();
		await backUpAgain(item.id);
		const [then, newest] = rig.rig.restic.repo?.snapshots.slice(-2) ?? [];
		for (let i = 0; i < 8; i++) {
			const at = { service: "web", path: `/${"d".repeat(80)}${i}`, number: 1 };
			for (const [snap, name] of [
				[then, `a${i}`.padEnd(64, "0")],
				[newest, `b${i}`.padEnd(64, "0")],
			] as const)
				snap?.tags.push(`volume:${name}`, placeTag(name, at));
		}
		const out = await rig.browse.changes({ id: item.id, pointId });
		const said = out.notes.filter((n) => n.includes("new volumes"));
		expect(said).toHaveLength(1);
		expect(said[0]).toMatch(
			/have new volumes since then, so their files count as removed and new\.$/,
		);
		expect(ChangesView.shape.notes.safeParse(out.notes).success).toBe(true);
	});

	test("neod has nothing live to compare with", async () => {
		const snap = rig.rig.restic.seed({
			time: rig.rig.h.now.value,
			tags: ["neo", "item:neo"],
			paths: ["/neo-self/notes-files"],
			files: new Map([["/neo-self/notes-files/n.md", Buffer.from("n")]]),
		});
		rig.items.neo?.attach(neoHooksFor(snap.id, snap.time));
		const out = await rig.browse.changes({ id: "neo", pointId: snap.id });
		expect(out.sinceNewest).toBeNull();
		expect(out.notes.join(" ")).toMatch(/only while a backup runs/);
		expect(out.betweenPoints).toMatchObject({ new: 0 });
	});

	test("neod: changes of the secret parts are neither counted nor listed, and cannot be asked for", async () => {
		const old = rig.rig.restic.seed({
			time: rig.rig.h.now.value - 86_400_000,
			tags: ["neo", "item:neo"],
			paths: ["/neo-self/notes-files", "/neo-self/stack-files/generated"],
			files: new Map([
				["/neo-self/notes-files/n.md", Buffer.from("n1")],
				["/neo-self/stack-files/generated/a/secrets.env", Buffer.from("A=1")],
			]),
		});
		const newer = rig.rig.restic.seed({
			time: rig.rig.h.now.value,
			tags: ["neo", "item:neo"],
			paths: ["/neo-self/notes-files", "/neo-self/stack-files/generated"],
			files: new Map([
				["/neo-self/notes-files/n.md", Buffer.from("n2")],
				["/neo-self/stack-files/generated/a/secrets.env", Buffer.from("A=2")],
				["/neo-self/stack-files/generated/b/frozen.json", Buffer.from("{}")],
			]),
		});
		const hooks = neoHooksFor(old.id, old.time);
		hooks.points = async () =>
			[newer, old].map((s) => ({
				pointId: s.id,
				at: s.time,
				bytes: null,
				consistency: null,
				verifiedAt: null,
				snapshotId: s.id,
				folder: null,
			}));
		rig.items.neo?.attach(hooks);
		const out = await rig.browse.changes({ id: "neo", pointId: old.id });
		expect(out.betweenPoints?.entries.map((e) => e.path)).toEqual([
			"/neo-self/notes-files/n.md",
		]);
		expect(out.betweenPoints).toMatchObject({ modified: 1, new: 0 });
		expect(out.notes.join(" ")).toMatch(/hold its secrets are not listed/);
		await expect(
			rig.browse.changes({
				id: "neo",
				pointId: old.id,
				paths: ["/neo-self/stack-files/generated"],
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a comparison of far more than 20,000 lines still counts every change and the summary", async () => {
		const first = await rig.folderBackup("docs", {
			"keep.txt": "same",
			"edit.txt": "v1",
		});
		const { dir, item } = first;
		await backUpAgain(item.id);
		writeFileSync(join(dir, "edit.txt"), "v2 after the backup");
		writeFileSync(join(dir, "late.txt"), "l");
		// restic prints a line for every unchanged file; the changes come after 25,000 of them
		rig.rig.restic.noiseLines = 25_000;
		const out = await rig.browse.changes({
			id: item.id,
			pointId: first.pointId,
		});
		expect(out.sinceNewest).toMatchObject({ new: 1, modified: 1 });
		expect(
			out.sinceNewest?.entries.map((e) => e.path.split("/").at(-1)),
		).toEqual(["edit.txt", "late.txt"]);
		expect(out.notes.join(" ")).not.toMatch(/did not finish/);
	});

	test("a dry run that ends without its summary is shown as 'at least'", async () => {
		const first = await rig.folderBackup("docs", { "a.txt": "A" });
		await backUpAgain(first.item.id);
		writeFileSync(join(first.dir, "b.txt"), "B");
		rig.rig.restic.noSummary = true;
		const out = await rig.browse.changes({
			id: first.item.id,
			pointId: first.pointId,
		});
		expect(out.sinceNewest?.new).toBe(1);
		expect(out.sinceNewest?.truncated).toBe(true);
		expect(out.notes.join(" ")).toMatch(/at least/);
	});

	test("a comparison that fails is a note, the rest is still there", async () => {
		const first = await rig.folderBackup("docs", { "a.txt": "A" });
		await backUpAgain(first.item.id);
		rig.rig.restic.fail.diff = "repository is damaged";
		const out = await rig.browse.changes({
			id: first.item.id,
			pointId: first.pointId,
		});
		expect(out.betweenPoints).toBeNull();
		expect(out.notes[0]).toMatch(/could not be compared.*damaged/);
		expect(out.sinceNewest).not.toBeNull();
	});

	test("a point of another item is refused", async () => {
		const a = await rig.folderBackup("docs", { "a.txt": "A" });
		const b = await rig.folderBackup("pics", { "p.txt": "P" });
		await expect(
			rig.browse.changes({ id: a.item.id, pointId: b.pointId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("a machine shows its disks", () => {
	test("sizes in this backup and in the newest, no file lists", async () => {
		const sizes: Record<
			string,
			{ name: string; bytes: number; virtualSize: number }[]
		> = {
			old: [{ name: "vda", bytes: 100, virtualSize: 1000 }],
			new: [
				{ name: "vda", bytes: 150, virtualSize: 1000 },
				{ name: "vdb", bytes: 5, virtualSize: 50 },
			],
		};
		const fake: ItemKindDriver = {
			kind: "machine",
			config: undefined as never,
			list: () => [
				{
					id: "vm-1",
					name: "haos",
					group: "machines",
					enabled: true,
					own: null,
					savedAt: null,
				},
			],
			runs: () => [],
			points: async () => [
				{
					pointId: "new",
					at: 2,
					bytes: 155,
					consistency: null,
					verifiedAt: null,
					snapshotId: null,
					folder: "x/y",
				},
				{
					pointId: "old",
					at: 1,
					bytes: 100,
					consistency: null,
					verifiedAt: null,
					snapshotId: null,
					folder: "x/z",
				},
			],
			start: async () => ({ jobId: "j" }),
			restore: async () => ({ jobId: "j" }),
			deletePoint: async () => {},
			verify: async () => ({ jobId: "j" }),
			getConfig: async () => ({
				kind: "machine",
				encryptFirmware: false,
				excludeDisks: [],
			}),
			setConfig: async () => {},
			diskSizes: async (_id, pointId) => sizes[pointId] ?? [],
		};
		rig.items.registerKind(fake);
		const out = await rig.browse.changes({ id: "vm-1", pointId: "old" });
		expect(out.sinceNewest).toBeNull();
		expect(out.betweenPoints).toBeNull();
		expect(out.isNewest).toBe(false);
		expect(out.disks).toEqual([
			{ name: "vda", bytes: 100, newestBytes: 150, virtualSize: 1000 },
		]);
		await expect(
			rig.browse.browse({ id: "vm-1", pointId: "old", path: "/" }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			rig.items.restore({
				itemId: "vm-1",
				pointId: "old",
				what: { kind: "paths", paths: ["/x/y"] },
				where: "copy",
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});
