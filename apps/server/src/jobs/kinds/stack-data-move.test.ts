import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stackDataId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
	APP,
	type DataRig,
	type DataServer,
	dataRig,
	type Front,
	fill,
} from "../../stacks/data/rig.js";
import { opId } from "../../stacks/test-support.js";

// Moving the data of an app: what is moved, what the app runs on afterwards, and what is there after a cut at any point.

const DATA = stackDataId("volume", "data");
const FILES = stackDataId("folder", "files");
const VOLUME = `${APP}_data`;
const DB = "/var/lib/postgresql/data";
const at = (slot: string, id: string, n = 1) =>
	`/srv/disks/${slot}/neod/apps/${APP}/${id}.${n}`;

let rig: DataRig;
afterEach(async () => {
	await rig?.dispose();
});

const folder = () =>
	join(rig.h.service.layoutOf(rig.row()).projectDir, "files");
async function app(opts: Parameters<typeof dataRig>[0] = {}): Promise<DataRig> {
	rig = await dataRig(opts);
	mkdirSync(folder(), { recursive: true });
	writeFileSync(join(folder(), "a.txt"), "a");
	fill(rig, { [VOLUME]: "rows", [folder()]: "pictures" });
	return rig;
}
const jobLog = (id: string) =>
	readFileSync(join(rig.h.dirs.jobs, id, "log"), "utf8");
const states = async () =>
	Object.fromEntries((await rig.containers()).map((c) => [c.service, c.state]));
const RUNNING = { db: "running", web: "running", idle: "running" };

/**
 * The app is as it was before the move: its old places, all of its data, and nothing left of a copy. `tried`: it had started on the
 * new copies, so they are whole and on the list.
 */
async function expectOld(label = "", tried = false): Promise<void> {
	expect(await rig.mountOf("db", DB), label).toBe(VOLUME);
	expect(await rig.mountOf("web", "/shared"), label).toBe(VOLUME);
	expect(await rig.mountOf("web", "/srv/files"), label).toBe(folder());
	const olds = rig.moves.store.olds();
	expect(rig.docker.dataTrees.places(), label).toEqual(
		[folder(), `volume:${VOLUME}`, ...olds.map((o) => o.path)].sort(),
	);
	expect(rig.moves.store.rows(rig.row().id), label).toEqual([]);
	expect(olds.map((o) => [o.item, o.place, o.why]).sort(), label).toEqual(
		tried
			? [
					[DATA, "disk1", "tried"],
					[FILES, "disk1", "tried"],
				].sort()
			: [],
	);
	for (const old of olds)
		expect(rig.docker.dataTrees.get(old.path ?? "")?.content, label).toBe(
			old.item === DATA ? "rows" : "pictures",
		);
	expect(rig.moves.store.place(rig.row().id), label).toBe("system");
	expect(
		(await rig.docker.volumes())
			.map((v) => v.name)
			.filter((n) => n.includes(".disk1."))
			.sort(),
		label,
	).toEqual(olds.map((o) => o.volume).sort());
	expect(JSON.stringify(rig.override()), label).not.toContain("/srv/disks");
	await expectWhole(label);
}
async function expectNew(label = ""): Promise<void> {
	const rows = rig.moves.store.rows(rig.row().id);
	expect(rows.map((r) => [r.item, r.place]).sort(), label).toEqual(
		[
			[DATA, "disk1"],
			[FILES, "disk1"],
		].sort(),
	);
	const volume = (id: string) => rows.find((r) => r.item === id)?.volume;
	expect(await rig.mountOf("db", DB), label).toBe(volume(DATA));
	expect(await rig.mountOf("web", "/shared"), label).toBe(volume(DATA));
	expect(await rig.mountOf("web", "/srv/files"), label).toBe(volume(FILES));
	expect(
		rig.moves.store
			.olds()
			.map((o) => [o.item, o.place, o.volume, o.path, o.why])
			.sort(),
		label,
	).toEqual(
		[
			[DATA, "system", VOLUME, null, "moved"],
			[FILES, "system", null, folder(), "moved"],
		].sort(),
	);
	expect(rig.moves.store.place(rig.row().id), label).toBe("disk1");
	await expectWhole(label);
}
/** In every case: the old copy is whole, and the app sees all of its data. */
async function expectWhole(label: string): Promise<void> {
	expect(rig.docker.dataTrees.get(VOLUME)?.content, label).toBe("rows");
	expect(rig.docker.dataTrees.get(folder())?.content, label).toBe("pictures");
	expect(await rig.contentOf("db", DB), label).toBe("rows");
	expect(await rig.contentOf("web", "/srv/files"), label).toBe("pictures");
	expect(rig.both(), label).toBe(false);
	const { neoDir } = rig.h.service.layoutOf(rig.row());
	expect(existsSync(join(neoDir, "data-move.override.yaml")), label).toBe(
		false,
	);
}

