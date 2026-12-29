import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stackDataId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { setting } from "../../db/schema.js";
import { DataDiskStore } from "../../disk/data-disks/store.js";
import { createStackDataDeleteJob } from "../../jobs/kinds/stack-data-delete.js";
import type { JobImpl } from "../../jobs/service.js";
import { opId, waitFor } from "../test-support.js";
import {
	APP,
	APP_COMPOSE,
	type DataRig,
	DOCKER_ROOT,
	dataRig,
	fill,
	startOther,
} from "./rig.js";
import { StackData } from "./service.js";

// The old copies, and what happens to the data of an app that is deleted.

const DATA = stackDataId("volume", "data");
const FILES = stackDataId("folder", "files");
const at = (id: string, n = 1) =>
	`/srv/disks/disk1/neod/apps/${APP}/${id}.${n}`;

let rig: DataRig;
let data: StackData;
afterEach(async () => {
	await rig?.dispose();
});
const folder = () =>
	join(rig.h.service.layoutOf(rig.row()).projectDir, "files");
async function app(opts: Parameters<typeof dataRig>[0] = {}) {
	rig = await dataRig(opts);
	data = new StackData({
		moves: rig.moves,
		sizes: async () => ({ [`${APP}_data`]: 4000 }),
		system: async () => ({ totalBytes: 100, freeBytes: 40 }),
	});
	rig.h.jobs.register(createStackDataDeleteJob(() => data) as JobImpl<unknown>);
	rig.h.service.dataOfDeleted = (row, o) => data.appDeleted(row, o);
	rig.h.service.folderHolds = (row) => data.folderHolds(row);
}
async function moved() {
	await app();
	mkdirSync(folder(), { recursive: true });
	fill(rig, { [`${APP}_data`]: "rows", [folder()]: "pictures" });
	expect((await rig.move())?.state).toBe("succeeded");
}
const drop = async (id: string) => {
	const { jobId } = await data.deleteCopy(id);
	if (jobId === null) return null;
	await rig.h.jobs.ended(jobId);
	return rig.h.jobs.get(jobId);
};
const olds = () => rig.moves.store.olds();
const oldOf = (item: string) => olds().find((o) => o.item === item)?.id ?? "";
const remove = async (removeVolumes: boolean, removeProjectDir = true) => {
	const { jobId } = await rig.h.service.delete({
		name: APP,
		confirm: APP,
		removeVolumes,
		removeProjectDir,
		opId: opId(),
	} as never);
	await rig.h.jobs.ended(jobId);
	await waitFor(() => rig.h.service.store.byName(APP) === null, "deleted");
	await waitFor(
		() => rig.h.jobs.activeParams("stack.data-delete").length === 0,
		"the data is gone",
	);
};

test("the view: where each piece lies, what stays and why, and the old copies", async () => {
	await moved();
	const view = await data.view(APP);
	expect(view).toMatchObject({
		place: "disk1",
		running: true,
		jobId: null,
		blocked: null,
		items: [
			{
				id: DATA,
				name: "data",
				place: "disk1",
				home: false,
				uses: [
					{ service: "db", target: "/var/lib/postgresql/data" },
					{ service: "web", target: "/shared" },
				],
			},
			{ id: FILES, name: "./files", place: "disk1", home: false },
		],
	});
	expect(view.places.map((p) => [p.place, p.name, p.ready])).toEqual([
		["system", "System disk", true],
		["disk1", "Films", true],
		["disk2", "Games", true],
	]);
	expect(view.old.map((o) => [o.name, o.placeName, o.bytes, o.why])).toEqual([
		["data", "System disk", 4000, "moved"],
		["./files", "System disk", 8000, "moved"],
	]);
});

test("a disk has its owner's name also while nobody has looked at the disks", async () => {
	await moved();
	new DataDiskStore(rig.h.db).update("disk1", { name: "Archive" });
	rig.moves.deps.disks = () => undefined;
	const [volume] = rig.moves.store.rows(rig.row().id);
	expect(data.volumeOf(volume?.volume ?? "")?.placeName).toBe("Archive");
});

