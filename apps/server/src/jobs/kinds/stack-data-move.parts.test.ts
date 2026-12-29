import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stackDataId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
	APP,
	type DataRig,
	dataRig,
	fill,
	startOther,
} from "../../stacks/data/rig.js";
import { opId } from "../../stacks/test-support.js";

// What a power cut leaves of the containers a move makes. Docker may keep the description of a new one and lose its writable layer: it
// cannot be started then. And Compose replaces a container in steps: the new one is made as `<12 hex>_<name>`, the old one is removed, the new one gets the name. A
// power cut between two of them leaves two containers of one service, or one with an odd name, and Compose itself does not put that right.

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

describe("a cut while Compose replaces a container", () => {
	for (const falls of [false, true])
		test(`${falls ? "on the way back too" : "on the way there"}: after one look the app runs with all of its containers and data`, async () => {
			const seen: string[] = [];
			for (let n = 1; ; n += 1) {
				const where = await cutAt(n, falls);
				if (where === null) break;
				seen.push(where);
				await settle();
				expect(rig.moves.notes.list(), where).toEqual([]);
				expect(await names(), where).toEqual(RUNNING);
				expect(await rig.contentOf("db", DB), where).toBe("rows");
				expect(await rig.contentOf("web", "/srv/files"), where).toBe(
					"pictures",
				);
				expect(rig.h.service.busyByName().has(APP), where).toBe(false);
				expect(rig.both(), where).toBe(false);
				await rig.dispose();
			}
			// each of the three containers, in three steps
			expect(seen.length).toBeGreaterThanOrEqual(falls ? 18 : 9);
		}, 120_000);

	test("one that ran on the new place under the odd name: the rest follows it, and what the app wrote stays", async () => {
		await cutAt(2, false);
		// Compose started what was left, as a neod without this did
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

describe("a new container whose writable layer the cut took", () => {
	const lost = async (...services: string[]) => {
		for (const c of await rig.containers())
			if (services.includes(c.service ?? "") && c.state === "created")
				rig.docker.layerless.add(c.id);
	};
	/** The server is cut as soon as the app is to start on its new place (`back`: on its old one again). */
	const cutBeforeStart = async (back: boolean) => {
		await app();
		let ups = 0;
		let dead = false;
		let over: () => void = () => {};
		const isOver = new Promise<void>((r) => {
			over = r;
		});
		const server = rig.again(async (name, next) => {
			if (dead) return new Promise(() => {});
			if (name === "compose.up" && ++ups === (back ? 4 : 2)) {
				dead = true;
				over();
				return new Promise(() => {});
			}
			const answer = await next();
			if (back && name === "compose.up" && ups === 2) {
				const db = (await rig.containers()).find((c) => c.service === "db");
				await rig.docker.containerAction(db?.id ?? "", "stop");
			}
			return answer;
		});
		void rig.move({}, server);
		await isOver;
		expect(await names()).toEqual(
			RUNNING.map((x) => x.replace("running", "created")),
		);
	};

	for (const back of [false, true])
		for (const which of [["web"], ["db", "web", "idle"]])
			test(`${which.join(", ")} on the ${back ? "old" : "new"} place: made anew, and the app runs`, async () => {
				await cutBeforeStart(back);
				await lost(...which);
				await settle();
				expect(rig.moves.notes.list()).toEqual([]);
				expect(await names()).toEqual(RUNNING);
				expect(await rig.contentOf("db", DB)).toBe("rows");
				expect(await rig.mountOf("db", DB)).toBe(
					back
						? `${APP}_data`
						: rig.moves.store.rows(rig.row().id).find((r) => r.item === DATA)
								?.volume,
				);
			});

	test("one that runs and one that had run stay as they are, and so does one of another project", async () => {
		await startOtherCreated();
		const other = (await rig.docker.containers({ project: "other", all: true }))
			.map((c) => c.id)
			.sort();
		const [db, idle] = await Promise.all(
			["db", "idle"].map(async (service) => {
				const c = (await rig.containers()).find((x) => x.service === service);
				await rig.docker.containerAction(c?.id ?? "", "start");
				return c?.id;
			}),
		);
		await rig.docker.containerAction(idle ?? "", "stop");
		await lost("web");
		await settle();
		const now = await rig.containers();
		expect(now.map((c) => c.id)).toEqual(expect.arrayContaining([db, idle]));
		expect(await names()).toEqual(RUNNING);
		expect(
			(await rig.docker.containers({ project: "other", all: true }))
				.map((c) => `${c.id} ${c.state}`)
				.sort(),
		).toEqual(other.map((id) => `${id} created`));
	});
	const startOtherCreated = async () => {
		await cutBeforeStart(false);
		await startOther(rig, "services:\n  x:\n    image: busybox:1.36\n", true);
	};

	test("one that starts between the look and the removal is not removed, and nothing else is touched", async () => {
		await cutBeforeStart(false);
		const web = (await rig.containers()).find((c) => c.service === "web")?.id;
		const calls: string[] = [];
		const next = rig.again(async (name, go, args) => {
			if (name === "containerAction") {
				calls.push(String(args[1]));
				if (args[0] === web)
					await rig.docker.containerAction(web ?? "", "start");
			}
			return go();
		});
		await next.h.jobs.startup();
		await next.moves.recover();
		// never the removal with force
		expect(new Set(calls)).toEqual(new Set(["discard"]));
		expect((await rig.containers()).some((c) => c.id === web)).toBe(true);
		expect(rig.errors.join()).toContain("was not removed");
		expect(rig.moves.notes.list()).toEqual([]);
		expect(await names()).toEqual(RUNNING);
	});

	test("one that alone has the unnamed volume of the container it replaced is made anew by Compose, which hands it on", async () => {
		await cutBeforeStart(false);
		const web = (await rig.containers()).find((c) => c.service === "web");
		const unnamed = "a".repeat(64);
		const { containers, container } = rig.docker;
		const withIt = <T extends { id: string } | null>(c: T): T =>
			c && c.id === web?.id
				? {
						...c,
						mounts: [
							...(web?.mounts ?? []),
							{
								type: "volume",
								source: "/x",
								target: "/cache",
								rw: true,
								volume: unnamed,
							},
						],
					}
				: c;
		rig.docker.containers = async (o) =>
			(await containers.call(rig.docker, o)).map(withIt);
		rig.docker.container = async (id) =>
			withIt(await container.call(rig.docker, id));
		await lost("web");
		const removed: unknown[] = [];
		const next = rig.again(async (name, go, args) => {
			if (name === "containerAction") removed.push(args[0]);
			return go();
		});
		await next.h.jobs.startup();
		await next.moves.recover();
		expect(removed).not.toContain(web?.id);
		expect(await names()).toEqual(RUNNING);
	});
});

describe("a move that cannot be settled", () => {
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