describe("an app's data goes to another disk", () => {
	test("all of it: the app runs from there, and the old copies stay whole and are listed", async () => {
		await app();
		const compose = () =>
			readFileSync(rig.h.service.layoutOf(rig.row()).composeFile, "utf8");
		const before = compose();
		const job = await rig.move();
		expect(job?.state, jobLog(job?.id ?? "")).toBe("succeeded");
		await expectNew();
		expect(await states()).toEqual(RUNNING);
		expect([...rig.made].sort()).toEqual(
			[at("disk1", DATA), at("disk1", FILES)].sort(),
		);
		expect(rig.override().volumes?.data).toEqual({
			name: rig.moves.store.rows(rig.row().id).find((r) => r.item === DATA)
				?.volume,
			driver: "local",
			driver_opts: { type: "none", o: "bind", device: at("disk1", DATA) },
		});
		// the owner's file is not touched
		expect(compose()).toBe(before);
	});

	test("from there to a second disk, and home again: each time into a new place", async () => {
		await app();
		await rig.move();
		expect((await rig.move({ to: "disk2" }))?.state).toBe("succeeded");
		expect(await rig.contentOf("db", DB)).toBe("rows");
		expect((await rig.move({ to: "system" }))?.state).toBe("succeeded");
		expect(await rig.contentOf("db", DB)).toBe("rows");
		expect(await rig.contentOf("web", "/srv/files")).toBe("pictures");
		expect(await rig.mountOf("db", DB)).not.toBe(VOLUME);
		expect(rig.override().volumes?.data?.driver_opts).toBeUndefined();
		// three places have been left, each with two pieces
		expect(rig.moves.store.olds()).toHaveLength(6);
		expect(await states()).toEqual(RUNNING);
		// and to the first disk once more: the copy that is still there is not touched
		expect((await rig.move({ to: "disk1" }))?.state).toBe("succeeded");
		expect(rig.made.has(at("disk1", DATA, 2))).toBe(true);
		expect(rig.both()).toBe(false);
	});

	test("one piece alone: the rest and the app's place stay", async () => {
		await app();
		expect((await rig.move({ items: [FILES] }))?.state).toBe("succeeded");
		expect(await rig.mountOf("db", DB)).toBe(VOLUME);
		expect(await rig.contentOf("web", "/srv/files")).toBe("pictures");
		expect(rig.moves.store.rows(rig.row().id).map((r) => r.item)).toEqual([
			FILES,
		]);
		expect(rig.moves.store.place(rig.row().id)).toBe("system");
	});

	test("an app that is off stays off, and the job says that nobody knows yet whether it runs from there", async () => {
		await app({ running: false });
		const job = await rig.move({ stop: false });
		expect(job?.state).toBe("succeeded");
		await expectNew();
		expect(Object.values(await states())).not.toContain("running");
		expect(job?.message).toContain("does not know yet");
	});

	test("only what ran runs again", async () => {
		await app();
		await rig.docker.containerAction(
			(await rig.containers()).find((c) => c.service === "idle")?.id ?? "",
			"stop",
		);
		expect((await rig.move())?.state).toBe("succeeded");
		expect(await states()).toMatchObject({ db: "running", web: "running" });
		expect((await states()).idle).not.toBe("running");
	});

	test("an update of the app, a deploy and a rollback keep the place", async () => {
		await app();
		await rig.move();
		const volume = await rig.mountOf("db", DB);
		await rig.deploy();
		expect(await rig.mountOf("db", DB)).toBe(volume);
		const { jobId } = await rig.h.service.rollback({
			name: APP,
			opId: opId(),
			rev: 1,
		} as never);
		await rig.h.jobs.ended(jobId);
		expect(await rig.mountOf("db", DB)).toBe(volume);
		expect(await rig.contentOf("db", DB)).toBe("rows");
	});

	test("an app without data, or one never deployed, only gets another place for later", async () => {
		rig = await dataRig({ deploy: false });
		expect(await rig.moves.move(rig.request())).toEqual({
			jobId: null,
			from: [],
		});
		expect(rig.moves.store.place(rig.row().id)).toBe("disk1");
		await rig.deploy();
		expect(await rig.mountOf("db", DB)).toMatch(/\.disk1\.1$/);
	});

	test("the job says counts and names of the data, never what is in it, and works in a container with no network", async () => {
		await app();
		const job = await rig.move();
		const log = jobLog(job?.id ?? "");
		expect(log).toContain("data: 4 entries");
		expect(log).not.toContain("rows");
		expect(log).not.toContain("a.txt");
		for (const run of rig.docker.runOnceCalls) {
			expect(run.network).toBe("none");
			expect(
				run.mounts.find((m) => m.target === "/from")?.readOnly ?? true,
			).toBe(true);
		}
	});
});