describe("deleting an old copy", () => {
	test("takes that one alone, and the app goes on", async () => {
		await moved();
		expect((await drop(oldOf(DATA)))?.state).toBe("succeeded");
		expect(rig.docker.dataTrees.get(`${APP}_data`)).toBeNull();
		expect((await rig.docker.volumes()).map((v) => v.name)).not.toContain(
			`${APP}_data`,
		);
		expect(olds().map((o) => o.item)).toEqual([FILES]);
		expect(await rig.contentOf("db", "/var/lib/postgresql/data")).toBe("rows");
		expect((await drop(oldOf(FILES)))?.state).toBe("succeeded");
		expect(rig.docker.dataTrees.get(folder())).toBeNull();
		expect(await rig.contentOf("web", "/srv/files")).toBe("pictures");
		await expect(data.deleteCopy("000000000000")).rejects.toThrow(
			"not there any more",
		);
	});

	test("a copy a container has is not deleted", async () => {
		await moved();
		// the row says old; a container still has it
		const used = rig.moves.store.rows(rig.row().id)[0];
		const { at: when, stackId, ...rest } = used as NonNullable<typeof used>;
		rig.moves.store.putOld({
			...rest,
			id: "aaaaaaaaaaaa",
			stackId: "bbbbbbbbbbbb",
			stackName: "other",
			bytes: null,
			at: when,
			why: "kept",
			ran: null,
			whole: true,
		});
		rig.moves.store.drop(stackId, rest.item);
		const job = await drop("aaaaaaaaaaaa");
		expect(job?.state).toBe("failed");
		expect(job?.message).toContain("is in use");
		expect(rig.docker.dataTrees.get(rest.volume ?? "")).not.toBeNull();
	});

	test("a folder that is not the app's own any more is left alone", async () => {
		await moved();
		const old = olds().find((o) => o.item === FILES);
		rig.moves.store.dropOld(old?.id ?? "");
		rig.moves.store.putOld({
			...(old as NonNullable<typeof old>),
			path: "/srv/other",
		});
		const job = await drop(old?.id ?? "");
		expect(job?.state).toBe("failed");
		expect(job?.message).toContain("is not where it was");
	});

	test("the app's own file may lead to it by another way: then it is in use, also while the app is off", async () => {
		await moved();
		const { frozen } = rig.h.service.layoutOf(rig.row());
		for (const c of await rig.containers())
			await rig.docker.containerAction(c.id, "remove");
		const text = readFileSync(frozen, "utf8");
		const model = JSON.parse(text);
		// the file names the old volume and the old folder still, for the pieces neod has put elsewhere: that is no use of them
		expect(Object.keys(model.volumes)).toContain("data");
		model.services.idle.volumes = [
			{ type: "bind", source: join(folder(), "2024"), target: "/year" },
			{ type: "volume", source: "again", target: "/again" },
		];
		model.volumes.again = { name: `${APP}_data`, external: true };
		writeFileSync(frozen, JSON.stringify(model));
		for (const id of [oldOf(DATA), oldOf(FILES)]) {
			const job = await drop(id);
			expect(job?.state).toBe("failed");
			expect(job?.message).toContain(`is in use by the app ${APP}`);
		}
		expect(rig.docker.dataTrees.get(folder())?.content).toBe("pictures");
		writeFileSync(frozen, text);
		expect((await drop(oldOf(DATA)))?.state).toBe("succeeded");
		expect((await drop(oldOf(FILES)))?.state).toBe("succeeded");
	});

	test("a container with a folder in it or around it has it too, and one that only reads further up does not", async () => {
		await moved();
		const container = async (source: string, rw: boolean) => {
			const real = rig.docker.containers.bind(rig.docker);
			rig.docker.containers = async (o) => [
				...(await real(o)),
				...(o?.project
					? []
					: [
							{
								id: "f".repeat(64),
								name: "viewer",
								project: null,
								service: null,
								state: "exited",
								mounts: [
									{ type: "bind", source, target: "/x", volume: null, rw },
								],
							} as never,
						]),
			];
			const job = await drop(oldOf(FILES));
			rig.docker.containers = real;
			return job;
		};
		for (const [source, rw] of [
			[join(folder(), "2024"), false],
			[dirname(folder()), true],
		] as const) {
			const job = await container(source, rw);
			expect(job?.message).toContain("is in use by the container viewer");
		}
		expect((await container("/", false))?.state).toBe("succeeded");
	});

	test("nothing is removed with something else mounted in it", async () => {
		await moved();
		rig.mounted.push(join(folder(), "nas"));
		const job = await drop(oldOf(FILES));
		expect(job?.state).toBe("failed");
		expect(job?.message).toContain(join(folder(), "nas"));
		rig.mounted.splice(0, 1, `${DOCKER_ROOT}/volumes/${APP}_data/_data/nas`);
		expect((await drop(oldOf(DATA)))?.state).toBe("failed");
		expect(rig.docker.dataTrees.get(`${APP}_data`)?.content).toBe("rows");
		expect(rig.docker.dataTrees.get(folder())?.content).toBe("pictures");
		expect(olds()).toHaveLength(2);
	});

	test("on a disk neod has forgotten: it is only taken off the list, and Docker's name for it goes", async () => {
		await moved();
		await rig.move({ to: "disk2" });
		const old = olds().find((o) => o.place === "disk1" && o.item === DATA);
		rig.forget("disk1");
		const shown = (await data.view(APP)).old.filter((o) => o.gone);
		expect(shown.map((o) => o.name).sort()).toEqual(["./files", "data"]);
		expect(await drop(old?.id ?? "")).toBeNull();
		expect(olds()).not.toContainEqual(old);
		expect((await rig.docker.volumes()).map((v) => v.name)).not.toContain(
			old?.volume,
		);
		// what is on that disk stays on it
		expect(rig.docker.dataTrees.get(at(DATA))?.content).toBe("rows");
		expect(await rig.contentOf("db", "/var/lib/postgresql/data")).toBe("rows");
	});

	test("on a disk that is away it waits, and stays on the list", async () => {
		await moved();
		await rig.move({ to: "disk2" });
		rig.disks.disk1.state = "missing";
		const old = olds().find((o) => o.place === "disk1");
		await expect(data.deleteCopy(old?.id ?? "")).rejects.toThrow(
			"Films is not connected",
		);
		expect(olds()).toContainEqual(old);
	});
});

