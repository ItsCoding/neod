import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	APP,
	APP_COMPOSE,
	type DataRig,
	dataRig,
	fill,
} from "../../stacks/data/rig.js";
import { StackData } from "../../stacks/data/service.js";
import { opId } from "../../stacks/test-support.js";

// Docker starts a stopped container with `restart: always` by itself when its daemon starts, one that ran before and no other. So an app
// that was off, or that neod stopped for a move, can run and write on its old place before neod looks at the move, or in the middle of it.

const DB = "/var/lib/postgresql/data";
const FILES = "/srv/files";
const COMPOSE = APP_COMPOSE.replace(
	/( {4}image: [^\n]*\n)/g,
	"$1    restart: always\n",
);

let rig: DataRig;
afterEach(async () => {
	await rig?.dispose();
});

/** What the app has at this place inside its container, by the folder of the data disk when it lies on one. */
const treeOf = async (volume: string | null) => {
	const v = (await rig.docker.volumes()).find((x) => x.name === volume);
	return v?.options.device ?? volume ?? "";
};
const at = async (service: string, target: string) =>
	treeOf(await rig.mountOf(service, target));
const contentOf = async (service: string, target: string) =>
	rig.docker.dataTrees.get(await at(service, target))?.content;

async function app(off: boolean, onDisk: boolean) {
	rig = await dataRig({
		compose: COMPOSE,
		...(onDisk ? { place: "disk1" } : {}),
	});
	if (!onDisk) {
		const folder = join(rig.h.service.layoutOf(rig.row()).projectDir, "files");
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "a.txt"), "a");
	}
	fill(rig, {
		[await at("db", DB)]: "rows",
		[await at("web", FILES)]: "pictures",
	});
	if (off)
		for (const c of await rig.containers())
			await rig.docker.containerAction(c.id, "stop");
}

/** Docker's daemon starts. What it starts of the app writes at once, on the place its container has. */
async function dockerStarts() {
	rig.docker.restartDaemon();
	const on = (await rig.containers())
		.filter((c) => c.state === "running")
		.map((c) => c.service);
	for (const [service, target] of [
		["db", DB],
		["web", FILES],
	] as const)
		if (on.includes(service))
			rig.docker.dataTrees.set(await at(service, target), {
				files: 2,
				bytes: 20,
				content: `newer ${service}`,
			});
	return on;
}

const isRemake = (args: unknown[]) =>
	(args[1] as { noStart?: boolean } | undefined)?.noStart === true;

/** Runs the move until this point, where the server is cut. `at`: a step of a container that is replaced, or a call of the host. */
async function cutAt(point: string, to: "system" | "disk1" | "disk2") {
	let dead = false;
	let over: () => void = () => {};
	const isOver = new Promise<void>((r) => {
		over = r;
	});
	const never = new Promise<never>(() => {});
	const cut = () => {
		dead = true;
		over();
		return never;
	};
	let compares = 0;
	const server = rig.again(async (name, next, args) => {
		if (dead) return never;
		const run = args[0] as { args?: string[] } | undefined;
		if (name === "runOnce" && run?.args?.includes("compare"))
			if (++compares === 3 && point === "third compare") return cut();
		if (point === (isRemake(args) ? "remake" : name)) return cut();
		const answer = await next();
		return dead ? never : answer;
	});
	rig.docker.replacing.at = (step, service) =>
		`${step} ${service}` === point ? cut() : Promise.resolve();
	void rig.move({ to }, server);
	await isOver;
	rig.docker.replacing.at = null;
}
const settle = async () => {
	const next = rig.again();
	await next.h.jobs.startup();
	for (let i = 0; i < 5 && (i === 0 || rig.moves.notes.list()[0]); i += 1)
		await next.moves.recover();
	expect(rig.moves.notes.list()).toEqual([]);
};
const olds = () =>
	rig.moves.store
		.olds()
		.map((o) => `${o.place} ${o.why} ${o.ran}`)
		.sort();

const ways = [
	{ onDisk: false, to: "disk1", from: "system" },
	{ onDisk: true, to: "system", from: "disk1" },
] as const;

