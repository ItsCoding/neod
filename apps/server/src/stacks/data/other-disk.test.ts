import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { stackDataId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { DataDiskStore } from "../../disk/data-disks/store.js";
import { createStackDataDeleteJob } from "../../jobs/kinds/stack-data-delete.js";
import type { JobImpl } from "../../jobs/service.js";
import { inlineInput, opId, waitFor } from "../test-support.js";
import { APP, APP_COMPOSE, type DataRig, dataRig, fill } from "./rig.js";
import { StackData } from "./service.js";

// A disk breaks, the owner makes neod forget it, and a new disk gets its place. Docker's volumes and containers still name the same
// folders there; only the id of the disk tells that the data of the apps is not on it.

const DATA = stackDataId("volume", "data");
const FILES = stackDataId("folder", "files");
const DB = "/var/lib/postgresql/data";
const VOLUME = `${APP}_data`;
const at = (id: string, n = 1) =>
	`/srv/disks/disk1/neod/apps/${APP}/${id}.${n}`;
const ANOTHER = "Another disk is at the place disk1 now";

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
		sizes: async () => ({}),
		system: async () => null,
	});
	rig.h.jobs.register(createStackDataDeleteJob(() => data) as JobImpl<unknown>);
	rig.h.service.dataOfDeleted = (row, o) => data.appDeleted(row, o);
	rig.h.service.folderHolds = (row) => data.folderHolds(row);
}
/** The app is on disk1 and its old copies on the system disk; then the disk is another one. */
async function replaced() {
	await app();
	mkdirSync(folder(), { recursive: true });
	fill(rig, { [VOLUME]: "rows", [folder()]: "pictures" });
	expect((await rig.move())?.state).toBe("succeeded");
	rig.replace("disk1");
}
const oldOf = (item: string) =>
	rig.moves.store.olds().find((o) => o.item === item);
const act = async (action: string) => {
	const { jobId } = await rig.h.service.action({
		name: APP,
		action,
		opId: opId(),
	} as never);
	await rig.h.jobs.ended(jobId);
	return rig.h.jobs.get(jobId);
};
const remove = async (removeVolumes: boolean) => {
	const { jobId } = await rig.h.service.delete({
		name: APP,
		confirm: APP,
		removeVolumes,
		removeProjectDir: false,
		opId: opId(),
	} as never);
	await rig.h.jobs.ended(jobId);
	await waitFor(() => rig.h.service.store.byName(APP) === null, "deleted");
	await waitFor(
		() => rig.h.jobs.activeParams("stack.data-delete").length === 0,
		"the data is gone",
	);
};

describe("the last whole copy, on the system disk", () => {
	test("is still called the last one, and is not deleted", async () => {
		await replaced();
		const { old, items } = await data.view(APP);
		for (const copy of old) {
			expect(copy.last).toBe(true);
			expect(copy.held).toContain("another disk is at the place of its disk");
		}
		expect(items.every((i) => i.gone)).toBe(true);
		await expect(data.deleteCopy(oldOf(DATA)?.id ?? "")).rejects.toThrow(
			"another disk is at the place of its disk",
		);
		// a job that was asked for before the disk was another one
		await expect(
			data.removeCopy(oldOf(DATA)?.id ?? "", {
				jobId: "x",
				signal: new AbortController().signal,
			}),
		).rejects.toThrow("another disk is at the place of its disk");
		expect(rig.docker.dataTrees.get(VOLUME)?.content).toBe("rows");
	});

	test("stays when the app is deleted with its volumes", async () => {
		await replaced();
		await remove(true);
		expect(rig.docker.dataTrees.get(VOLUME)?.content).toBe("rows");
		expect((await rig.docker.volumes()).some((v) => v.name === VOLUME)).toBe(
			true,
		);
		expect(oldOf(DATA)).toBeDefined();
		// what was on the broken disk is only taken off the list
		const kept = (await data.copies()).filter((c) => c.why === "kept");
		expect(kept).toHaveLength(2);
		for (const copy of kept) {
			expect(copy.gone).toBe(true);
			expect(copy.placeName).not.toBe("New disk");
			expect((await data.deleteCopy(copy.id)).jobId).toBeNull();
		}
	});

	test("can be deleted when the disk with the data is back", async () => {
		await replaced();
		rig.putBack("disk1");
		const { jobId } = await data.deleteCopy(oldOf(DATA)?.id ?? "");
		await rig.h.jobs.ended(jobId ?? "");
		expect(rig.h.jobs.get(jobId ?? "")?.state).toBe("succeeded");
	});

	test("stays when the disk is the right one and the folder is not on it", async () => {
		await replaced();
		rig.putBack("disk1");
		rig.gone.add(at(DATA));
		await expect(data.deleteCopy(oldOf(DATA)?.id ?? "")).rejects.toThrow(
			`its folder ${at(DATA)} is not on the disk`,
		);
		await remove(true);
		expect(rig.docker.dataTrees.get(VOLUME)?.content).toBe("rows");
	});
});

