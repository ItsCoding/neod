import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type RestoreRequest, stackDataId } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createStackDataMoveJob } from "../../jobs/kinds/stack-data-move.js";
import { projectPattern } from "../../jobs/kinds/volume-backup.js";
import type { JobImpl } from "../../jobs/service.js";
import type { DataMoves } from "../../stacks/data/move.js";
import { type DataWorld, dataWorld, movesOf } from "../../stacks/data/rig.js";
import { StackData } from "../../stacks/data/service.js";
import { opId, waitFor } from "../../stacks/test-support.js";
import { type BrowseRig, browseRig } from "../browse/test-support.js";

// Backups of an app whose data was moved to a data disk: the volume has another name with each place, and its backups are one line.

const COMPOSE =
	"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - db:/db\n      - ./files:/files\nvolumes:\n  db: {}\n";
const DB = stackDataId("volume", "db");
const FILES = stackDataId("folder", "files");

let t: BrowseRig;
let moves: DataMoves;
let data: StackData;
let world: DataWorld;
let itemId: string;

beforeEach(async () => {
	t = await browseRig();
	const { h, apps, service } = t.rig;
	world = dataWorld();
	world.moved = (id, items) => service.dataMoved(id, items);
	moves = movesOf(h, world);
	h.jobs.register(createStackDataMoveJob(() => moves) as JobImpl<unknown>);
	data = new StackData({
		moves,
		sizes: async () => ({}),
		system: async () => null,
	});
	apps.data = data;
	await t.rig.deploy("app", COMPOSE);
	itemId = `stack-${row().id}`;
	const files = join(h.service.layoutOf(row()).projectDir, "files");
	mkdirSync(files, { recursive: true });
	writeFileSync(join(files, "a.txt"), "a");
});
afterEach(async () => {
	await t.close();
});

const row = () => {
	const found = t.rig.h.service.store.byName("app");
	if (!found) throw new Error("no stack");
	return found;
};
async function move(to: "disk1" | "system") {
	const { jobId } = await moves.move({
		opId: opId(),
		name: "app" as never,
		to,
		stop: true,
	});
	await t.rig.h.jobs.ended(jobId ?? "");
	expect(t.rig.h.jobs.get(jobId ?? "")).toMatchObject({ state: "succeeded" });
}
const volumeOf = (item: string) =>
	moves.store.rows(row().id).find((r) => r.item === item)?.volume ?? "";
async function backup() {
	t.rig.h.now.value += 60_000;
	const { jobId } = await t.rig.service.runNow("app");
	await t.rig.done(jobId);
	expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
	const snap = t.rig.restic.repo?.snapshots.at(-1);
	if (!snap) throw new Error("no snapshot");
	return snap;
}
async function restore(
	pointId: string,
	what: RestoreRequest["what"],
	where: "copy" | "in-place",
) {
	const started = await t.items.restore({
		itemId,
		pointId,
		what,
		where,
		...(where === "in-place" ? { confirm: "app" } : {}),
	});
	if (started.chain)
		await waitFor(
			() => t.items.restoreChain(started.chain as string)?.state !== "running",
			"the chain",
		);
	await t.rig.done(started.jobId);
	return t.rig.h.jobs.get(started.jobId);
}
const intoOf = (held: string) =>
	t.rig.restic
		.calledWith("restore")
		.flatMap((c) => c.spec.mounts)
		.find((m) => m.target === `/restore/data/${held}`)?.source;

describe("what is backed up", () => {
	test("the volumes the app uses now, called as the app calls them; an old copy is not", async () => {
		await move("disk1");
		const { volumes } = await t.rig.service.stackConfig("app");
		expect(volumes.map((v) => [v.name, v.label, v.enabled]).sort()).toEqual(
			[
				[volumeOf(DB), "db", true],
				[volumeOf(FILES), "./files", true],
			].sort(),
		);
		const { tags } = await backup();
		expect(tags.filter((x) => x.startsWith("volume:")).sort()).toEqual(
			[`volume:${volumeOf(DB)}`, `volume:${volumeOf(FILES)}`].sort(),
		);
	});

	test("the project folder comes without a folder that was moved away, whatever is in its name", async () => {
		const excludes = async () =>
			((await backup()) as unknown as { excludes: string[] }).excludes;
		expect((await excludes()).join()).not.toContain("_project");
		await move("disk1");
		expect(await excludes()).toContain("/data/_project/files");
		expect(projectPattern("a[1]*?\\b")).toBe(
			"/data/_project/a\\[1\\]\\*\\?\\\\b",
		);
		// deleted by the owner: nothing to leave out
		for (const old of moves.store.olds()) moves.store.dropOld(old.id);
		expect((await excludes()).join()).not.toContain("_project");
	});

	test("the switches follow the data; a folder has the one of the project folder", async () => {
		const before = await t.items.getConfig(itemId);
		if (before.kind !== "stack") throw new Error("not a stack");
		await t.items.setConfig(itemId, {
			...before,
			projectDir: false,
			volumes: before.volumes.map((v) => ({ ...v, enabled: false })),
		});
		await move("disk1");
		const { volumes } = await t.rig.service.stackConfig("app");
		expect(volumes).toHaveLength(2);
		expect(volumes.every((v) => !v.enabled)).toBe(true);
	});
});