for (const off of [true, false])
	for (const { onDisk, to, from } of ways)
		describe(`an app that was ${off ? "off" : "running"}, from ${from} to ${to}`, () => {
			const old = [`${to} unused null`, `${to} unused null`];

			for (const point of ["remake", "create db", "rename db", "create web"])
				test(`cut at "${point}", and Docker starts what is on the old place: it stays there with what it wrote`, async () => {
					await app(off, onDisk);
					await cutAt(point, to);
					expect(await dockerStarts()).toContain("web");
					await settle();
					expect(await contentOf("web", FILES)).toBe("newer web");
					expect(rig.both()).toBe(false);
					expect(olds()).toEqual(old);
				});

			test("cut when all are replaced and nobody has looked yet: both copies are compared again, and are the same", async () => {
				await app(off, onDisk);
				await cutAt("remove web", to);
				await dockerStarts();
				await settle();
				expect(await contentOf("web", FILES)).toBe("pictures");
				expect(olds()).toEqual([`${from} moved null`, `${from} moved null`]);
				expect(rig.said.join()).toContain("compares both copies once more");
				expect((await rig.containers()).map((c) => c.state)).toEqual(
					Array(3).fill(off ? "created" : "running"),
				);
			});

			test("cut when all are replaced, and the old ones had written before: it goes back to what they wrote", async () => {
				await app(off, onDisk);
				const source = await at("db", DB);
				await cutAt("remove web", to);
				rig.docker.dataTrees.set(source, {
					files: 2,
					bytes: 20,
					content: "newer db",
				});
				await settle();
				expect(await at("db", DB)).toBe(source);
				expect(await contentOf("db", DB)).toBe("newer db");
				expect(olds()).toEqual(old);
				expect(rig.said.join()).not.toContain("as it was");
			});

			test("somebody starts the database while Compose replaces it: the move is given up, and nothing is lost", async () => {
				await app(off, onDisk);
				const [db] = (await rig.containers()).filter((c) => c.service === "db");
				rig.docker.replacing.at = async (step, service) => {
					if (`${step} ${service}` !== "create db") return;
					rig.docker.replacing.at = null;
					const place = db?.mounts?.find((m) => m.target === DB)?.volume;
					await rig.docker.containerAction(db?.id ?? "", "start");
					rig.docker.dataTrees.set(await treeOf(place ?? null), {
						files: 2,
						bytes: 20,
						content: "newer db",
					});
				};
				const job = await rig.move({ to });
				expect(job?.state).toBe("failed");
				expect(rig.moves.notes.list()).toEqual([]);
				expect(await contentOf("db", DB)).toBe("newer db");
				expect(olds()).toEqual(old);
			});

			for (const moment of ["the last look", "the first step"])
				test(`Docker starts anew at ${moment} before the containers are replaced: the move is given up, and nothing is lost`, async () => {
					await app(off, onDisk);
					let started: unknown[] = [];
					const server = rig.again(async (name, next, args) => {
						// after the job's own look at the start times
						const now =
							moment === "the last look"
								? name === "volumes" &&
									rig.moves.notes.list()[0]?.phase === "switch"
								: name === "compose.up" && isRemake(args);
						if (now && started.length === 0) started = await dockerStarts();
						return next();
					});
					const job = await rig.move({ to }, server);
					expect(started).toContain("db");
					expect(job?.state).toBe("failed");
					expect(job?.message).toContain("was started while it was switched");
					expect(rig.moves.notes.list()).toEqual([]);
					expect(await contentOf("db", DB)).toBe("newer db");
					expect(await contentOf("web", FILES)).toBe("newer web");
					expect(olds()).toEqual(old);
				});

			/** The database is started by hand and writes, while Compose has made the new one and not yet removed it. */
			const startedByHand = async () => {
				const [db] = (await rig.containers()).filter((c) => c.service === "db");
				const source = await at("db", DB);
				rig.docker.replacing.at = async (step, service) => {
					if (`${step} ${service}` !== "create db") return;
					rig.docker.replacing.at = null;
					await rig.docker.containerAction(db?.id ?? "", "start");
					rig.docker.dataTrees.set(source, {
						files: 2,
						bytes: 20,
						content: "newer db",
					});
				};
			};
			const deaf = () => {
				rig.docker.follow = async () => {
					throw new Error("Docker does not tell");
				};
			};

			test("Docker does not tell what happened meanwhile, and nothing did: both copies are compared again while the app is off", async () => {
				await app(off, onDisk);
				deaf();
				let states: string[] = [];
				let compares = 0;
				const server = rig.again(async (name, next, args) => {
					const run = args[0] as { args?: string[] } | undefined;
					if (name === "runOnce" && run?.args?.includes("compare")) {
						compares += 1;
						states = (await rig.containers()).map((c) => c.state);
					}
					return next();
				});
				const job = await rig.move({ to }, server);
				expect(job?.state).toBe("succeeded");
				expect(job?.message).toContain("The old copy stays");
				expect(compares).toBe(4);
				expect(states).not.toContain("running");
				expect(olds()).toEqual([`${from} moved null`, `${from} moved null`]);
			});

			test("Docker does not tell that the database was started by hand meanwhile: the comparison does, and the move is given up", async () => {
				await app(off, onDisk);
				deaf();
				await startedByHand();
				const job = await rig.move({ to });
				expect(job?.state).toBe("failed");
				expect(job?.message).toContain("wrote to its old place");
				expect(rig.moves.notes.list()).toEqual([]);
				expect(await contentOf("db", DB)).toBe("newer db");
				expect(olds()).toEqual(old);
			});

			test("many other things happen while the database is started by hand: neod heard the start, and compares nothing", async () => {
				await app(off, onDisk);
				await startedByHand();
				const start = rig.docker.replacing.at;
				rig.docker.replacing.at = async (step, service) => {
					await start?.(step, service);
					// more than Docker keeps of its past
					for (let i = 0; i < 300; i += 1)
						await rig.docker.createVolume({
							name: `noise-${i}`,
							driver: "local",
							options: {},
							labels: {},
						});
					rig.docker.replacing.at = null;
				};
				let compares = 0;
				const server = rig.again(async (name, next, args) => {
					const run = args[0] as { args?: string[] } | undefined;
					if (name === "runOnce" && run?.args?.includes("compare")) compares++;
					return next();
				});
				const job = await rig.move({ to }, server);
				expect(job?.state).toBe("failed");
				expect(job?.message).toContain("was started while it was switched");
				expect(compares).toBe(2);
				expect(await contentOf("db", DB)).toBe("newer db");
				expect(olds()).toEqual(old);
			});

			test("Docker stops telling in the middle, and does not remember that the database was started by hand after that: the comparison finds it", async () => {
				await app(off, onDisk);
				await startedByHand();
				const { follow } = rig.docker;
				const start = rig.docker.replacing.at;
				rig.docker.follow = async () => {
					if (!follow) throw new Error("no follow");
					const live = await follow();
					rig.docker.replacing.at = async (step, service) => {
						live.stop();
						await start?.(step, service);
					};
					return live;
				};
				const job = await rig.move({ to });
				rig.docker.replacing.at = null;
				expect(job?.state).toBe("failed");
				expect(job?.message).toContain("wrote to its old place");
				expect(await contentOf("db", DB)).toBe("newer db");
				expect(olds()).toEqual(old);
			});

			test("the copies cannot be compared again: the move is given up", async () => {
				await app(off, onDisk);
				deaf();
				let compares = 0;
				const server = rig.again(async (name, next, args) => {
					const run = args[0] as { args?: string[] } | undefined;
					if (name === "runOnce" && run?.args?.includes("compare"))
						if (++compares > 2) throw new Error("no room for a container");
					return next();
				});
				const job = await rig.move({ to }, server);
				expect(job?.state).toBe("failed");
				expect(job?.message).toContain("could not check the copy once more");
				expect(rig.moves.notes.list()).toEqual([]);
				expect(await contentOf("db", DB)).toBe("rows");
				expect(olds()).toEqual(old);
			});

			test("the server is cut while they are compared again: the next start compares them", async () => {
				await app(off, onDisk);
				deaf();
				const source = await at("db", DB);
				await cutAt("third compare", to);
				// it had been started by hand while it was replaced
				rig.docker.dataTrees.set(source, {
					files: 2,
					bytes: 20,
					content: "newer db",
				});
				await settle();
				expect(await contentOf("db", DB)).toBe("newer db");
				expect(olds()).toEqual(old);
			});

			test("nothing happened meanwhile: the copy that is left is the old one", async () => {
				await app(off, onDisk);
				expect((await rig.move({ to }))?.state).toBe("succeeded");
				expect(olds()).toEqual([`${from} moved null`, `${from} moved null`]);
			});
		});