test("an old copy on the broken disk is only taken off the list: nothing on the new disk is touched", async () => {
	await app({ place: "disk1" });
	fill(rig, { [at(DATA)]: "rows", [at(FILES)]: "pictures" });
	expect((await rig.move({ to: "system" }))?.state).toBe("succeeded");
	rig.replace("disk1");
	const copy = (await data.view(APP)).old.find((o) => o.name === "data");
	expect(copy).toMatchObject({ gone: true, held: null });
	expect(copy?.placeName).not.toBe("New disk");
	expect((await data.deleteCopy(copy?.id ?? "")).jobId).toBeNull();
	expect(rig.docker.dataTrees.get(at(DATA))?.content).toBe("rows");
});

describe("the app", () => {
	test("is not started or deployed, and a volume Docker lost is not made for the new disk", async () => {
		await replaced();
		expect(data.otherDisk(rig.row())).toContain(ANOTHER);
		await act("down");
		const volume = rig.moves.store.rows(rig.row().id)[0]?.volume ?? "";
		await rig.docker.removeVolume(volume);
		for (const run of [
			async () => (await act("up"))?.message,
			() => rig.deploy().catch((e: Error) => e.message),
		])
			expect(await run()).toContain(ANOTHER);
		expect((await rig.docker.volumes()).some((v) => v.name === volume)).toBe(
			false,
		);
		await expect(data.readyFor(rig.row(), volume)).rejects.toThrow(ANOTHER);
		rig.putBack("disk1");
		expect(data.otherDisk(rig.row())).toBeNull();
		expect((await act("up"))?.state).toBe("succeeded");
	});

	test("says what to do when the disk with its data is connected at another place", async () => {
		await replaced();
		const store = new DataDiskStore(rig.h.db);
		store.remove("disk2");
		store.add(
			{
				slot: "disk2",
				diskId: "1".repeat(32),
				name: "Archive",
				fsType: "ext4",
				fsUuid: null,
				driveId: "x",
				removable: false,
				origin: "kept",
				createdAt: 1,
			},
			{ finished: true },
		);
		const says = () => data.otherDisk(rig.row());
		expect(says()).toContain(
			`${ANOTHER}, not the one the data is on. That one is Archive, and it is at disk2 now. To bring it back to disk1, take both off the list (sudo neo disks forget disk2, then sudo neo disks forget disk1; the files stay on them) and set up Archive first, with its files kept`,
		);
		expect((await act("up"))?.message).toContain("To bring it back to disk1");
		store.remove("disk1");
		expect(says()).toContain(
			"neod has no disk at the place disk1 now. The one with the data is Archive, and it is at disk2 now. To bring it back to disk1, take it off the list (sudo neo disks forget disk2; the files stay on it) and set it up again, with its files kept",
		);
	});

	test("says what has to move first when another app has its data on that disk where it is now", async () => {
		await replaced();
		const store = new DataDiskStore(rig.h.db);
		store.remove("disk1");
		store.remove("disk2");
		store.add({
			slot: "disk2",
			diskId: "1".repeat(32),
			name: "Archive",
			fsType: "ext4",
			fsUuid: null,
			driveId: "x",
			removable: false,
			origin: "kept",
			createdAt: 1,
		});
		const says = () => data.otherDisk(rig.row()) ?? "";
		expect(says()).not.toContain("first");
		await rig.h.service.create(
			inlineInput("films", { compose: APP_COMPOSE }) as never,
		);
		rig.moves.store.put({
			stackId: rig.h.service.store.byName("films")?.id ?? "",
			item: DATA,
			kind: "volume",
			key: "data",
			place: "disk2",
			disk: "1".repeat(32),
			volume: "films_data-1",
			path: "/srv/disks/disk2/neod/apps/films/x.1",
			at: 1,
		});
		const said = says();
		expect(said).toContain(
			"To bring it back to disk1, first move the data of films to the system disk (its Storage tab): that lies on the same disk and is looked for at disk2. Then take it off the list (sudo neo disks forget disk2;",
		);
	});

	test("is not moved, not away from there and not onto the new disk", async () => {
		await replaced();
		for (const to of ["system", "disk1", "disk2"] as const)
			await expect(rig.moves.move(rig.request({ to }))).rejects.toThrow(
				ANOTHER,
			);
		expect(rig.moves.store.newData(rig.row().id).disk).toBe("1".repeat(32));
	});

	test("does not hold the new disk", async () => {
		await replaced();
		expect(await data.keptOn("disk1")).toEqual([]);
		expect(rig.moves.store.stacksOn("disk1").size).toBe(0);
		rig.putBack("disk1");
		expect(await data.keptOn("disk1")).toEqual([`stack ${APP}`]);
	});

	test("puts new data on the new disk only after its owner chose it", async () => {
		await app({ place: "disk1", deploy: false });
		rig.replace("disk1");
		const before = rig.made.size;
		await expect(rig.deploy()).rejects.toThrow(ANOTHER);
		expect(rig.made.size).toBe(before);
		expect((await rig.moves.move(rig.request())).jobId).toBeNull();
		await rig.deploy();
		expect(rig.made.size).toBeGreaterThan(before);
		expect(
			rig.moves.store
				.rows(rig.row().id)
				.every((r) => r.disk === "9".repeat(32)),
		).toBe(true);
	});
});