describe("a restore in place", () => {
	test("from a backup made before the move goes to the disk, not into the old copy", async () => {
		const snap = await backup();
		await move("disk1");
		const job = await restore(
			snap.id,
			{ kind: "volume", name: "app_db" },
			"in-place",
		);
		expect(job).toMatchObject({ state: "succeeded" });
		expect(intoOf("app_db")).toBe(volumeOf(DB));
	});

	test("from a backup made on the disk goes home with the data", async () => {
		await move("disk1");
		const held = volumeOf(DB);
		const snap = await backup();
		await move("system");
		const job = await restore(
			snap.id,
			{ kind: "volume", name: held },
			"in-place",
		);
		expect(job).toMatchObject({ state: "succeeded" });
		expect(intoOf(held)).toBe(volumeOf(DB));
		expect(volumeOf(DB)).toContain(".system.");
	});

	test("on a server without the disk goes into the volume of the compose file; a folder only comes as a copy", async () => {
		await move("disk1");
		const [db, files] = [volumeOf(DB), volumeOf(FILES)];
		const snap = await backup();
		// the same app, made anew without a data disk
		moves.store.forget(row().id);
		for (const old of moves.store.olds()) moves.store.dropOld(old.id);
		expect(
			await restore(snap.id, { kind: "volume", name: db }, "in-place"),
		).toMatchObject({ state: "succeeded" });
		expect(intoOf(db)).toBe("app_db");
		await expect(
			restore(snap.id, { kind: "volume", name: files }, "in-place"),
		).rejects.toThrow("Restore it as a copy");
	});

	test("of the project folder from before a folder of it moved is refused: its files would not reach the app", async () => {
		const snap = await backup();
		await move("disk1");
		for (const kind of ["project-dir", "whole"] as const)
			await expect(
				restore(snap.id, { kind } as RestoreRequest["what"], "in-place"),
			).rejects.toThrow("from before the folder ./files was moved");
		// the sheet says so before anybody tries
		const judged = async () =>
			t.rig.service.judgeRestores(
				"app",
				await t.rig.service.snapshotsWithTag("stack:app"),
			);
		expect((await judged()).get(snap.id)?.wholeBlocked).toContain("./files");
		// one made since has the folder by itself
		const later = await backup();
		const after = (await judged()).get(later.id);
		expect(after).toBeDefined();
		expect(after?.wholeBlocked).toBeUndefined();
	});
});

test("a copy is an ordinary volume on the system disk, with a name that fits, and the job says so", async () => {
	await move("disk1");
	const held = volumeOf(DB);
	const snap = await backup();
	const job = await restore(snap.id, { kind: "volume", name: held }, "copy");
	expect(job).toMatchObject({ state: "succeeded" });
	const into = intoOf(held) ?? "";
	expect(into).toMatch(/^app_db-restored-/);
	const made = (await t.rig.h.host.docker.volumes()).find(
		(v) => v.name === into,
	);
	expect(made?.options).toEqual({});
	const log = join(t.rig.h.dirs.jobs, job?.id ?? "", "log");
	expect(readFileSync(log, "utf8")).toContain("on the system disk");
});

for (const to of ["disk1", "system"] as const)
	test(`a restore in place when Docker's volume is gone (data on ${to}): neod makes the right one, never Docker a plain one`, async () => {
		await move("disk1");
		if (to === "system") await move("system");
		const held = volumeOf(DB);
		const snap = await backup();
		const { service, jobs } = t.rig.h;
		const down = await service.action({
			name: "app",
			action: "down",
			opId: opId(),
		} as never);
		await jobs.ended(down.jobId);
		const { docker } = t.rig.h.host;
		await docker.removeVolume(held);
		const job = await restore(
			snap.id,
			{ kind: "volume", name: held },
			"in-place",
		);
		expect(job).toMatchObject({ state: "succeeded" });
		const placed = moves.store.rows(row().id).find((r) => r.item === DB);
		const made = (await docker.volumes()).find((v) => v.name === held);
		expect(made?.options.device ?? null).toBe(placed?.path);
		expect(made?.labels["com.docker.compose.volume"]).toBe("db");
	});