// what is there at the cut: only old containers, the new database beside the old one, or the old web alone
for (const off of [true, false])
	for (const point of ["remake", "create db"])
		test(`an app that was ${off ? "off" : "running"}, cut at "${point}" on its way from disk1; its database wrote there, and the disk is gone: it waits for the disk`, async () => {
			await app(off, true);
			await cutAt(point, "system");
			expect(await dockerStarts()).toContain("db");
			rig.disks.disk1.state = "missing" as never;
			await settle();
			expect(rig.moves.store.rows(rig.row().id).map((r) => r.place)).toEqual([
				"disk1",
				"disk1",
			]);
			expect(olds()).toEqual(["system unused null", "system unused null"]);
			rig.disks.disk1.state = "ready" as never;
			await rig.deploy();
			expect(await contentOf("db", DB)).toBe("newer db");
		});

test("settling itself replaces old containers, for their disk is away, and one is started then: it goes back to that disk", async () => {
	await app(true, true);
	await cutAt("rename db", "system");
	rig.disks.disk1.state = "missing" as never;
	let started = false;
	const next = rig.again(async (name, go, args) => {
		if (name === "compose.up" && isRemake(args) && !started) {
			started = true;
			await dockerStarts();
		}
		return go();
	});
	await next.h.jobs.startup();
	await next.moves.recover();
	expect(started).toBe(true);
	expect(rig.moves.notes.list()).toEqual([]);
	expect(rig.moves.store.rows(rig.row().id).map((r) => r.place)).toEqual([
		"disk1",
		"disk1",
	]);
	rig.disks.disk1.state = "ready" as never;
	await rig.deploy();
	expect(await contentOf("web", FILES)).toBe("newer web");
});

