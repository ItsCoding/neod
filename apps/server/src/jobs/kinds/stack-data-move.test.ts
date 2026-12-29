import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stackDataId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { setting } from "../../db/schema.js";
import {
	APP,
	type DataRig,
	type DataServer,
	DOCKER_ROOT,
	dataRig,
	type Front,
	fill,
	startOther,
	wholeCopies,
} from "../../stacks/data/rig.js";
import { StackData } from "../../stacks/data/service.js";
import { opId, waitFor } from "../../stacks/test-support.js";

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
 * The app is as it was before the move: its old places and all of its data. A copy that had been compared is on the list, whole, as one
 * the app does not use; of any other nothing is left.
 */
async function expectOld(label = ""): Promise<void> {
	expect(await rig.mountOf("db", DB), label).toBe(VOLUME);
	expect(await rig.mountOf("web", "/shared"), label).toBe(VOLUME);
	expect(await rig.mountOf("web", "/srv/files"), label).toBe(folder());
	const olds = rig.moves.store.olds();
	expect(rig.docker.dataTrees.places(), label).toEqual(
		[folder(), `volume:${VOLUME}`, ...olds.map((o) => o.path)].sort(),
	);
	expect(rig.moves.store.rows(rig.row().id), label).toEqual([]);
	for (const old of olds) {
		expect([old.place, old.why], label).toEqual(["disk1", "unused"]);
		expect(rig.docker.dataTrees.get(old.path ?? "")?.content, label).toBe(
			old.item === DATA ? "rows" : "pictures",
		);
	}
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
/** `cut`: while the containers were replaced, perhaps. Then nobody can tell whether the app ran on its old place in between. */
async function expectNew(label = "", cut = false): Promise<void> {
	const [left] = rig.moves.store.olds();
	const why = cut && left?.why === "tried" ? "tried" : "moved";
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
			[DATA, "system", VOLUME, null, why],
			[FILES, "system", null, folder(), why],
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
		await startOther(
			rig,
			`services: {x: {image: "busybox:1.36", volumes: ["d:/d"]}}\nvolumes: {d: {name: ${VOLUME}}}\n`,
		);
		await refused(/container other-x-1 uses this data too/);
	});
	test("while another job works on the app", async () => {
		await app();
		const first = await rig.moves.move(rig.request());
		await expect(rig.moves.move(rig.request())).rejects.toThrow(
			/being moved|still being settled/,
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
		expect(await states()).toEqual(RUNNING);
		// nothing was written there, and still only the owner deletes that copy
		await expectOld();
		expect(rig.moves.store.olds()).toHaveLength(2);
		expect(job?.message).toContain("stays on its Storage tab");
	});

	test("an app that fell over after it had written on its new place stays there: an older state is never put back", async () => {
		await app();
		let ups = 0;
		const server = rig.again(async (name, next) => {
			const answer = await next();
			if (name === "compose.up") ups += 1;
			if (name === "compose.up" && ups === 2) {
				const db = (await rig.containers()).find((c) => c.service === "db");
				rig.docker.dataTrees.set(at("disk1", DATA), {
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
		expect(job?.message).toContain("stays on its new place");
		expect(await rig.contentOf("db", DB)).toBe("newer rows");
		expect(rig.docker.dataTrees.get(VOLUME)?.content).toBe("rows");
		expect(
			rig.moves.store
				.olds()
				.map((o) => [o.item, o.place, o.why])
				.sort(),
		).toEqual(
			[
				[DATA, "system", "moved"],
				[FILES, "system", "moved"],
			].sort(),
		);
		expect(rig.moves.notes.list()).toEqual([]);
		expect(rig.said.join()).toContain("did not come up as before");
		// a look after a restart changes nothing
		await rig.again().moves.recover();
		expect(rig.moves.store.olds()).toHaveLength(2);
		expect(await rig.contentOf("db", DB)).toBe("newer rows");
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
	test("started and stopped again by hand while neod copied: the copy may be behind", async () => {
		await app();
		let done = false;
		const server = rig.again(async (name, next) => {
			const answer = await next();
			if (name === "helper.call" && !done) {
				done = true;
				rig.h.now.value += 5_000;
				const db = (await rig.containers()).find((c) => c.service === "db");
				await rig.docker.containerAction(db?.id ?? "", "start");
				await rig.docker.containerAction(db?.id ?? "", "stop");
			}
			return answer;
		});
		const job = await rig.move({}, server);
		expect(job?.state).toBe("failed");
		expect(job?.message).toContain("may be behind");
		expect(await states()).toEqual(RUNNING);
		await expectOld();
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

describe("something else is mounted in the data", () => {
	const nas = () => join(folder(), "nas");
	test.each([
		["below a folder", nas],
		["at the folder itself", folder],
		["below a volume", () => `${DOCKER_ROOT}/volumes/${VOLUME}/_data/nas`],
	])("%s: refused before anything is done, and named", async (_, where) => {
		await app();
		rig.mounted.push(where());
		await expect(rig.moves.move(rig.request())).rejects.toThrow(where());
		expect(rig.h.jobs.activeParams("stack.data-move")).toEqual([]);
		expect(await states()).toEqual(RUNNING);
		await expectOld();
	});

	test("beside it or above it says nothing", async () => {
		await app();
		rig.mounted.push(`${folder()}-nas`, "/srv/disks/disk1", "/");
		expect((await rig.move())?.state).toBe("succeeded");
		await expectNew();
	});

	for (const [when, call, after] of [
		["while the app was stopped", "compose.action", 1],
		["while it was compared", "runOnce", 4],
	] as const)
		test(`mounted ${when}: nothing is switched, and the app goes on from its old place`, async () => {
			await app();
			let calls = 0;
			const server = rig.again(async (name, next) => {
				if (name === call) calls += 1;
				if (calls === after && rig.mounted.length === 0)
					rig.mounted.push(nas());
				return next();
			});
			const job = await rig.move({}, server);
			expect(job?.state).toBe("failed");
			expect(job?.message).toContain(nas());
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
					// whether the app has run on the new copies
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
						await expectNew(label, true);
					} else {
						undone += 1;
						// an app that has run on its new place is never put back by a neod that was not there
						expect(ran, label).toBe(false);
						await expectOld(label);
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
					"createVolume",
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
		// the move is over: the app is on its new place, and waits for the disk like any app does
		expect(next.moves.notes.list()).toEqual([]);
		expect(next.h.service.busyByName().has(APP)).toBe(false);
		expect([...rig.waiting]).toEqual([APP]);
		expect(rig.moves.store.rows(rig.row().id).map((r) => r.place)).toEqual([
			"disk1",
			"disk1",
		]);
		expect(rig.docker.dataTrees.get(VOLUME)?.content).toBe("rows");
		expect(Object.values(await states())).not.toContain("running");
		rig.disks.disk1.state = "ready";
		for (const c of await rig.containers())
			await rig.docker.containerAction(c.id, "start");
		expect(await rig.contentOf("db", DB)).toBe("rows and more");
	});
});

describe("the disk the data comes from dies", () => {
	/** The app lives on disk1 and is moved away from it; the disk goes at the `n`th run of the copy program. */
	async function dies(n: number, then: "answers" | "is cut off") {
		await app();
		expect((await rig.move())?.state).toBe("succeeded");
		for (const old of rig.moves.store.olds()) rig.moves.store.dropOld(old.id);
		let runs = 0;
		let dead = false;
		const gone = new Promise<never>(() => {});
		let cut: () => void = () => {};
		const isCut = new Promise<void>((r) => {
			cut = r;
		});
		const server = rig.again(async (name, next) => {
			if (dead) return gone;
			if (name === "runOnce" && server.moves.notes.list().length > 0) runs += 1;
			if (runs === n && rig.disks.disk1.state === "ready") {
				rig.disks.disk1.state = "missing";
				if (then === "is cut off") {
					dead = true;
					cut();
					return gone;
				}
				throw new Error("input/output error");
			}
			return next();
		});
		const ended = rig.move({ to: "disk2" }, server);
		if (then === "is cut off") await isCut;
		else expect((await ended)?.state).toBe("failed");
		if (then === "answers") return server;
		const next = rig.again();
		await next.h.jobs.startup();
		await next.moves.recover();
		return next;
	}

	for (const then of ["answers", "is cut off"] as const)
		test(`while neod copies, and neod ${then}: the move is over, and the app waits like any app whose disk is away`, async () => {
			const server = await dies(2, then);
			expect(server.moves.openFor(rig.row().id)).toBeNull();
			expect(server.h.service.busyByName().has(APP)).toBe(false);
			expect([...rig.waiting]).toEqual([APP]);
			expect(rig.moves.store.rows(rig.row().id).map((r) => r.place)).toEqual([
				"disk1",
				"disk1",
			]);
			expect(rig.said.join()).toContain("starts when the disk is back");
			// what had been copied goes
			await server.moves.recover();
			expect(server.moves.notes.list()).toEqual([]);
			expect(
				rig.docker.dataTrees.places().filter((x) => x.includes("disk2")),
			).toEqual([]);
			// and it can be stopped and deleted
			const stop = await server.h.service.action({
				name: APP,
				action: "stop",
				opId: opId(),
			} as never);
			await server.h.jobs.ended(stop.jobId);
			expect(server.h.jobs.get(stop.jobId)?.state).toBe("succeeded");
			const { jobId } = await server.h.service.delete({
				name: APP,
				confirm: APP,
				removeVolumes: false,
				removeProjectDir: false,
				opId: opId(),
			} as never);
			await server.h.jobs.ended(jobId);
			expect(server.h.jobs.get(jobId)?.state).toBe("succeeded");
		});

	test("a move no job works on does not keep the app from being deleted, and both copies are on the list", async () => {
		await app();
		await rig.move();
		const { store, notes } = rig.moves;
		const row = rig.row();
		for (const old of store.olds()) store.dropOld(old.id);
		const from = store.rows(row.id).find((r) => r.item === DATA);
		notes.put({
			jobId: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
			stackId: row.id,
			stack: APP,
			to: "disk2",
			toDisk: "2".repeat(32),
			all: false,
			start: true,
			ran: true,
			fresh: [],
			before: [],
			phase: "switch",
			items: [
				{
					id: DATA,
					kind: "volume",
					key: "data",
					from: {
						place: "disk1",
						disk: "1".repeat(32),
						volume: from?.volume ?? "",
						path: from?.path ?? "",
					},
					to: {
						place: "disk2",
						disk: "2".repeat(32),
						volume: "neod-data.shop.half",
						path: at("disk2", DATA),
						made: true,
					},
					bytes: 4000,
					there: true,
					whole: true,
					born: null,
					services: ["db"],
				},
			],
			seen: [],
			switched: true,
			override: null,
			since: 1,
		} as never);
		expect(rig.h.service.busyByName().get(APP)?.op).toBe("data-move");
		const data = new StackData({
			moves: rig.moves,
			sizes: async () => ({}),
			system: async () => null,
		});
		rig.h.service.dataOfDeleted = (gone, o) => data.appDeleted(gone, o);
		const ask = () =>
			rig.h.service.delete({
				name: APP,
				confirm: APP,
				removeVolumes: false,
				removeProjectDir: false,
				opId: opId(),
			} as never);
		// not while something works on it
		rig.moves.working.add("01HZZZZZZZZZZZZZZZZZZZZZZZ");
		await expect(ask()).rejects.toThrow("being moved");
		rig.moves.working.clear();
		const { jobId } = await ask();
		await rig.h.jobs.ended(jobId);
		await waitFor(() => rig.h.service.store.byName(APP) === null, "deleted");
		expect(notes.list()).toEqual([]);
		expect(
			store
				.olds()
				.filter((o) => o.item === DATA)
				.map((o) => [o.place, o.why])
				.sort(),
		).toEqual([
			["disk1", "kept"],
			["disk2", "tried"],
		]);
	});
});

describe("a note another version of neod wrote", () => {
	const unreadable = (more: object = {}) => {
		const raw = {
			jobId: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
			stackId: rig.row().id,
			stack: APP,
			phase: "later",
			since: 5,
			...more,
		};
		rig.h.db
			.insert(setting)
			.values({ key: "stacks.data_moves", value: [raw], updatedAt: 1 })
			.onConflictDoUpdate({ target: setting.key, set: { value: [raw] } })
			.run();
		expect(rig.moves.notes.list()).toEqual([]);
	};
	const act = async (action: string) => {
		const { jobId } = await rig.h.service.action({
			name: APP,
			action,
			opId: opId(),
		} as never);
		await rig.h.jobs.ended(jobId);
		return rig.h.jobs.get(jobId)?.state;
	};
	/** A move to disk1 that got as far as two whole copies, told in a way this neod cannot read. */
	const half = async () => {
		await app();
		const items = [
			[
				DATA,
				"volume",
				"data",
				{ place: "system", disk: null, volume: VOLUME, path: null },
			],
			[
				FILES,
				"folder",
				"files",
				{ place: "system", disk: null, volume: null, path: folder() },
			],
		].map(([id, kind, key, from]) => ({
			id,
			kind,
			key,
			from,
			to: {
				place: "disk1",
				disk: "1".repeat(32),
				volume: `neod.${APP}.${id}.disk1.1`,
				path: at("disk1", id as string),
				made: true,
			},
			bytes: 4000,
			new: "a field of a later neod",
		}));
		for (const { to } of items) {
			await rig.docker.createVolume({
				name: to.volume,
				driver: "local",
				options: { type: "none", o: "bind", device: to.path },
				labels: {},
			});
			fill(rig, { [to.path]: "rows" });
			rig.made.add(to.path);
		}
		unreadable({ items, to: "disk1" });
	};

	test("keeps the app from a new move alone: stop, start and deploy work", async () => {
		await app();
		unreadable();
		expect(rig.h.service.busyByName().has(APP)).toBe(false);
		await expect(rig.moves.move(rig.request())).rejects.toThrow(
			"End the open move",
		);
		expect(await act("stop")).toBe("succeeded");
		expect(await act("up")).toBe("succeeded");
		await rig.deploy();
		expect(await states()).toEqual(RUNNING);
	});

	test("ending it deletes nothing, and lists the place the app does not use", async () => {
		await half();
		const before = rig.docker.dataTrees.places();
		const ended = await rig.moves.endOpen(rig.row());
		expect(ended).toEqual({ uses: ["system"], listed: ["disk1"] });
		expect(rig.docker.dataTrees.places()).toEqual(before);
		expect(listed()).toEqual(
			[
				[DATA, "disk1", "tried"],
				[FILES, "disk1", "tried"],
			].sort(),
		);
		expect(rig.moves.notes.unreadable()).toEqual([]);
		// and the app can be moved again, into places of its own
		expect((await rig.move())?.state).toBe("succeeded");
		expect(rig.docker.dataTrees.places()).toEqual(
			expect.arrayContaining(before),
		);
	});

	test("the app had been switched already: then the new place is the one it uses", async () => {
		await app();
		expect((await rig.move())?.state).toBe("succeeded");
		const { store } = rig.moves;
		const rows = store.rows(rig.row().id);
		// as it was before the end was written down
		for (const old of store.olds()) store.dropOld(old.id);
		for (const r of rows) store.drop(r.stackId, r.item);
		unreadable({
			items: rows.map((r) => ({
				id: r.item,
				kind: r.kind,
				key: r.key,
				from:
					r.item === DATA
						? { place: "system", disk: null, volume: VOLUME, path: null }
						: { place: "system", disk: null, volume: null, path: folder() },
				to: {
					place: r.place,
					disk: r.disk,
					volume: r.volume,
					path: r.path,
					made: true,
				},
				bytes: 1,
				new: 1,
			})),
		});
		expect(await rig.moves.endOpen(rig.row())).toEqual({
			uses: ["disk1"],
			listed: ["system"],
		});
		expect(places()).toEqual(["disk1", "disk1"]);
		expect(listed()).toEqual(
			[
				[DATA, "system", "tried"],
				[FILES, "system", "tried"],
			].sort(),
		);
		await rig.deploy();
		expect(await rig.contentOf("db", DB)).toBe("rows");
		expect(await rig.mountOf("db", DB)).toBe(
			rows.find((r) => r.item === DATA)?.volume,
		);
	});

	test("not while a job works on it, and not without an open move", async () => {
		await app();
		await expect(rig.moves.endOpen(rig.row())).rejects.toThrow("no open move");
		const { jobId } = await rig.moves.move(rig.request());
		await expect(rig.moves.endOpen(rig.row())).rejects.toThrow("being moved");
		await rig.h.jobs.ended(jobId ?? "");
	});
});

/** The app lives on disk1 alone, with nothing on the list. */
async function onDisk1(): Promise<void> {
	await app();
	expect((await rig.move())?.state).toBe("succeeded");
	const { store } = rig.moves;
	for (const old of store.olds()) {
		store.dropOld(old.id);
		if (old.volume !== null) await rig.docker.removeVolume(old.volume);
	}
}
const places = () =>
	rig.moves.store
		.rows(rig.row().id)
		.map((r) => r.place)
		.sort();
const listed = () =>
	rig.moves.store
		.olds()
		.map((o) => [o.item, o.place, o.why])
		.sort();

describe("no whole copy is ever deleted by neod", () => {
	const STEPS_AT_MOST = 120;
	/** What goes wrong at the `n`th call of the host. */
	const faults = {
		"the server is cut": { dead: true, call: true },
		"the call fails": { dead: false, call: false },
		"the answer is lost": { dead: false, call: true },
		"the disk it comes from dies": { slot: "disk1", dead: false, call: false },
		"the disk it goes to dies": { slot: "disk2", dead: false, call: false },
		"the old disk dies and the server is cut": {
			slot: "disk1",
			dead: true,
			call: true,
		},
	} as const;

	/** These also with an app that does not come up on its new place. */
	const FALLS = [
		"the server is cut",
		"the call fails",
		"the disk it comes from dies",
	];
	for (const [what, fault] of Object.entries(faults))
		for (const comesUp of FALLS.includes(what) ? [true, false] : [true])
			test(`${what}, the app ${comesUp ? "comes up" : "falls over on its new place"}`, async () => {
				let reached = 0;
				let kept = 0;
				// before the first comparison there is no whole copy, and "a cut at any point" looks at that part
				let first = 0;
				await onDisk1();
				let asked = 0;
				const free = rig.again((_, next, args) => {
					asked += 1;
					const spec = args[0] as { args?: string[] } | undefined;
					if (first === 0 && spec?.args?.includes("compare")) first = asked;
					return next();
				});
				await rig.move({ to: "disk2" }, free);
				await rig.dispose();
				expect(first).toBeGreaterThan(5);
				for (let n = first; n < STEPS_AT_MOST; n += 1) {
					await onDisk1();
					const label = `call ${n}`;
					const copies = wholeCopies(rig);
					const gone = new Promise<never>(() => {});
					let calls = 0;
					let dead = false;
					let cut: () => void = () => {};
					const isCut = new Promise<void>((r) => {
						cut = r;
					});
					const fall = async (name: string) => {
						if (comesUp || name !== "compose.up") return;
						for (const c of await rig.containers())
							if (
								c.service === "db" &&
								c.state === "running" &&
								c.mounts?.some((m) => m.volume?.includes(".disk2."))
							)
								await rig.docker.containerAction(c.id, "stop");
					};
					const server = rig.again((name, next, args) => {
						if (dead) return gone;
						return copies.watch(
							name,
							async () => {
								calls += 1;
								if (calls !== n) {
									const answer = await next();
									await fall(name);
									return answer;
								}
								if (fault.call) {
									await next().catch(() => undefined);
									await fall(name);
								}
								if ("slot" in fault) rig.disks[fault.slot].state = "missing";
								if (fault.dead) {
									dead = true;
									cut();
									return gone;
								}
								throw new Error("no answer");
							},
							args,
						);
					});
					const started = server.moves
						.move(rig.request({ to: "disk2" }))
						.then(({ jobId }) => server.h.jobs.ended(jobId ?? ""))
						.catch(() => undefined);
					await Promise.race([started, isCut]);
					dead = true;
					const over = calls < n;
					expect(await copies.lost(), label).toEqual([]);
					const next = rig.again((name, call, args) =>
						copies.watch(
							name,
							async () => {
								const answer = await call();
								await fall(name);
								return answer;
							},
							args,
						),
					);
					await next.h.jobs.startup();
					await next.moves.recover();
					await next.moves.recover();
					expect(await copies.lost(), label).toEqual([]);
					// what is away comes back: nothing is taken then either
					rig.disks.disk1.state = "ready";
					rig.disks.disk2.state = "ready";
					await next.moves.recover();
					await next.moves.recover();
					expect(await copies.lost(), label).toEqual([]);
					expect(next.moves.notes.list(), label).toEqual([]);
					expect(rig.both(), label).toBe(false);
					if (copies.whole.size > 0) kept += 1;
					await rig.dispose();
					if (over) break;
					reached = n;
				}
				expect(reached).toBeGreaterThan(first + 10);
				expect(reached).toBeLessThan(STEPS_AT_MOST - 1);
				expect(kept).toBeGreaterThan(5);
				rig = await dataRig();
			}, 240_000);

	test("a copy that was never compared goes; one that was stays on the list, when the comparison of the next one fails", async () => {
		await app();
		let compared = 0;
		const server = rig.again(async (name, next, args) => {
			const spec = args[0] as { args?: string[] } | undefined;
			if (name === "runOnce" && spec?.args?.includes("compare")) compared += 1;
			if (name === "runOnce" && compared === 2) {
				compared += 1;
				throw new Error("input/output error");
			}
			return next();
		});
		const job = await rig.move({}, server);
		expect(job?.state).toBe("failed");
		expect(job?.message).toContain("stays on its Storage tab");
		expect(await states()).toEqual(RUNNING);
		expect(listed()).toEqual([[DATA, "disk1", "unused"]]);
		expect(
			rig.docker.dataTrees.places().filter((x) => x.includes("disk1")),
		).toEqual([at("disk1", DATA)]);
	});
});

describe("the disk the data comes from dies during the switch", () => {
	for (const how of ["the job goes on", "the server is cut"] as const)
		test(`${how}: the app goes forward to the whole copy`, async () => {
			await onDisk1();
			let dead = false;
			const gone = new Promise<never>(() => {});
			let cut: () => void = () => {};
			const isCut = new Promise<void>((r) => {
				cut = r;
			});
			const server = rig.again(async (name, next) => {
				if (dead) return gone;
				if (name === "compose.up" && rig.disks.disk1.state === "ready") {
					// no container was made anew yet
					rig.disks.disk1.state = "missing";
					if (how === "the job goes on") throw new Error("no such device");
					dead = true;
					cut();
					return gone;
				}
				return next();
			});
			const moving = rig.move({ to: "disk2" }, server);
			if (how === "the server is cut") {
				await isCut;
				const next = rig.again();
				await next.h.jobs.startup();
				await next.moves.recover();
			} else expect((await moving)?.state).toBe("succeeded");
			// after a cut nobody can tell whether the app ran on its old place while the containers were replaced
			const why = how === "the server is cut" ? "tried" : "moved";
			expect(places()).toEqual(["disk2", "disk2"]);
			expect(await states()).toEqual(RUNNING);
			expect(await rig.contentOf("db", DB)).toBe("rows");
			expect(await rig.contentOf("web", "/srv/files")).toBe("pictures");
			expect(listed()).toEqual(
				[
					[DATA, "disk1", why],
					[FILES, "disk1", why],
				].sort(),
			);
			expect(rig.moves.notes.list()).toEqual([]);
		});
});

describe("a cut while the app goes back", () => {
	/** The app fell over on its new place, the copies were found equal, and the server is cut before the containers are made anew. */
	async function cutGoingBack(): Promise<void> {
		await app();
		let ups = 0;
		let dead = false;
		const gone = new Promise<never>(() => {});
		let cut: () => void = () => {};
		const isCut = new Promise<void>((r) => {
			cut = r;
		});
		const server = rig.again(async (name, next) => {
			if (dead) return gone;
			if (name === "compose.up") ups += 1;
			if (name === "compose.up" && ups === 3) {
				dead = true;
				cut();
				return gone;
			}
			const answer = await next();
			if (name === "compose.up" && ups === 2) {
				const db = (await rig.containers()).find((c) => c.service === "db");
				await rig.docker.containerAction(db?.id ?? "", "stop");
			}
			return answer;
		});
		void rig.move({}, server);
		await isCut;
		expect(rig.moves.notes.list()[0]?.phase).toBe("back");
	}

	test("Docker started the new containers and the app wrote: it stays on the new copy", async () => {
		await cutGoingBack();
		rig.h.now.value += 60_000;
		for (const c of await rig.containers())
			await rig.docker.containerAction(c.id, "start");
		rig.docker.dataTrees.set(at("disk1", DATA), {
			files: 2,
			bytes: 20,
			content: "rows and newer",
		});
		const next = rig.again();
		await next.h.jobs.startup();
		await next.moves.recover();
		expect(await rig.contentOf("db", DB)).toBe("rows and newer");
		expect(places()).toEqual(["disk1", "disk1"]);
		expect(await states()).toEqual(RUNNING);
		expect(listed()).toEqual(
			[
				[DATA, "system", "moved"],
				[FILES, "system", "moved"],
			].sort(),
		);
		expect(rig.docker.dataTrees.get(VOLUME)?.content).toBe("rows");
	});

	test("nothing ran meanwhile: it goes back, and the new copies are on the list", async () => {
		await cutGoingBack();
		const next = rig.again();
		await next.h.jobs.startup();
		await next.moves.recover();
		expect(await rig.mountOf("db", DB)).toBe(VOLUME);
		expect(await states()).toEqual(RUNNING);
		expect(places()).toEqual([]);
		expect(listed()).toEqual(
			[
				[DATA, "disk1", "unused"],
				[FILES, "disk1", "unused"],
			].sort(),
		);
	});
});

describe("an app that does not come up on its new place", () => {
	test("after a cut nobody goes back, also when the copies are equal", async () => {
		await app();
		let ups = 0;
		let dead = false;
		const gone = new Promise<never>(() => {});
		let cut: () => void = () => {};
		const isCut = new Promise<void>((r) => {
			cut = r;
		});
		const server = rig.again(async (name, next) => {
			if (dead) return gone;
			const answer = await next();
			if (name === "compose.up") ups += 1;
			if (ups < 2) return answer;
			dead = true;
			cut();
			return gone;
		});
		void rig.move({}, server);
		await isCut;
		const stopDb = async () => {
			const db = (await rig.containers()).find((c) => c.service === "db");
			await rig.docker.containerAction(db?.id ?? "", "stop");
		};
		await stopDb();
		const next = rig.again(async (name, call) => {
			const answer = await call();
			if (name === "compose.up") await stopDb();
			return answer;
		});
		await next.h.jobs.startup();
		await next.moves.recover();
		expect(places()).toEqual(["disk1", "disk1"]);
		expect(rig.said.join()).toContain("stays on its new place");
	});

	test("only what ran before is started again there", async () => {
		await app();
		const idle = (await rig.containers()).find((c) => c.service === "idle");
		await rig.docker.containerAction(idle?.id ?? "", "stop");
		let ups = 0;
		const server = rig.again(async (name, next) => {
			const answer = await next();
			if (name === "compose.up") ups += 1;
			if (name === "compose.up" && ups > 1) {
				rig.docker.dataTrees.set(at("disk1", DATA), {
					files: 1,
					bytes: 10,
					content: "newer rows",
				});
				const db = (await rig.containers()).find((c) => c.service === "db");
				await rig.docker.containerAction(db?.id ?? "", "stop");
			}
			return answer;
		});
		expect((await rig.move({}, server))?.state).toBe("failed");
		expect(places()).toEqual(["disk1", "disk1"]);
		expect((await states()).idle).not.toBe("running");
		expect((await states()).web).toBe("running");
	});
});