describe("what is refused before anything changes", () => {
	const refused = async (
		text: RegExp,
		over: Parameters<DataRig["request"]>[0] = {},
	) => {
		await expect(rig.moves.move(rig.request(over))).rejects.toThrow(text);
		expect(rig.docker.runOnceCalls).toEqual([]);
		expect(rig.moves.notes.list()).toEqual([]);
	};
	test("a running app nobody said may be stopped", async () => {
		await app();
		await refused(/Stop it first/, { stop: false });
	});
	test("a disk that is not connected, with its name", async () => {
		await app();
		rig.disks.disk1.state = "missing";
		await refused(/Films is not connected/);
	});
	test("data the app does not have, and another app under the same name", async () => {
		await app();
		await refused(/has no such data/, {
			items: [stackDataId("volume", "other")],
		});
		await refused(/made again/, { id: "0".repeat(32) as never });
	});
	test("data that is there already", async () => {
		await app();
		await rig.move();
		rig.docker.runOnceCalls.length = 0;
		await refused(/on Films already/);
	});
	test("a volume another container has", async () => {
		await app();
		await rig.docker.compose.up(
			{
				name: "other",
				files: [
					write(
						"other.yaml",
						`services: {x: {image: "busybox:1.36", volumes: ["d:/d"]}}\nvolumes: {d: {name: ${VOLUME}}}\n`,
					),
				],
				directory: rig.h.dirs.base,
				envFiles: [],
			} as never,
			{
				pull: "never",
				build: false,
				wait: false,
				waitTimeoutS: 1,
				onLine: () => {},
			},
		);
		await refused(/container other-x-1 uses this data too/);
	});
	test("while another job works on the app", async () => {
		await app();
		const first = await rig.moves.move(rig.request());
		await expect(rig.moves.move(rig.request())).rejects.toThrow(
			/busy|still being settled/,
		);
		await rig.h.jobs.ended(first.jobId ?? "");
	});
	test("too little room for what it really takes", async () => {
		await app();
		rig.space.free = 1e11 + 5000;
		const job = await rig.move();
		expect(job?.state).toBe("failed");
		expect(await states()).toEqual(RUNNING);
		await expectOld();
		expect(rig.made.size).toBe(0);
	});
});