describe("the old disk goes away before the copies can be compared again", () => {
	const lose = () => {
		rig.disks.disk1.state = "missing" as never;
	};

	test("in the job: it goes on, and its last sentence, neod's log and the list say that the left copy may be the newer one", async () => {
		await app(false, true);
		rig.docker.follow = async () => {
			throw new Error("Docker does not tell");
		};
		rig.docker.replacing.at = async (step, service) => {
			if (`${step} ${service}` === "rename web") lose();
		};
		const job = await rig.move({ to: "system" });
		expect(job?.state).toBe("succeeded");
		expect(job?.message).toContain("may be the newer one");
		expect(job?.message).toContain("no way back");
		expect(rig.said.join()).toContain("may be the newer one");
		expect(olds()).toEqual(["disk1 tried null", "disk1 tried null"]);
	});

	test("after a cut: the same is said", async () => {
		await app(true, true);
		await cutAt("remove web", "system");
		lose();
		await settle();
		expect(rig.said.join()).toContain("may be the newer one");
		expect(rig.said.join()).toContain("no way back");
		expect(rig.said.join()).not.toContain("compares both copies");
		expect(olds()).toEqual(["disk1 tried null", "disk1 tried null"]);
	});
});

test("neod stops while the copies are compared again: it does not wait for that, and the next start does it", async () => {
	await app(false, false);
	rig.docker.follow = async () => {
		throw new Error("Docker does not tell");
	};
	let compares = 0;
	let reached: () => void = () => {};
	const isReached = new Promise<void>((r) => {
		reached = r;
	});
	const server = rig.again(async (name, next, args) => {
		const run = args[0] as
			| { args?: string[]; signal?: AbortSignal }
			| undefined;
		if (name !== "runOnce" || !run?.args?.includes("compare")) return next();
		if (++compares < 3) return next();
		reached();
		return new Promise((_, fail) => {
			const end = () => fail(new Error("aborted"));
			if (run.signal?.aborted) end();
			run.signal?.addEventListener("abort", end);
		});
	});
	void rig.move({ to: "disk1" }, server);
	await isReached;
	await server.h.jobs.stop();
	expect(rig.moves.notes.list()).toHaveLength(1);
	await settle();
	expect(olds()).toEqual(["system moved null", "system moved null"]);
	expect((await rig.containers()).map((c) => c.state)).toEqual(
		Array(3).fill("running"),
	);
});

test("a note of a version that did not write down how the containers were: compared, and not judged by the clock", async () => {
	await app(true, false);
	await cutAt("remove web", "disk1");
	const [note] = rig.moves.notes.list();
	if (!note) throw new Error("no open move");
	const { rest: _, unsure: __, chosen: ___, ...older } = note;
	rig.moves.notes.put(older as never);
	rig.docker.dataTrees.set(`${APP}_data`, {
		files: 2,
		bytes: 20,
		content: "newer db",
	});
	await settle();
	expect(await contentOf("db", DB)).toBe("newer db");
	expect(olds()).toEqual(["disk1 unused null", "disk1 unused null"]);
});