describe("the app is deleted", () => {
	test("with its data: its folders on the disk go too", async () => {
		await app({ place: "disk1" });
		fill(rig, { [at(DATA)]: "rows", [at(FILES)]: "pictures" });
		await remove(true);
		expect(rig.docker.dataTrees.places()).toEqual([]);
		expect(olds()).toEqual([]);
		expect(rig.moves.store.allRows()).toEqual([]);
	});

	test("without: the data is kept, and listed with the app's name", async () => {
		await app({ place: "disk1" });
		fill(rig, { [at(DATA)]: "rows" });
		await remove(false);
		expect(rig.docker.dataTrees.get(at(DATA))?.content).toBe("rows");
		expect(await data.copies()).toMatchObject([
			{ name: "data", stack: APP, stackThere: false, why: "kept" },
			{ name: "./files", stack: APP, stackThere: false, why: "kept" },
		]);
		expect(rig.moves.store.allRows()).toEqual([]);
		// an app of that name made later gets places of its own, and never the kept data
		expect(data.volumeOf(olds()[0]?.volume ?? "")).toMatchObject({
			state: "kept",
			stack: APP,
			placeName: "Films",
		});
		expect((await drop(oldOf(DATA)))?.state).toBe("succeeded");
		expect(rig.docker.dataTrees.get(at(DATA))).toBeNull();
	});

	test("with its data while the disk is away: it stays on the list to be deleted later", async () => {
		await app({ place: "disk1", running: false });
		fill(rig, { [at(DATA)]: "rows" });
		rig.disks.disk1.state = "missing";
		await remove(true);
		expect((await data.copies()).map((c) => [c.name, c.gone])).toEqual([
			["data", false],
			["./files", false],
		]);
		rig.disks.disk1.state = "ready";
		expect((await drop(oldOf(DATA)))?.state).toBe("succeeded");
	});
});

