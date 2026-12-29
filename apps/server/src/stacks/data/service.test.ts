import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { stackDataId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { DataDiskStore } from "../../disk/data-disks/store.js";
import { createStackDataDeleteJob } from "../../jobs/kinds/stack-data-delete.js";
import type { JobImpl } from "../../jobs/service.js";
import { opId, waitFor } from "../test-support.js";
import { APP, type DataRig, dataRig, fill } from "./rig.js";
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
}
async function moved() {
	await app();
	mkdirSync(folder(), { recursive: true });
	fill(rig, { [`${APP}_data`]: "rows", [folder()]: "pictures" });
	expect((await rig.move())?.state).toBe("succeeded");
}
const drop = async (id: string) => {
	const { jobId } = await data.deleteCopy(id);
	await rig.h.jobs.ended(jobId);
	return rig.h.jobs.get(jobId);
};
const olds = () => rig.moves.store.olds();
const oldOf = (item: string) => olds().find((o) => o.item === item)?.id ?? "";
const remove = async (removeVolumes: boolean) => {
	const { jobId } = await rig.h.service.delete({
		name: APP,
		confirm: APP,
		removeVolumes,
		removeProjectDir: true,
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
	new DataDiskStore(rig.h.db).add({
		slot: "disk1",
		name: "Archive",
		diskId: "a".repeat(32),
		fsType: "ext4",
		fsUuid: "0f0f0f0f-0000-4000-8000-000000000001",
		driveId: "ata-SPARE",
		removable: false,
		origin: "kept",
		finished: true,
		createdAt: 1,
	});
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
		expect(data.copies()).toMatchObject([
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
		expect(data.copies().map((c) => c.name)).toEqual(["data", "./files"]);
		rig.disks.disk1.state = "ready";
		expect((await drop(oldOf(DATA)))?.state).toBe("succeeded");
	});
});

test("a disk is held by the apps with data there, also those that are off", async () => {
	await app({ place: "disk1", running: false });
	expect(await data.keptOn("disk1")).toEqual([`stack ${APP}`]);
	expect(await data.keptOn("disk2")).toEqual([]);
	expect(data.usedBy("disk1")).toEqual([]);
});