test("such a note, and a container on the old place that was started later than the move: the app wrote there", async () => {
	await app(true, true);
	await cutAt("remake", "system");
	const [note] = rig.moves.notes.list();
	if (!note) throw new Error("no open move");
	const { rest: _, unsure: __, chosen: ___, ...older } = note;
	const starts = (await rig.containers()).map((c) => c.startedAt ?? 0);
	rig.moves.notes.put({ ...older, since: Math.max(...starts) } as never);
	expect(await dockerStarts()).toContain("db");
	for (const c of await rig.containers())
		if (c.state === "running") await rig.docker.containerAction(c.id, "stop");
	rig.disks.disk1.state = "missing" as never;
	await settle();
	expect(rig.moves.store.rows(rig.row().id).map((r) => r.place)).toEqual([
		"disk1",
		"disk1",
	]);
});

const dataService = () =>
	new StackData({
		moves: rig.moves,
		sizes: async () => ({}),
		system: async () => null,
	});

describe("an app went on in doubt, and then the disk it is on dies", () => {
	/** disk1 to the system and back, so that an old copy is on disk1; then the move to disk2 that is cut. */
	const died = async () => {
		await app(true, true);
		for (const to of ["system", "disk1"] as const) {
			rig.h.now.value += 60_000;
			expect((await rig.move({ to }))?.state).toBe("succeeded");
		}
		rig.h.now.value += 60_000;
		const own = await rig.mountOf("db", DB);
		await cutAt("remove web", "disk2");
		rig.disks.disk1.state = "missing" as never;
		await settle();
		expect(olds()).toContain("disk1 tried null");
		rig.disks.disk1.state = "ready" as never;
		rig.disks.disk2.state = "missing" as never;
		return own;
	};

	test("its own data from before is offered, and not the older copy beside it", async () => {
		const own = await died();
		const { other } = await dataService().view(APP);
		expect(other).toMatchObject({ older: false, skipped: null });
		await dataService().useOther(APP);
		expect(await rig.mountOf("db", DB)).toBe(own);
	});

	test("an entry of a version that did not write down whether it is complete is not taken, and named", async () => {
		await died();
		for (const old of rig.moves.store.olds()) {
			if (old.why !== "tried") continue;
			rig.moves.store.dropOld(old.id);
			rig.moves.store.putOld({ ...old, whole: null });
		}
		const { other } = await dataService().view(APP);
		expect(other?.skipped).toMatch(/may be newer.*whether it is complete/);
	});
});