const write = (name: string, text: string): string => {
	const file = join(rig.h.dirs.base, name);
	writeFileSync(file, text);
	return file;
};

describe("a move that fails leaves the app as it was", () => {
	for (const [mode, code, says] of [
		["copy", "no_space", /not enough room/],
		["copy", "device", /device file/],
		["copy", "other_mount", /Something else is mounted/],
		["compare", "different", /not the same/],
	] as const)
		test(`${mode} ends with ${code}`, async () => {
			await app();
			rig.docker.dataTrees.failNext(mode, code);
			const job = await rig.move();
			expect(job?.state).toBe("failed");
			expect(job?.message).toMatch(says);
			expect(await states()).toEqual(RUNNING);
			await expectOld();
			expect(rig.moves.notes.list()).toEqual([]);
		});

	test("an app that does not come up from the new place goes back to the old one", async () => {
		await app();
		let ups = 0;
		const server = rig.again(async (name, next) => {
			if (name === "compose.up") {
				ups += 1;
				// 1: the containers are made anew; 2: they are started
				if (ups === 2) throw new Error("the app fell over");
			}
			return next();
		});
		const job = await rig.move({}, server);
		expect(job?.state).toBe("failed");
		expect(job?.message).toContain("goes back to the old one");
		expect(job?.message).toContain("The new copy stays");
		expect(await states()).toEqual(RUNNING);
		await expectOld("", true);
	});

	test("what an app wrote on its new place before it went back is not lost: that copy stays on the list", async () => {
		await app();
		let ups = 0;
		const server = rig.again(async (name, next) => {
			const answer = await next();
			if (name === "compose.up") ups += 1;
			if (name === "compose.up" && ups === 2) {
				const db = (await rig.containers()).find((c) => c.service === "db");
				const at = db?.mounts?.find((m) => m.target === DB);
				const volume = (await rig.docker.volumes()).find(
					(v) => v.name === at?.volume,
				);
				rig.docker.dataTrees.set(volume?.options.device ?? "", {
					files: 1,
					bytes: 10,
					content: "newer rows",
				});
				await rig.docker.containerAction(db?.id ?? "", "stop");
			}
			return answer;
		});
		const job = await rig.move({}, server);
		expect(job?.state).toBe("failed");
		expect(await rig.contentOf("db", DB)).toBe("rows");
		const kept = rig.moves.store.olds().find((o) => o.item === DATA);
		expect(kept?.why).toBe("tried");
		expect(rig.docker.dataTrees.get(kept?.path ?? "")?.content).toBe(
			"newer rows",
		);
		// a look after a restart does not list it twice, and takes nothing
		await rig.again().moves.recover();
		expect(rig.moves.store.olds()).toHaveLength(2);
	});

	for (const lost of ["the call", "only its answer"])
		test(`an app that was off stays off when the switch fails (${lost} is lost)`, async () => {
			await app({ running: false });
			let first = true;
			const server = rig.again(async (name, next) => {
				if (name !== "compose.up" || !first) return next();
				first = false;
				if (lost !== "the call") await next();
				throw new Error("no answer");
			});
			const job = await rig.move({}, server);
			expect(Object.values(await states())).not.toContain("running");
			// every container was made for the new place: the app is there, whatever was heard of it
			if (lost === "the call") await expectOld();
			else await expectNew();
			expect(job?.state).toBe(lost === "the call" ? "failed" : "succeeded");
		});

	test("containers Compose did not make anew are not taken for switched", async () => {
		await app();
		let first = true;
		const server = rig.again(async (name, next) => {
			if (name === "compose.up" && first) {
				first = false;
				return undefined;
			}
			return next();
		});
		const job = await rig.move({}, server);
		expect(job?.state).toBe("failed");
		expect(await states()).toEqual(RUNNING);
		await expectOld();
	});

	test("cancelled while it copies", async () => {
		await app();
		let id = "";
		const server: DataServer = rig.again(async (name, next) => {
			if (name === "runOnce" && server.moves.notes.list().length > 0)
				await server.h.jobs.cancel(id).catch(() => undefined);
			return next();
		});
		id = (await server.moves.move(rig.request())).jobId ?? "";
		await server.h.jobs.ended(id);
		expect(server.h.jobs.get(id)?.state).toBe("cancelled");
		expect(await states()).toEqual(RUNNING);
		await expectOld();
	});
});

