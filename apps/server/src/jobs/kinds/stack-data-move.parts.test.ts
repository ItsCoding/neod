import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stackDataId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
	APP,
	APP_COMPOSE,
	type DataRig,
	dataRig,
	fill,
} from "../../stacks/data/rig.js";
import { composeProjectOf } from "../../stacks/layout.js";
import { opId } from "../../stacks/test-support.js";

// What a power cut leaves of the containers a move makes. Compose replaces a container in steps: the new one is made as
// `<first 12 of the old one's id>_<name>`, the old one is removed, the new one gets the name. A cut between two of them leaves two
// containers of one service, the old one half removed perhaps, or one with an odd name. Compose removes the old one of two, but does not
// start the new one in the same `up`: neod has it do what comes before the start first. neod itself removes none of them.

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
async function app(compose = APP_COMPOSE) {
	rig = await dataRig({ compose });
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

/** Cuts the server and Compose after the `n`th step by which a container is replaced, or after that one. Null when there is none. */
async function cutAt(
	n: number | string,
	falls: boolean,
	{ compose, before }: { compose?: string; before?: () => Promise<void> } = {},
): Promise<string | null> {
	await app(compose);
	await before?.();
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
		const now = `${step} ${service}, up ${ups}`;
		if (++steps !== n && now !== n) return Promise.resolve();
		where = now;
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

// What real cuts leave: the last container Compose replaces is there twice, and all others are on their places already. Nothing has to be
// made anew then, and the `up` that removes the old one of the two does not start the new one.
describe("two containers of one service, and every other one in its place", () => {
	const LAST = APP_COMPOSE.replace("  idle:", "  worker:").replace(
		"\nvolumes:",
		"\n    volumes:\n      - /cache\nvolumes:",
	);
	const cut = async (back: boolean, before?: () => Promise<void>) => {
		const at = `create worker, up ${back ? 3 : 1}`;
		expect(await cutAt(at, back, { compose: LAST, before })).toBe(at);
		expect(await services()).toEqual(["db", "web", "worker", "worker"]);
	};
	const services = async () =>
		(await rig.containers()).map((c) => c.service).sort();
	const service = async (name: string) =>
		(await rig.containers()).filter((c) => c.service === name);
	/** One look, and what it asked of Compose and of the containers. */
	const look = async (fails = false) => {
		const asked: string[] = [];
		const next = rig.again(async (name, go, args) => {
			if (name === "containerAction") asked.push(String(args[1]));
			if (name !== "compose.up") return go();
			const o = args[1] as {
				createOnly?: boolean;
				noStart?: boolean;
				noDeps?: boolean;
				pull: string;
				services?: string[];
			};
			const create = o.noDeps ? "create alone" : "create";
			const how = o.createOnly ? create : o.noStart ? "anew" : "up";
			asked.push([how, o.pull, ...(o.services ?? [])].join(" "));
			if (fails && o.createOnly) throw new Error("Docker is busy");
			return go();
		});
		await next.h.jobs.startup();
		await next.moves.recover();
		return asked;
	};

	for (const back of [false, true])
		test(`on the way ${back ? "back" : "there"}: after one look all of them run, and the unnamed volume is the same one`, async () => {
			let cache: string | null = null;
			await cut(back, async () => {
				cache = await rig.mountOf("worker", "/cache");
				rig.docker.dataTrees.set(cache ?? "", {
					files: 1,
					bytes: 3,
					content: "warm",
				});
			});
			const left = (await rig.containers()).map((c) => c.id);
			const asked = await look();
			expect(rig.moves.notes.list()).toEqual([]);
			expect(rig.h.service.busyByName().has(APP)).toBe(false);
			expect(await running()).toEqual(["db", "web", "worker"]);
			// neod itself removes and starts none, and nothing is made anew: only the old one of the two is gone
			expect(asked).toEqual(["create never", "up never"]);
			const now = (await rig.containers()).map((c) => c.id);
			expect(now).toHaveLength(3);
			expect(left).toEqual(expect.arrayContaining(now));
			// the new one was kept, under the name Compose gave it for the time between
			expect((await service("worker")).map((c) => c.name)).toEqual([
				expect.stringMatching(/^[0-9a-f]{12}_shop-worker-1$/),
			]);
			expect(cache).toMatch(/^[0-9a-f]{64}$/);
			expect(await rig.mountOf("worker", "/cache")).toBe(cache);
			expect(await rig.contentOf("worker", "/cache")).toBe("warm");
			expect(await rig.contentOf("db", DB)).toBe("rows");
			expect(await rig.contentOf("web", "/srv/files")).toBe("pictures");
			expect(rig.both()).toBe(false);
		});

	test("a service that was off is neither started nor made again, and only those that ran are asked for", async () => {
		await cut(false, async () => {
			const [web] = await service("web");
			await rig.docker.containerAction(web?.id ?? "", "stop");
		});
		const [web] = await service("web");
		expect(await look()).toEqual([
			"create never",
			"up never db",
			"up never worker",
		]);
		expect(await running()).toEqual(["db", "worker"]);
		expect((await service("web")).map((c) => [c.id, c.startedAt])).toEqual([
			[web?.id, null],
		]);
	});

	test("when the first pass fails for the whole app, it is made for the services that ran", async () => {
		await cut(false, async () => {
			const [web] = await service("web");
			await rig.docker.containerAction(web?.id ?? "", "stop");
		});
		expect(await look(true)).toEqual([
			"create never",
			"create alone never db",
			"create alone never worker",
			"up never db",
			"up never worker",
		]);
		expect(rig.moves.notes.list()).toEqual([]);
	});

	const stop = async (...services: string[]) => {
		for (const c of await rig.containers())
			if (services.includes(c.service ?? ""))
				await rig.docker.containerAction(c.id, "stop");
	};
	const allMade = async () => {
		expect(await services()).toEqual(["db", "web", "worker"]);
		expect(rig.moves.notes.list()).toEqual([]);
		expect(rig.h.service.busyByName().has(APP)).toBe(false);
	};

	for (const others of ["down", "running again"])
		test(`the service that was off is the one there twice, the others are ${others}: the old one goes, and nothing starts it`, async () => {
			await cut(false, () => stop("worker"));
			if (others === "running again")
				for (const c of await rig.containers())
					if (c.service !== "worker")
						await rig.docker.containerAction(c.id, "start");
			expect(await look()).toEqual([
				"create never",
				"up never db",
				"up never web",
			]);
			await allMade();
			expect(await running()).toEqual(["db", "web"]);
			expect((await service("worker"))[0]?.startedAt).toBeNull();
		});

	test("an app that was off, on the way there: only the first pass, nothing starts, and Start brings all of it up", async () => {
		await cut(false, () => stop("db", "web", "worker"));
		expect(await look()).toEqual(["create never"]);
		await allMade();
		expect((await rig.containers()).map((c) => c.startedAt)).toEqual([
			null,
			null,
			null,
		]);
		expect((await act("start"))?.state).toBe("succeeded");
		expect(await running()).toEqual(["db", "web", "worker"]);
		expect(await rig.contentOf("db", DB)).toBe("rows");
	});

	for (const state of ["paused", "dead"] as const)
		test(`a service whose container is ${state} is left out of the first pass, for Compose would start it`, async () => {
			await cut(false, () => stop("db", "web", "worker"));
			const [web] = await service("web");
			await rig.docker.containerAction(web?.id ?? "", "start");
			await rig.docker.compose.action(
				composeProjectOf(APP, rig.h.service.layoutOf(rig.row())),
				"pause",
				{ services: ["web"], onLine: () => {} },
			);
			const list = rig.docker.containers;
			rig.docker.containers = async (o) =>
				(await list.call(rig.docker, o)).map((c) =>
					c.state === "paused" ? { ...c, state } : c,
				);
			expect(await look()).toEqual(["create alone never db worker"]);
			await allMade();
			expect(
				(await rig.containers()).map((c) => [c.service, c.state]).sort(),
			).toEqual([
				["db", "created"],
				["web", state],
				["worker", "created"],
			]);
			expect((await service("web"))[0]?.id).toBe(web?.id);
		});

	test("an app that was off, on the way back: the same", async () => {
		expect(
			await cutAt("rename db, up 1", false, {
				compose: LAST,
				before: () => stop("db", "web", "worker"),
			}),
		).not.toBeNull();
		// neod is cut a second time, while it puts the app back
		await new Promise<void>((cutAgain) => {
			rig.docker.replacing.at = (step, name) => {
				if (`${step} ${name}` !== "create worker") return Promise.resolve();
				cutAgain();
				return new Promise(() => {});
			};
			void settle();
		});
		rig.docker.replacing.at = null;
		expect(await services()).toEqual(["db", "web", "worker", "worker"]);
		expect(await look()).toEqual(["create never"]);
		await allMade();
		expect(await running()).toEqual([]);
		expect(await rig.mountOf("db", DB)).toBe(`${APP}_data`);
	});

	test("when the first pass fails, the second is made all the same, and Start brings up what is still down", async () => {
		await cut(false);
		expect(await look(true)).toEqual(["create never", "up never"]);
		expect(rig.errors.join()).toContain("before the start");
		expect(rig.moves.notes.list()).toEqual([]);
		expect(await running()).toEqual(["db", "web"]);
		expect((await act("start"))?.state).toBe("succeeded");
		expect(await running()).toEqual(["db", "web", "worker"]);
	});

	test("when neod has just had all of them made anew, there is no first pass", async () => {
		await cutAt("rename idle, up 1", false);
		expect(await look()).toEqual(["anew never", "up never"]);
		expect(await names()).toEqual(RUNNING);
	});
});

describe("a move that cannot be settled", () => {
	test("tries do not count while Docker does not answer", async () => {
		await cutAt(3, false);
		const db = (await rig.containers()).find((c) => c.service === "db");
		await rig.docker.containerAction(db?.id ?? "", "start");
		await rig.docker.containerAction(db?.id ?? "", "stop");
		let docker = false;
		const next = rig.again(async (name, go) => {
			if (!docker && !name.startsWith("helper."))
				throw new Error("Docker does not answer");
			if (name === "compose.up") throw new Error("Compose does not do it");
			return go();
		});
		await next.h.jobs.startup();
		const look = async (times: number) => {
			for (let i = 0; i < times; i += 1) {
				await next.moves.recover();
				rig.h.now.value += 60_000;
			}
		};
		await look(8);
		expect(rig.moves.notes.list()).toHaveLength(1);
		docker = true;
		await look(4);
		expect(rig.moves.notes.list()).toHaveLength(1);
		await look(1);
		expect(rig.moves.notes.list()).toEqual([]);
		expect(rig.said.join()).toContain("was ended");
	});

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

	test("ended with its containers on the old place: it stays there, as Start would run it, and the copies say that it ran on them", async () => {
		await cutAt(1, false);
		for (const c of await rig.containers())
			if (/^[0-9a-f]{12}_/.test(c.name))
				await rig.docker.containerAction(c.id, "remove");
		const [note] = rig.moves.notes.list();
		if (!note) throw new Error("no open move");
		rig.moves.notes.put({ ...note, ran: true, fresh: [], unsure: false });
		const next = rig.again();
		await next.h.jobs.startup();
		expect((await next.moves.endOpen(rig.row())).uses).toEqual(["system"]);
		expect(rig.moves.store.olds().map((o) => [o.place, o.ran])).toEqual([
			["disk1", "here"],
			["disk1", "here"],
		]);
		expect((await act("start"))?.state).toBe("succeeded");
		expect(await rig.mountOf("db", DB)).toBe(`${APP}_data`);
	});

	test("does not hold the app for ever: it ends, both copies stay on the list or in use, and the app can be used", async () => {
		// the database ran on its new place, so the other containers have to follow, and Compose does not do it
		await cutAt(3, false);
		// as if neod had still seen that no old container was started meanwhile
		const [note] = rig.moves.notes.list();
		if (note) rig.moves.notes.put({ ...note, unsure: false });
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
		// the database ran on its new place, where the app is now
		expect(rig.moves.store.olds().map((o) => [o.place, o.ran])).toEqual([
			["system", "inUse"],
			["system", "inUse"],
		]);

		for (const action of ["stop", "up"])
			expect((await act(action))?.state, action).toBe("succeeded");
		await rig.deploy();
		expect(await rig.contentOf("db", DB)).toBe("rows");
	});
});