describe("the comparison after a cut", () => {
	/** A server whose comparisons do what `run` does. */
	const comparing = (
		run: (spec: {
			signal?: AbortSignal;
			onLine: (line: string) => void;
		}) => Promise<unknown> | null,
	) =>
		rig.again(async (name, next, args) => {
			const spec = args[0] as { args?: string[] } | undefined;
			if (name !== "runOnce" || !spec?.args?.includes("compare")) return next();
			return run(args[0] as never) ?? next();
		});

	for (const off of [true, false])
		for (const { onDisk, to, from } of ways)
			test(`the owner ends it, for an app that was ${off ? "off" : "running"}: it goes back to ${from}, and the copy stays`, async () => {
				await app(off, onDisk);
				const source = await at("db", DB);
				await cutAt("remove web", to);
				let reached: () => void = () => {};
				const isReached = new Promise<void>((r) => {
					reached = r;
				});
				const server = comparing(
					({ signal, onLine }) =>
						new Promise((_, fail) => {
							const bytes = rig.moves.notes.list()[0]?.items[0]?.bytes;
							onLine(JSON.stringify({ event: "progress", files: 1, bytes }));
							signal?.addEventListener("abort", () => fail(signal.reason));
							reached();
						}),
				);
				const data = new StackData({
					moves: server.moves,
					sizes: async () => ({}),
					system: async () => null,
				});
				await server.h.jobs.startup();
				const settled = server.moves.recover();
				await isReached;
				const view = await data.view(APP);
				expect(view.openMove).toBe(true);
				expect(view.comparing?.percent).toBeGreaterThan(0);
				expect(view.blocked).toContain("compares both copies once more");
				expect(await data.endMove(APP)).toEqual({ uses: [from], listed: [to] });
				await settled;
				expect(rig.moves.notes.list()).toEqual([]);
				expect(await at("db", DB)).toBe(source);
				expect(olds()).toEqual([`${to} unused null`, `${to} unused null`]);
				expect((await rig.containers()).map((c) => c.state)).toEqual(
					Array(3).fill(off ? "created" : "running"),
				);
				expect((await data.view(APP)).comparing).toBeNull();
			});

	test("the owner ends it when the disk of the old place has gone meanwhile: it stays on the new one, and that is what is said", async () => {
		await app(true, true);
		await cutAt("remove web", "system");
		let ended: Promise<unknown> = Promise.resolve();
		const server = comparing(
			({ signal }) =>
				new Promise((_, fail) => {
					signal?.addEventListener("abort", () => fail(signal.reason));
					rig.disks.disk1.state = "missing" as never;
					ended = server.moves.endOpen(rig.row());
				}),
		);
		await server.h.jobs.startup();
		await server.moves.recover();
		expect(await ended).toEqual({ uses: ["system"], listed: ["disk1"] });
		expect(olds()).toEqual(["disk1 tried null", "disk1 tried null"]);
	});

	test("something else ends it twice: it is begun anew, and the third one tells", async () => {
		await app(true, false);
		await cutAt("remove web", "disk1");
		let compares = 0;
		const server = comparing(() =>
			++compares <= 2 ? Promise.resolve({ code: 137 }) : null,
		);
		await server.h.jobs.startup();
		for (const open of [1, 1, 0]) {
			await server.moves.recover();
			expect(rig.moves.notes.list()).toHaveLength(open);
		}
		expect(olds()).toEqual(["system moved null", "system moved null"]);
		expect(
			rig.said.filter((s) => s.includes("compares both copies")),
		).toHaveLength(1);
	});

	test("something else ends it each time: after the third one it goes back", async () => {
		await app(true, false);
		await cutAt("remove web", "disk1");
		let compares = 0;
		const server = comparing(() => {
			compares += 1;
			return Promise.resolve({ code: 137 });
		});
		await server.h.jobs.startup();
		for (let i = 0; i < 4; i += 1) await server.moves.recover();
		expect(compares).toBe(3);
		expect(rig.moves.notes.list()).toEqual([]);
		expect(olds()).toEqual(["disk1 unused null", "disk1 unused null"]);
	});
});

test("ended by the owner after it wrote on its old place: it stays there, and no copy is said to be the older one", async () => {
	await app(false, false);
	await cutAt("rename db", "disk1");
	await dockerStarts();
	const next = rig.again();
	await next.h.jobs.startup();
	expect((await next.moves.endOpen(rig.row())).uses).toEqual(["system"]);
	expect(olds()).toEqual(["disk1 tried null", "disk1 tried null"]);
});

for (const off of [true, false])
	for (const to of ["system", "disk2"] as const)
		for (const state of ["readonly", "missing"])
			describe(`an app that was ${off ? "off" : "running"}, cut half-way from disk1 to ${to}; it wrote on disk1, which is ${state} then`, () => {
				const cutAndLost = async () => {
					await app(off, true);
					await cutAt("rename db", to);
					expect(await dockerStarts()).toContain("web");
					// the clock of the server jumped back at its start
					rig.h.now.value -= 86_400_000;
					rig.disks.disk1.state = state as never;
					await settle();
				};
				const data = () =>
					new StackData({
						moves: rig.moves,
						sizes: async () => ({}),
						system: async () => null,
					});

				test("it waits for that disk, and has what it wrote when the disk is back", async () => {
					await cutAndLost();
					expect(
						rig.moves.store.rows(rig.row().id).map((r) => r.place),
					).toEqual(["disk1", "disk1"]);
					expect(olds()).toEqual([`${to} unused null`, `${to} unused null`]);
					expect(rig.waiting.has(APP)).toBe(!off);
					const view = await data().view(APP);
					expect(view.away).toBeTruthy();
					expect(view.other).toMatchObject({ older: true });

					rig.disks.disk1.state = "ready" as never;
					expect((await data().view(APP)).other).toBeNull();
					await rig.deploy();
					expect(await contentOf("web", FILES)).toBe("newer web");
				});

				test("the owner goes on with the other copy: the newer one stays on the list and is called that", async () => {
					await cutAndLost();
					for (const c of await rig.containers())
						if (c.state === "running")
							await rig.docker.containerAction(c.id, "stop");
					expect(await data().useOther(APP)).toEqual({ place: to });
					expect(rig.moves.notes.list()).toEqual([]);
					expect(olds()).toEqual(["disk1 tried here", "disk1 tried here"]);
					expect(await contentOf("web", FILES)).toBe("pictures");
					expect(await contentOf("db", DB)).toBe("rows");
					const { jobId } = await rig.h.service.action({
						name: APP,
						action: "start",
						opId: opId(),
					} as never);
					await rig.h.jobs.ended(jobId);
					expect((await rig.containers()).map((c) => c.state)).toEqual([
						"running",
						"running",
						"running",
					]);
				});
			});