describe("an app that changed while the move waited or worked", () => {
	const change = async (what: () => Promise<void> | void, when: string) => {
		let done = false;
		const server = rig.again(async (name, next) => {
			if (name === when && !done && server.moves.working.size > 0) {
				done = true;
				await what();
			}
			return next();
		});
		return rig.move({}, server);
	};
	const layout = () => rig.h.service.layoutOf(rig.row());
	test("another compose file", async () => {
		await app();
		const job = await change(() => {
			const model = JSON.parse(readFileSync(layout().frozen, "utf8"));
			model.volumes.data = { name: "shop_other" };
			writeFileSync(layout().frozen, JSON.stringify(model));
		}, "runOnce");
		expect(job?.state).toBe("failed");
		expect(job?.message).toContain("was changed");
		expect(rig.moves.store.rows(rig.row().id)).toEqual([]);
	});
	test("another place", async () => {
		await app();
		const job = await change(
			() => rig.moves.store.setPlace(rig.row().id, "disk2"),
			"runOnce",
		);
		expect(job?.state).toBe("failed");
		expect(job?.message).toContain("was changed");
		expect(await states()).toEqual(RUNNING);
	});
	test("a container that was started by hand while neod copied", async () => {
		await app();
		const job = await change(async () => {
			const db = (await rig.containers()).find((c) => c.service === "db");
			if (rig.moves.notes.list().length > 0)
				await rig.docker.containerAction(db?.id ?? "", "start");
		}, "helper.call");
		expect(job?.state).toBe("failed");
		expect(job?.message).toContain("runs again");
		expect(await states()).toEqual(RUNNING);
		await expectOld();
	});
});

