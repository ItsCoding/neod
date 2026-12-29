import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stackDataId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { APP, type DataRig, dataRig, fill } from "../../stacks/data/rig.js";
import { opId } from "../../stacks/test-support.js";

// What a power cut leaves of the containers a move makes. Compose replaces a container in steps: the new one is made as
// `<first 12 of the old one's id>_<name>`, the old one is removed, the new one gets the name. A cut between two of them leaves two
// containers of one service, or one with an odd name. Compose keeps the new one of two, but does not start it in the same `up`; on a real
// Docker the old one may be half removed as well. neod removes none of them by itself: settling ends all the same, with the data whole,
// and Start brings up what is still down.

const DATA = stackDataId("volume", "data");
const FILES = stackDataId("folder", "files");
const DB = "/var/lib/postgresql/data";
const RUNNING = [`${APP}-db-1`, `${APP}-idle-1`, `${APP}-web-1`].map(
	(name) => `${name} running`,
);

let rig: DataRig;
afterEach(async () => {
	await rig?.dispose();
});
const folder = () =>
	join(rig.h.service.layoutOf(rig.row()).projectDir, "files");
async function app() {
	rig = await dataRig();
	mkdirSync(folder(), { recursive: true });
	writeFileSync(join(folder(), "a.txt"), "a");
	fill(rig, { [`${APP}_data`]: "rows", [folder()]: "pictures" });
}
const names = async () =>
	(await rig.containers()).map((c) => `${c.name} ${c.state}`).sort();
const act = async (action: string) => {
	const { jobId } = await rig.h.service.action({
		name: APP,
		action,
		opId: opId(),
	} as never);
	await rig.h.jobs.ended(jobId);
	return rig.h.jobs.get(jobId);
};

/** Cuts the server and Compose after the `n`th step by which a container is replaced. Null when there were fewer. */
async function cutAt(n: number, falls: boolean): Promise<string | null> {
	await app();
	let steps = 0;
	let ups = 0;
	let dead = false;
	let where: string | null = null;
	let over: () => void = () => {};
	const isOver = new Promise<void>((r) => {
		over = r;
	});
	const never = new Promise<never>(() => {});
	const server = rig.again(async (name, next) => {
		if (dead) return never;
		if (name === "compose.up") ups += 1;
		const answer = await next();
		if (dead) return never;
		if (falls && name === "compose.up" && ups === 2) {
			// the app falls over on its new place, so that it goes back
			const db = (await rig.containers()).find((c) => c.service === "db");
			await rig.docker.containerAction(db?.id ?? "", "stop");
		}
		return answer;
	});
	rig.docker.replacing.at = (step, service) => {
		if (++steps !== n) return Promise.resolve();
		where = `${step} ${service}, up ${ups}`;
		dead = true;
		over();
		return never;
	};
	void rig.move({}, server).then(over);
	await isOver;
	rig.docker.replacing.at = null;
	return where;
}
const settle = async () => {
	const next = rig.again();
	await next.h.jobs.startup();
	await next.moves.recover();
	return next;
};

/** The services that run, by name: a container may keep the odd name. */
const running = async () =>
	(await rig.containers())
		.filter((c) => c.state === "running")
		.map((c) => c.service)
		.sort();