test("a restore in place into another volume of that name is refused, also when it was put there after the restore was asked for", async () => {
	await move("disk1");
	const held = volumeOf(DB);
	const snap = await backup();
	const { service, jobs, host } = t.rig.h;
	let asked: unknown = null;
	const off = jobs.onSettled((view, params) => {
		if (view.kind === "volume.restore") asked = params;
	});
	const what = { kind: "volume", name: held } as const;
	expect(await restore(snap.id, what, "in-place")).toMatchObject({
		state: "succeeded",
	});
	off();
	expect(asked).not.toBeNull();
	const down = await service.action({
		name: "app",
		action: "down",
		opId: opId(),
	} as never);
	await jobs.ended(down.jobId);
	await host.docker.removeVolume(held);
	await host.docker.createVolume({
		name: held,
		driver: "local",
		options: {},
		labels: {},
	});
	const before = t.rig.restic.calledWith("restore").length;
	await expect(restore(snap.id, what, "in-place")).rejects.toThrow(
		"another volume by the name",
	);
	const { id } = await jobs.start("volume.restore", asked as never);
	await jobs.ended(id);
	expect(jobs.get(id)).toMatchObject({
		state: "failed",
		message: expect.stringContaining("another volume by the name"),
	});
	expect(t.rig.restic.calledWith("restore")).toHaveLength(before);
});

test("a disk that is broken for good: the app is stopped, deleted, made again without it, and has its data back from the backup", async () => {
	await move("disk1");
	const held = volumeOf(DB);
	const snap = await backup();
	const { service, jobs } = t.rig.h;
	service.dataOfDeleted = (gone, o) => data.appDeleted(gone, o);
	world.disks.disk1.state = "missing";
	// it dies while the data is on its way off it
	const { jobId: moving } = await moves
		.move({ opId: opId(), name: "app" as never, to: "system", stop: true })
		.catch(() => ({ jobId: null }));
	if (moving) await jobs.ended(moving);
	expect(moves.openFor(row().id)).toBeNull();
	const stop = await service.action({
		name: "app",
		action: "stop",
		opId: opId(),
	} as never);
	await jobs.ended(stop.jobId);
	expect(jobs.get(stop.jobId)?.state).toBe("succeeded");
	const before = row().id;
	const dir = service.layoutOf(row()).projectDir;
	service.folderHolds = (of) => data.folderHolds(of);
	const gone = await service.delete({
		name: "app",
		confirm: "app",
		removeVolumes: false,
		removeProjectDir: false,
		opId: opId(),
	} as never);
	await jobs.ended(gone.jobId);
	await waitFor(() => service.store.byName("app") === null, "deleted");
	expect((await data.copies()).filter((c) => c.why === "kept")).toHaveLength(2);
	// the old copies are what is left to reach: the volume, and the folder in the project folder
	expect((await data.copies()).filter((c) => c.why === "moved")).toHaveLength(
		2,
	);
	expect(readFileSync(join(dir, "files", "a.txt"), "utf8")).toBe("a");
	renameSync(dir, `${dir}-before`);
	await t.rig.deploy("app", COMPOSE);
	expect(row().id).not.toBe(before);
	itemId = `stack-${row().id}`;
	const job = await restore(
		snap.id,
		{ kind: "volume", name: held },
		"in-place",
	);
	expect(job).toMatchObject({ state: "succeeded" });
	expect(intoOf(held)).toBe("app_db");
	// the new volume is this app's: it is in the next backup, and nobody is offered it as one of no app
	const { tags } = await backup();
	expect(tags).toContain("volume:app_db");
	expect(tags).not.toContain(`volume:${held}`);
	expect(
		(await t.rig.volumes.list()).find((v) => v.name === "app_db")?.stack,
	).toBe("app");
});

test("made again on the system disk after its data was kept on the disk: the next backup holds the volume it uses", async () => {
	const { service, jobs, host } = t.rig.h;
	await move("disk1");
	// an app that was on the disk from the start has no volume of its own on the system disk
	const down = await service.action({
		name: "app",
		action: "down",
		opId: opId(),
	} as never);
	await jobs.ended(down.jobId);
	for (const old of moves.store.olds())
		if (old.volume) {
			await host.docker.removeVolume(old.volume);
			moves.store.dropOld(old.id);
		}
	const held = volumeOf(DB);
	service.dataOfDeleted = (gone, o) => data.appDeleted(gone, o);
	const dir = service.layoutOf(row()).projectDir;
	const gone = await service.delete({
		name: "app",
		confirm: "app",
		removeVolumes: false,
		removeProjectDir: false,
		opId: opId(),
	} as never);
	await jobs.ended(gone.jobId);
	await waitFor(() => service.store.byName("app") === null, "deleted");
	renameSync(dir, `${dir}-before`);
	await t.rig.deploy("app", COMPOSE);
	const { tags } = await backup();
	expect(tags.filter((x) => x.startsWith("volume:"))).toEqual([
		"volume:app_db",
	]);
	const stop = await service.action({
		name: "app",
		action: "down",
		opId: opId(),
	} as never);
	await jobs.ended(stop.jobId);
	// `volume_prune` takes what belongs to no app and is no data neod placed
	const listed = await t.rig.volumes.list();
	expect(listed.find((v) => v.name === "app_db")?.stack).toBe("app");
	expect(listed.find((v) => v.name === held)?.data?.state).toBe("kept");
});