describe("a cut at any point", () => {
	const CALLS_AT_MOST = 120;
	/**
	 * Runs a move whose host stops answering for good at call `n`: before the call is made, or after it and before its answer. Answers with
	 * the call that was cut, or null when the move had fewer. The old server never does anything again, like a process that is gone.
	 */
	async function cut(
		n: number,
		when: "before" | "after",
	): Promise<string | null> {
		let calls = 0;
		let dead = false;
		let armed = false;
		const gone = new Promise<never>(() => {});
		let reached: (name: string) => void = () => {};
		const stopped = new Promise<string>((r) => {
			reached = r;
		});
		const front: Front = async (name, next) => {
			if (!armed) return next();
			if (dead) return gone;
			calls += 1;
			if (calls !== n) return next();
			dead = true;
			if (when === "after") await next().catch(() => undefined);
			reached(name);
			return gone;
		};
		const server = rig.again(front);
		// the job starts at once: what it asks is counted from its first call
		armed = true;
		const started = server.moves.move(rig.request());
		const how = await Promise.race([
			stopped,
			started
				.then(({ jobId }) => server.h.jobs.ended(jobId ?? ""))
				.then(() => null),
		]);
		dead = true;
		return how;
	}

	for (const running of [true, false])
		for (const when of ["before", "after"] as const)
			test(`${when} each call of the host, the app ${running ? "runs" : "is off"}`, async () => {
				let moved = 0;
				let undone = 0;
				// which calls were cut, each time they were made
				const seen: string[] = [];
				let n = 1;
				for (; n < CALLS_AT_MOST; n += 1) {
					await app({ running });
					const name = await cut(n, when);
					if (name === null) {
						await rig.dispose();
						break;
					}
					seen.push(name);
					const label = `cut ${when} call ${n}`;
					// nothing an app has run on is removed
					const ran = (await rig.containers()).some(
						(c) =>
							c.startedAt !== null &&
							c.mounts?.some((m) => m.volume?.includes(".disk1.")),
					);
					// a new process over the same database and the same host
					const next = rig.again();
					await next.h.jobs.startup();
					await next.moves.recover();
					await next.moves.recover();
					expect(rig.errors, label).toEqual([]);
					expect(next.moves.notes.list(), label).toEqual([]);
					expect(next.h.service.busyByName().has(APP), label).toBe(false);
					if (rig.moves.store.rows(rig.row().id).length > 0) {
						moved += 1;
						await expectNew(label);
					} else {
						undone += 1;
						const tried = rig.moves.store.olds().length > 0;
						if (ran) expect(tried, label).toBe(true);
						if (!running) expect(tried, label).toBe(false);
						await expectOld(label, tried);
					}
					if (running) expect(await states(), label).toEqual(RUNNING);
					else
						expect(Object.values(await states()), label).not.toContain(
							"running",
						);
					await rig.dispose();
				}
				// how often it asks for the containers depends on the clock; every kind of step has to be among the cuts
				expect([...new Set(seen)].sort()).toEqual([
					...(running ? ["compose.action"] : []),
					"compose.up",
					"containers",
					"helper.call",
					"runOnce",
					"volumes",
				]);
				expect(n).toBeLessThan(CALLS_AT_MOST);
				expect(moved).toBeGreaterThan(0);
				expect(undone).toBeGreaterThan(10);
				rig = await dataRig();
			}, 240_000);

	test("the disk is away at the next start: the app runs from its old place, the unfinished copy goes when the disk is back", async () => {
		await app();
		const gone = new Promise<never>(() => {});
		let hung: () => void = () => {};
		const hangs = new Promise<void>((r) => {
			hung = r;
		});
		let dead = false;
		const server = rig.again(async (name, next) => {
			if (dead) return gone;
			if (name === "runOnce" && server.moves.notes.list()[0]?.items[0]?.to) {
				await next();
				dead = true;
				hung();
				return gone;
			}
			return next();
		});
		void server.moves.move(rig.request());
		await hangs;
		rig.disks.disk1.state = "missing";
		const next = rig.again();
		await next.h.jobs.startup();
		await next.moves.recover();
		expect(await states()).toEqual(RUNNING);
		expect(await rig.mountOf("db", DB)).toBe(VOLUME);
		// the app can be used; only the rest of the copy waits
		expect(next.moves.openFor(rig.row().id)).toBeNull();
		expect(next.moves.notes.list()).toHaveLength(1);
		rig.disks.disk1.state = "ready";
		await next.moves.recover();
		expect(next.moves.notes.list()).toEqual([]);
		await expectOld();
	});

	test("the disk goes away after the app had started on it: neod waits for it and does not go back to an older state", async () => {
		await app();
		const gone = new Promise<never>(() => {});
		let started: () => void = () => {};
		const starts = new Promise<void>((r) => {
			started = r;
		});
		let ups = 0;
		let dead = false;
		const server = rig.again(async (name, next) => {
			if (dead) return gone;
			const answer = await next();
			if (name === "compose.up") ups += 1;
			if (ups === 2) {
				dead = true;
				started();
				return gone;
			}
			return answer;
		});
		void server.moves.move(rig.request());
		await starts;
		rig.docker.dataTrees.set(at("disk1", DATA), {
			files: 9,
			bytes: 9,
			content: "rows and more",
		});
		for (const c of await rig.containers())
			await rig.docker.containerAction(c.id, "stop");
		rig.disks.disk1.state = "missing";
		const next = rig.again();
		await next.h.jobs.startup();
		await next.moves.recover();
		expect(next.h.service.busyByName().get(APP)?.op).toBe("data-move");
		expect(Object.values(await states())).not.toContain("running");
		rig.disks.disk1.state = "ready";
		await next.moves.recover();
		expect(next.moves.notes.list()).toEqual([]);
		expect(await states()).toEqual(RUNNING);
		expect(await rig.contentOf("db", DB)).toBe("rows and more");
	});
});