test("the other copy is not offered while the data can be reached, nor used while the app runs", async () => {
	await app(false, true);
	const data = new StackData({
		moves: rig.moves,
		sizes: async () => ({}),
		system: async () => null,
	});
	expect((await rig.move({ to: "system" }))?.state).toBe("succeeded");
	expect((await rig.move({ to: "disk1" }))?.state).toBe("succeeded");
	expect(await data.view(APP)).toMatchObject({ away: null, other: null });
	await expect(data.useOther(APP)).rejects.toThrow(/can be reached/);
	rig.disks.disk1.state = "readonly" as never;
	expect((await data.view(APP)).other).toMatchObject({ older: true });
	await expect(data.useOther(APP)).rejects.toThrow(/Stop it first/);
});

describe("the other copy is taken on purpose", () => {
	const away = async () => {
		await app(true, true);
		expect((await rig.move({ to: "disk2" }))?.state).toBe("succeeded");
		rig.disks.disk2.state = "missing" as never;
		return new StackData({
			moves: rig.moves,
			sizes: async () => ({}),
			system: async () => null,
		});
	};

	test("asked for twice at once: one of them does it", async () => {
		const data = await away();
		const done = await Promise.allSettled([
			data.useOther(APP),
			data.useOther(APP),
		]);
		expect(done.map((d) => d.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(rig.moves.notes.list()).toEqual([]);
		expect(olds()).toEqual(["disk2 tried here", "disk2 tried here"]);
	});

	test("one that may be half made is not offered: of a move of another version, ended by the owner", async () => {
		const data = await away();
		expect((await data.view(APP)).other).not.toBeNull();
		for (const old of rig.moves.store.olds()) {
			rig.moves.store.dropOld(old.id);
			rig.moves.store.putOld({
				...old,
				why: "tried",
				ran: null,
				whole: null,
			});
		}
		expect((await data.view(APP)).other).toBeNull();
		await expect(data.useOther(APP)).rejects.toThrow(/no other copy/);
	});

	test("its own disk goes away meanwhile: that is what is said", async () => {
		await away();
		const [copy] = rig.moves.store.olds();
		const at = rig.moves.situation(rig.row());
		if (!copy || !at) throw new Error("no copy");
		rig.disks.disk1.state = "missing" as never;
		await expect(
			rig.moves.useOther(rig.row(), at, rig.moves.store.olds()),
		).rejects.toThrow(/other copy of shop cannot be reached any more/);
	});
});

test("Docker starts the app on the new place while it goes back: it stays there with what it wrote", async () => {
	await app(false, false);
	let ups = 0;
	let remakes = 0;
	const server = rig.again(async (name, next, args) => {
		if (name !== "compose.up") return next();
		if (isRemake(args)) {
			remakes += 1;
			// the second one puts it back on its old place
			if (remakes === 2) await dockerStarts();
			return next();
		}
		ups += 1;
		const answer = await next();
		if (ups === 1) {
			const db = (await rig.containers()).find((c) => c.service === "db");
			await rig.docker.containerAction(db?.id ?? "", "stop");
		}
		return answer;
	});
	await rig.move({ to: "disk1" }, server);
	expect(remakes).toBe(2);
	rig.h.now.value += 60_000;
	await server.moves.recover();
	expect(rig.moves.notes.list()).toEqual([]);
	expect(await contentOf("db", DB)).toBe("newer db");
	expect(await contentOf("web", FILES)).toBe("newer web");
});