describe("the app is deleted, with old copies of its data", () => {
	test("with its data: they go too, but one something else uses stays on the list", async () => {
		await moved();
		await startOther(
			rig,
			`services: {x: {image: "busybox:1.36", volumes: ["d:/d"]}}\nvolumes: {d: {name: ${APP}_data}}\n`,
		);
		await remove(true, false);
		expect((await data.copies()).map((c) => [c.name, c.placeName])).toEqual([
			["data", "System disk"],
		]);
		expect(rig.docker.dataTrees.places()).toEqual([`volume:${APP}_data`]);
	});

	test("without its data: an old folder can be deleted later, also when only the app's folder is left", async () => {
		await moved();
		const path = folder();
		await remove(false, false);
		expect(
			olds()
				.map((o) => o.why)
				.sort(),
		).toEqual(["kept", "kept", "moved", "moved"]);
		const id = olds().find((o) => o.path === path)?.id ?? "";
		expect((await drop(id))?.state).toBe("succeeded");
		expect(rig.docker.dataTrees.get(path)).toBeNull();
	});
});

test("data the compose file does not name any more is shown, and moved with the rest", async () => {
	await app({ place: "disk1" });
	fill(rig, { [at(DATA)]: "rows", [at(FILES)]: "pictures" });
	const old = await rig.h.service.composeGet(APP);
	await rig.h.service.composeSave({
		name: APP,
		text: APP_COMPOSE.replace("      - ./files:/srv/files\n", ""),
		baseSha256: old.sha256,
		opId: opId(),
	} as never);
	await rig.deploy();
	const items = async () =>
		(await data.view(APP)).items.map((i) => [i.name, i.place, i.uses.length]);
	expect(await items()).toEqual([
		["data", "disk1", 2],
		["./files", "disk1", 0],
	]);
	expect((await rig.move({ to: "disk2" }))?.state).toBe("succeeded");
	expect(await items()).toEqual([
		["data", "disk2", 2],
		["./files", "disk2", 0],
	]);
	const place = rig.moves.store
		.rows(rig.row().id)
		.find((r) => r.item === FILES);
	expect(rig.docker.dataTrees.get(place?.path ?? "")?.content).toBe("pictures");
	expect(JSON.stringify(rig.override())).not.toContain(place?.volume);
	// the file names it again: the app has its data back
	const now = await rig.h.service.composeGet(APP);
	await rig.h.service.composeSave({
		name: APP,
		text: APP_COMPOSE,
		baseSha256: now.sha256,
		opId: opId(),
	} as never);
	await rig.deploy();
	expect(await rig.contentOf("web", "/srv/files")).toBe("pictures");
});

test("a disk is held by the apps with data there, also those that are off", async () => {
	await app({ place: "disk1", running: false });
	expect(await data.keptOn("disk1")).toEqual([`stack ${APP}`]);
	expect(await data.keptOn("disk2")).toEqual([]);
	expect(data.usedBy("disk1")).toEqual([]);
});

