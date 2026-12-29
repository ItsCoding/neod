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
	const server = rig.again(async (name, next, args) => {
		if (dead) return never;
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

			for (const point of [
				"remake",
				"create db",
				"rename db",
				"create web",
				"remove web",
			])
				test(`cut at "${point}", and Docker starts what is on the old place: it stays there with what it wrote`, async () => {
					await app(off, onDisk);
					await cutAt(point, to);
					const on = await dockerStarts();
					const wrote = point !== "remove web";
					expect(on.includes("web")).toBe(wrote);
					await settle();
					expect(await contentOf("web", FILES)).toBe(
						wrote ? "newer web" : "pictures",
					);
					expect(rig.both()).toBe(false);
					// all are replaced, and the old web was looked at last by nobody: its copy may be the newer one
					expect(olds()).toEqual(
						wrote ? old : [`${from} tried null`, `${from} tried null`],
					);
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

			test("Docker does not tell what happened meanwhile: the move is done, and the copy that is left may be the newer one", async () => {
				await app(off, onDisk);
				rig.docker.containerEvents = async () => [];
				expect((await rig.move({ to }))?.state).toBe("succeeded");
				expect(olds()).toEqual([`${from} tried null`, `${from} tried null`]);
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