describe("a move that was cut, and then the disk is another one", () => {
	const cutAt = async (nth: number, name: string) => {
		await app();
		mkdirSync(folder(), { recursive: true });
		fill(rig, { [VOLUME]: "rows", [folder()]: "pictures" });
		let n = 0;
		let dead = false;
		let cut: () => void = () => {};
		const isCut = new Promise<void>((r) => {
			cut = r;
		});
		const server = rig.again(async (call, next) => {
			if (dead) return new Promise(() => {});
			const answer = await next();
			if (call !== name || ++n < nth) return answer;
			dead = true;
			cut();
			return new Promise(() => {});
		});
		void rig.move({}, server);
		await isCut;
		rig.replace("disk1");
		const next = rig.again();
		await next.h.jobs.startup();
		await next.moves.recover();
	};

	test("while it copied: the app is back on its old place, and nothing on the new disk is removed", async () => {
		await cutAt(2, "createVolume");
		const trees = rig.docker.dataTrees.places();
		expect(rig.moves.notes.list()).toEqual([]);
		expect(await rig.mountOf("db", DB)).toBe(VOLUME);
		expect(await rig.contentOf("db", DB)).toBe("rows");
		expect(trees).toEqual(expect.arrayContaining([at(DATA)]));
		expect(rig.moves.store.olds().every((o) => o.disk === "1".repeat(32))).toBe(
			true,
		);
	});

	test("after it had run on its new place: no older copy is taken for the newest", async () => {
		await cutAt(2, "compose.up");
		expect(rig.docker.dataTrees.get(VOLUME)?.content).toBe("rows");
		const rows = rig.moves.store.rows(rig.row().id);
		expect(rows.map((r) => r.disk)).toEqual(["1".repeat(32), "1".repeat(32)]);
		for (const old of rig.moves.store.olds())
			await expect(data.deleteCopy(old.id)).rejects.toThrow();
	});
});