describe("a cut while Compose replaces a container", () => {
	for (const falls of [false, true])
		test(`${falls ? "on the way back too" : "on the way there"}: after two looks at most the app runs with all of its containers and data`, async () => {
			const seen: string[] = [];
			for (let n = 1; ; n += 1) {
				const where = await cutAt(n, falls);
				if (where === null) break;
				seen.push(where);
				const next = await settle();
				let looks = 1;
				while (rig.moves.notes.list().length > 0 && looks < 5) {
					rig.h.now.value += 60_000;
					await next.moves.recover();
					looks += 1;
				}
				expect(looks, where).toBeLessThanOrEqual(2);
				expect(rig.h.service.busyByName().has(APP), where).toBe(false);
				expect(await running(), where).toEqual(["db", "idle", "web"]);
				expect(await rig.containers(), where).toHaveLength(3);
				expect(await rig.contentOf("db", DB), where).toBe("rows");
				expect(await rig.contentOf("web", "/srv/files"), where).toBe(
					"pictures",
				);
				expect(rig.both(), where).toBe(false);
				await rig.dispose();
			}
			// each of the three containers, in three steps
			expect(seen.length).toBeGreaterThanOrEqual(falls ? 18 : 9);
		}, 120_000);

	test("one that ran on the new place under the odd name: the rest follows it, and what the app wrote stays", async () => {
		await cutAt(2, false);
		// someone started what was left
		const layout = rig.h.service.layoutOf(rig.row());
		expect(layout.override).toBeTruthy();
		for (const c of await rig.containers())
			if (/^[0-9a-f]{12}_/.test(c.name))
				await rig.docker.containerAction(c.id, "start");
		const place = `/srv/disks/disk1/neod/apps/${APP}/${DATA}.1`;
		rig.docker.dataTrees.set(place, { files: 2, bytes: 9, content: "newer" });
		await settle();
		expect(await names()).toEqual(RUNNING);
		expect(await rig.contentOf("db", DB)).toBe("newer");
		expect(
			rig.moves.store.rows(rig.row().id).find((r) => r.item === FILES)?.place,
		).toBe("disk1");
	});
});

describe("a move that cannot be settled", () => {
	test("when Compose leaves the containers down, it ends after one look on its new place, and Start brings the app up", async () => {
		// all are made for the new place, none has run
		await cutAt(9, false);
		expect(await names()).toEqual(
			RUNNING.map((x) => x.replace("running", "created")),
		);
		const next = rig.again(async (name, go) =>
			name === "compose.up" ? undefined : go(),
		);
		await next.h.jobs.startup();
		await next.moves.recover();
		expect(rig.moves.notes.list()).toEqual([]);
		expect(await running()).toEqual([]);
		expect(rig.said.join()).toContain("did not come up as before");
		expect(rig.h.service.busyByName().has(APP)).toBe(false);
		expect((await act("start"))?.state).toBe("succeeded");
		expect(await names()).toEqual(RUNNING);
		expect(await rig.contentOf("db", DB)).toBe("rows");
		expect(await rig.contentOf("web", "/srv/files")).toBe("pictures");
		expect(rig.docker.dataTrees.get(`${APP}_data`)?.content).toBe("rows");
	});

	test("does not hold the app for ever: it ends, both copies stay on the list or in use, and the app can be used", async () => {
		// the database ran on its new place, so the other containers have to follow, and Compose does not do it
		await cutAt(3, false);
		const db = (await rig.containers()).find((c) => c.service === "db");
		await rig.docker.containerAction(db?.id ?? "", "start");
		await rig.docker.containerAction(db?.id ?? "", "stop");
		const next = rig.again(async (name, go) => {
			if (name === "compose.up") throw new Error("Compose does not do it");
			return go();
		});
		await next.h.jobs.startup();
		let looks = 0;
		while (rig.moves.notes.list().length > 0 && looks < 20) {
			await next.moves.recover();
			rig.h.now.value += 60_000;
			looks += 1;
		}
		// some tries, for what is only slow, and then an end
		expect(looks).toBeGreaterThan(2);
		expect(looks).toBeLessThan(10);
		expect(rig.h.service.busyByName().has(APP)).toBe(false);
		expect(rig.said.join()).toContain("was ended");
		expect(rig.docker.dataTrees.get(`${APP}_data`)?.content).toBe("rows");
		expect(
			rig.docker.dataTrees.get(`/srv/disks/disk1/neod/apps/${APP}/${DATA}.1`)
				?.content,
		).toBe("rows");
		expect(rig.moves.store.olds()).toHaveLength(2);

		for (const action of ["stop", "up"])
			expect((await act(action))?.state, action).toBe("succeeded");
		await rig.deploy();
		expect(await rig.contentOf("db", DB)).toBe("rows");
	});
});