describe("the app is deleted while the disk with its data is away", () => {
	test("its old copies are the last neod can reach: they stay, also with its data", async () => {
		await moved();
		rig.disks.disk1.state = "missing";
		expect((await data.view(APP)).old.map((o) => [o.name, o.last])).toEqual([
			["data", true],
			["./files", true],
		]);
		await remove(true, false);
		expect(rig.docker.dataTrees.get(`${APP}_data`)?.content).toBe("rows");
		expect(rig.docker.dataTrees.places()).toContain(`volume:${APP}_data`);
		expect(
			(await data.copies()).map((c) => [c.name, c.place, c.why]).sort(),
		).toEqual([
			["./files", "disk1", "kept"],
			["./files", "system", "moved"],
			["data", "disk1", "kept"],
			["data", "system", "moved"],
		]);
	});

	test("also when neod has forgotten that disk", async () => {
		await moved();
		rig.forget("disk1");
		await remove(true, false);
		expect(rig.docker.dataTrees.get(`${APP}_data`)?.content).toBe("rows");
	});

	test("the project folder with such an old folder in it is not deleted: that is refused before anything is done", async () => {
		await moved();
		rig.disks.disk1.state = "missing";
		await expect(remove(false, true)).rejects.toThrow(
			/old copy of \.\/files.*without its project folder/,
		);
		expect(rig.h.service.store.byName(APP)).not.toBeNull();
		expect((await rig.containers()).length).toBeGreaterThan(0);
		// with the disk back it goes, as before
		rig.disks.disk1.state = "ready";
		expect((await data.view(APP)).old.map((o) => o.last)).toEqual([
			false,
			false,
		]);
		await remove(true, true);
		expect(rig.docker.dataTrees.get(`${APP}_data`)).toBeNull();
	});
});

describe("the app is deleted through a move that is not over", () => {
	const note = (over: object) => ({
		jobId: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
		stackId: rig.row().id,
		stack: APP,
		to: "disk1",
		toDisk: "1".repeat(32),
		all: true,
		start: false,
		ran: false,
		fresh: [],
		seen: [],
		before: [],
		phase: "copy",
		switched: false,
		items: [DATA, FILES].map((id, i) => ({
			id,
			kind: i === 0 ? "volume" : "folder",
			key: i === 0 ? "data" : "files",
			from: {
				place: "system",
				disk: null,
				volume: i === 0 ? `${APP}_data` : null,
				path: i === 0 ? null : folder(),
			},
			to: {
				place: "disk1",
				disk: "1".repeat(32),
				volume: `neod.${APP}.${id}.disk1.1`,
				path: at(id),
				made: true,
			},
			bytes: 4000,
			there: true,
			whole: i === 0,
			born: null,
			services: ["db"],
		})),
		override: null,
		since: 1,
		...over,
	});

	test("a copy that was not finished is called that, and the owner can delete it; a whole one is an unused copy", async () => {
		await app();
		fill(rig, { [at(DATA)]: "rows", [at(FILES)]: "half" });
		rig.moves.notes.put(note({}) as never);
		await remove(false, false);
		expect((await data.copies()).map((c) => [c.name, c.why]).sort()).toEqual([
			["./files", "unfinished"],
			["data", "unused"],
		]);
		expect(rig.docker.dataTrees.get(at(FILES))?.content).toBe("half");
		expect((await drop(oldOf(FILES)))?.state).toBe("succeeded");
		expect(rig.docker.dataTrees.get(at(FILES))).toBeNull();
	});
});

test("while a move of another version of neod is open, no copy of that app is deleted", async () => {
	await moved();
	rig.h.db
		.insert(setting)
		.values({
			key: "stacks.data_moves",
			value: [
				{ jobId: "x", stackId: rig.row().id, stack: APP, phase: "later" },
			],
			updatedAt: 1,
		})
		.onConflictDoUpdate({
			target: setting.key,
			set: {
				value: [
					{ jobId: "x", stackId: rig.row().id, stack: APP, phase: "later" },
				],
			},
		})
		.run();
	expect(await data.view(APP)).toMatchObject({
		openMove: true,
		blocked: expect.stringContaining("End the open move"),
	});
	await expect(data.deleteCopy(oldOf(DATA))).rejects.toThrow(
		"End the open move",
	);
	expect(await data.endMove(APP)).toMatchObject({ listed: [] });
	expect((await data.view(APP)).openMove).toBe(false);
	expect((await drop(oldOf(DATA)))?.state).toBe("succeeded");
});
