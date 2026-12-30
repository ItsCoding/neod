import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { stackDataId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { createStackDataDeleteJob } from "../../jobs/kinds/stack-data-delete.js";
import type { JobImpl } from "../../jobs/service.js";
import { composeProjectOf } from "../layout.js";
import { inlineInput, opId, waitFor } from "../test-support.js";
import { APP, APP_COMPOSE, type DataRig, dataRig, fill } from "./rig.js";
import { StackData } from "./service.js";

// neod makes the volumes of the data it has placed and looks at them itself. What Compose does with a volume depends on labels of others,
// and Docker makes a plain, empty volume for a name it does not know: the app would run, and its data would be somewhere else.

const DATA = stackDataId("volume", "data");
const FILES = stackDataId("folder", "files");
const DB = "/var/lib/postgresql/data";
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
		sizes: async () => ({}),
		system: async () => null,
	});
	rig.h.jobs.register(createStackDataDeleteJob(() => data) as JobImpl<unknown>);
	mkdirSync(folder(), { recursive: true });
	writeFileSync(join(folder(), "a.txt"), "a");
	if (opts.place !== "disk1")
		fill(rig, { [`${APP}_data`]: "rows", [folder()]: "pictures" });
	else fill(rig, { [at(DATA)]: "rows", [at(FILES)]: "pictures" });
}
const rowOf = (item: string) =>
	rig.moves.store.rows(rig.row().id).find((r) => r.item === item);
const volume = async (name = "") =>
	(await rig.docker.volumes()).find((v) => v.name === name);
const act = async (action: string) => {
	const { jobId } = await rig.h.service.action({
		name: APP,
		action,
		opId: opId(),
	} as never);
	await rig.h.jobs.ended(jobId);
	return rig.h.jobs.get(jobId);
};
const holds = async () => {
	expect(await rig.contentOf("db", DB)).toBe("rows");
	expect(await rig.contentOf("web", "/srv/files")).toBe("pictures");
	for (const item of [DATA, FILES]) {
		const row = rowOf(item);
		const v = await volume(row?.volume ?? "");
		expect(v?.options.device ?? null).toBe(row?.path);
	}
};
const deleteOlds = async () => {
	for (const old of rig.moves.store.olds()) {
		const { jobId } = await data.deleteCopy(old.id);
		await rig.h.jobs.ended(jobId ?? "");
		expect(rig.h.jobs.get(jobId ?? "")?.state).toBe("succeeded");
	}
};

describe("a move", () => {
	test("to the disk, back, and to the disk a second time, the old copy deleted each time: the app has its data every time", async () => {
		await app();
		for (const to of ["disk1", "system", "disk1", "disk2", "disk1"] as const) {
			expect((await rig.move({ to }))?.state, to).toBe("succeeded");
			await holds();
			await deleteOlds();
			await holds();
		}
	});

	test("of a volume an older Compose made, without the hash of its definition", async () => {
		await app({ deploy: false });
		await rig.docker.removeVolume(`${APP}_data`).catch(() => {});
		await rig.docker.createVolume({
			name: `${APP}_data`,
			driver: "local",
			options: {},
			labels: {
				"com.docker.compose.project": APP,
				"com.docker.compose.volume": "data",
				"com.docker.compose.version": "2.20.0",
			},
		});
		await rig.deploy();
		fill(rig, { [`${APP}_data`]: "rows", [folder()]: "pictures" });
		expect((await rig.move())?.state).toBe("succeeded");
		await holds();
	});

	test("the new volumes are neod's own work: right before Compose sees their name, with the labels it looks for and no hash", async () => {
		await app();
		let seen: unknown[] = [];
		const server = rig.again(async (name, next) => {
			if (name === "compose.up" && seen.length === 0)
				seen = (await rig.docker.volumes()).filter((v) =>
					v.name.includes(".disk1."),
				);
			return next();
		});
		expect((await rig.move({}, server))?.state).toBe("succeeded");
		expect(seen).toHaveLength(2);
		for (const item of [DATA, FILES]) {
			const row = rowOf(item);
			expect(seen).toContainEqual(
				expect.objectContaining({
					name: row?.volume,
					options: { type: "none", o: "bind", device: row?.path },
					labels: {
						"com.docker.compose.project": APP,
						"com.docker.compose.volume":
							item === DATA ? "data" : `neod-data-${FILES.slice(-8)}`,
					},
				}),
			);
		}
	});

	test("a volume of that name that leads somewhere else: nothing starts on it, and the app goes back", async () => {
		await app();
		const started: string[] = [];
		const server = rig.again(async (name, next) => {
			const answer = await next();
			if (name === "compose.up")
				for (const c of await rig.containers()) {
					if (c.service !== "db") continue;
					// somebody pruned it and Docker made a plain one, in the moment of the switch
					const m = c.mounts?.find((x) => x.target === DB);
					if (!m?.volume?.includes(".disk1.")) continue;
					if (c.startedAt !== null) started.push(m.volume);
					const v = await volume(m.volume);
					if (v?.options.device) {
						await rig.docker.containerAction(c.id, "remove");
						const others = (await rig.containers()).filter((x) =>
							x.mounts?.some((y) => y.volume === v.name),
						);
						for (const x of others)
							await rig.docker.containerAction(x.id, "remove");
						await rig.docker.removeVolume(v.name);
						await rig.docker.createVolume({
							name: v.name,
							driver: "local",
							options: {},
							labels: v.labels,
						});
					}
				}
			return answer;
		});
		const job = await rig.move({}, server);
		expect(job?.state).toBe("failed");
		expect(started).toEqual([]);
		expect(await rig.mountOf("db", DB)).toBe(`${APP}_data`);
		expect(await rig.contentOf("db", DB)).toBe("rows");
		expect(rig.moves.notes.list()).toEqual([]);
	});
});

describe("a cut after the app ran on its new place, and its volume is not there any more", () => {
	const NEWER = "rows and newer";

	/** The server is cut at the first look at Docker after the app came up and wrote; then somebody prunes the containers and the volume. */
	async function pruned(): Promise<string> {
		await app();
		let up = false;
		let dead = false;
		let cut: () => void = () => {};
		const isCut = new Promise<void>((r) => {
			cut = r;
		});
		const server = rig.again(async (name, next) => {
			if (dead) return new Promise(() => {});
			const answer = await next();
			if (name !== "compose.up") return answer;
			const db = (await rig.containers()).find((c) => c.service === "db");
			up =
				db?.state === "running" &&
				(await rig.mountOf("db", DB))?.includes(".disk1.") === true;
			if (!up) return answer;
			dead = true;
			cut();
			return new Promise(() => {});
		});
		void rig.move({}, server);
		await isCut;
		rig.docker.dataTrees.set(at(DATA), {
			files: 2,
			bytes: 20,
			content: NEWER,
		});
		const name = (await rig.mountOf("db", DB)) ?? "";
		for (const c of await rig.containers())
			await rig.docker.containerAction(c.id, "remove");
		await rig.docker.removeVolume(name);
		return name;
	}
	const settle = async () => {
		const next = rig.again();
		await next.h.jobs.startup();
		await next.moves.recover();
		return next;
	};

	test("it is made again for the folder on the disk, and the app has what it wrote last", async () => {
		await pruned();
		await settle();
		expect(rig.moves.notes.list()).toEqual([]);
		expect(await rig.contentOf("db", DB)).toBe(NEWER);
		expect(rowOf(DATA)?.path).toBe(at(DATA));
		expect(rig.docker.dataTrees.get(`${APP}_data`)?.content).toBe("rows");
	});

	test("ended by the owner while nothing else tells the place: the new one, for the app may have run there", async () => {
		await pruned();
		const { override } = rig.h.service.layoutOf(rig.row());
		rmSync(override);
		const next = rig.again();
		await next.h.jobs.startup();
		expect((await next.moves.endOpen(rig.row())).uses).toEqual(["disk1"]);
		expect(rowOf(DATA)?.path).toBe(at(DATA));
		expect(readFileSync(override, "utf8")).toContain(rowOf(DATA)?.volume);
		// its containers are gone, so nobody knows for certain
		expect(rig.moves.store.olds().map((o) => [o.place, o.why, o.ran])).toEqual([
			["system", "tried", null],
			["system", "tried", null],
		]);
		await rig.deploy();
		expect(await rig.contentOf("db", DB)).toBe(NEWER);
	});

	test("Docker made a plain one of that name and the app runs on it: it is stopped, and no older copy is taken for the newest", async () => {
		const name = await pruned();
		await rig.docker.createVolume({
			name,
			driver: "local",
			options: {},
			labels: {},
		});
		await rig.docker.compose.up(
			composeProjectOf(APP, rig.h.service.layoutOf(rig.row())),
			{
				pull: "never",
				build: false,
				wait: false,
				waitTimeoutS: 1,
				onLine: () => {},
			},
		);
		expect((await rig.containers()).some((c) => c.state === "running")).toBe(
			true,
		);
		await settle();
		expect(
			(await rig.containers()).filter((c) => c.state === "running"),
		).toEqual([]);
		expect(rig.moves.notes.list()).toHaveLength(1);
		expect(rig.docker.dataTrees.get(at(DATA))?.content).toBe(NEWER);
		expect(rig.docker.dataTrees.get(`${APP}_data`)?.content).toBe("rows");
		for (const old of rig.moves.store.olds())
			expect(old.why).not.toBe("unused");
		expect(rig.errors.length).toBeGreaterThan(0);

		// ended all the same after some tries: no word that it ran on the new copy, for it did not
		const all = rig.moves.notes.list();
		await rig.again().moves.endOpen(rig.row());
		expect(rig.moves.store.olds().map((o) => o.ran)).toEqual([null, null]);
		for (const old of rig.moves.store.olds()) rig.moves.store.dropOld(old.id);
		for (const note of all) rig.moves.notes.put(note);

		// the way on that the sentence names
		for (const c of await rig.containers())
			await rig.docker.containerAction(c.id, "remove");
		await rig.docker.removeVolume(name);
		await settle();
		expect(rig.moves.notes.list()).toEqual([]);
		expect(await rig.contentOf("db", DB)).toBe(NEWER);
		expect((await volume(name))?.options.device).toBe(at(DATA));
	});

	test("the owner ends the move while neod looks for open ones: only one of them works on it", async () => {
		await pruned();
		let looked = false;
		const next = rig.again(async (name, go) => {
			if (/containers$/.test(name) && !looked) {
				looked = true;
				await next.moves.recover();
			}
			return go();
		});
		await next.h.jobs.startup();
		await next.moves.endOpen(rig.row());
		expect(looked).toBe(true);
		expect(rig.said.join()).not.toContain("was cut off");
		expect(rig.moves.notes.list()).toEqual([]);
		expect(rig.moves.store.olds().map((o) => o.why)).toEqual([
			"tried",
			"tried",
		]);
		await next.moves.recover();
		expect(rig.moves.notes.list()).toEqual([]);
	});

	test("another volume of that name stays there: after the last try nobody says that neod goes on by itself", async () => {
		const name = await pruned();
		await rig.docker.createVolume({
			name,
			driver: "local",
			options: {},
			labels: {},
		});
		const next = rig.again();
		await next.h.jobs.startup();
		for (let i = 0; i < 5; i += 1) await next.moves.recover();
		expect(rig.moves.notes.list()).toEqual([]);
		const last = rig.said.at(-1) ?? "";
		expect(last).toContain("was ended");
		expect(last).toContain(name);
		expect(last).not.toMatch(/by itself|tries again/);
		expect(last).toContain(`Then deploy ${APP}`);
	});

	test("back on the system disk one volume is gone and the other has what the app wrote: that one is not called unused", async () => {
		await app({ place: "disk1" });
		let dead = false;
		let cut: () => void = () => {};
		const isCut = new Promise<void>((r) => {
			cut = r;
		});
		const old = rowOf(DATA)?.volume ?? "";
		const server = rig.again(async (name, next) => {
			if (dead) return new Promise(() => {});
			const answer = await next();
			const on = await rig.mountOf("db", DB);
			const db = (await rig.containers()).find((c) => c.service === "db");
			if (name !== "compose.up" || on === old || db?.state !== "running")
				return answer;
			dead = true;
			cut();
			return new Promise(() => {});
		});
		void rig.move({ to: "system" }, server);
		await isCut;
		const db = (await rig.mountOf("db", DB)) ?? "";
		const files = (await rig.mountOf("web", "/srv/files")) ?? "";
		rig.docker.dataTrees.set(files, { files: 2, bytes: 20, content: NEWER });
		for (const c of await rig.containers())
			await rig.docker.containerAction(c.id, "remove");
		await rig.docker.removeVolume(db);
		await settle();
		expect(await rig.contentOf("db", DB)).toBe("rows");
		expect(rig.docker.dataTrees.get(files)?.content).toBe(NEWER);
		expect(rig.moves.store.olds().find((o) => o.volume === files)?.why).toBe(
			"tried",
		);
	});
});

describe("a new app with the name of a deleted one whose data was kept on the disk", () => {
	const OWN = "driver_opts: { type: tmpfs, device: tmpfs, o: size=10m }";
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
	};

	for (const place of ["system", "disk1"] as const)
		for (const own of [false, true])
			test(`made on ${place}, its volume ${own ? "with driver_opts" : "plain"}: it gets a volume of its own, and the kept one stays`, async () => {
				await app({ place: "disk1" });
				rig.h.service.dataOfDeleted = (gone, o) => data.appDeleted(gone, o);
				const kept = rowOf(DATA)?.volume ?? "";
				const dir = rig.h.service.layoutOf(rig.row()).projectDir;
				await remove(false);
				renameSync(dir, `${dir}-before`);
				await rig.h.service.create(
					inlineInput(APP, {
						compose: own
							? APP_COMPOSE.replace(
									"  data: {}\n",
									`  data:\n    labels: { team: a }\n    ${OWN}\n`,
								)
							: APP_COMPOSE,
					}),
				);
				rig.moves.store.setPlace(rig.row().id, place);
				await rig.deploy(undefined, true);

				const name = (await rig.mountOf("db", DB)) ?? "";
				expect(name).not.toBe(kept);
				const made = await volume(name);
				expect(made?.labels).toMatchObject({
					"com.docker.compose.project": APP,
					"com.docker.compose.volume": "data",
					...(own ? { team: "a" } : {}),
				});
				if (own || place === "system") expect(name).toBe(`${APP}_data`);
				if (own)
					expect(made?.options).toEqual({
						type: "tmpfs",
						device: "tmpfs",
						o: "size=10m",
					});
				// the next start finds the same one
				expect((await act("up"))?.state).toBe("succeeded");
				expect(await rig.mountOf("db", DB)).toBe(name);

				await remove(true);
				expect(await volume(name)).toBeUndefined();
				expect((await volume(kept))?.options.device).toBe(at(DATA));
				expect(rig.docker.dataTrees.get(at(DATA))?.content).toBe("rows");
				expect(rig.moves.store.olds().some((o) => o.volume === kept)).toBe(
					true,
				);
			});
});

test("a volume an older Compose made, given another name in the file: the new one is the app's, as the file says; of another driver it is refused", async () => {
	const named = (name: string, more = "") =>
		`services:\n  idle:\n    image: busybox:1.36\n    volumes:\n      - extra:/extra\nvolumes:\n  extra:\n    name: ${name}\n${more}    driver_opts: { type: tmpfs, device: tmpfs, o: "x=$$1" }\n`;
	rig = await dataRig({ compose: named("shop_more"), deploy: false });
	await rig.docker.createVolume({
		name: "shop_extra",
		driver: "local",
		options: {},
		labels: {
			"com.docker.compose.project": APP,
			"com.docker.compose.volume": "extra",
		},
	});
	await rig.deploy(undefined, true);
	expect(await volume("shop_more")).toMatchObject({
		labels: { "com.docker.compose.project": APP },
		options: { o: "x=$1" },
	});

	const now = await rig.h.service.composeGet(APP);
	await rig.h.service.composeSave({
		name: APP,
		text: named("shop_far", "    driver: far\n"),
		baseSha256: now.sha256,
		opId: opId(),
	} as never);
	await expect(rig.deploy(undefined, true)).rejects.toThrow(
		"Compose would take for shop_far",
	);
	expect(await volume("shop_far")).toBeUndefined();
});

describe("a deploy and a start of an app with data on the disk", () => {
	test("a new app whose name an earlier one had, with that one's volume still there", async () => {
		rig = await dataRig({ place: "disk1", deploy: false });
		await rig.docker.createVolume({
			name: `${APP}_older`,
			driver: "local",
			options: {},
			labels: {
				"com.docker.compose.project": APP,
				"com.docker.compose.volume": "data",
			},
		});
		await rig.deploy();
		expect((await volume(rowOf(DATA)?.volume ?? ""))?.options.device).toBe(
			at(DATA),
		);
	});

	test("a volume the file names later, beside one of that key without a hash", async () => {
		await app({ place: "disk1" });
		await rig.docker.createVolume({
			name: `${APP}_extra`,
			driver: "local",
			options: {},
			labels: {
				"com.docker.compose.project": APP,
				"com.docker.compose.volume": "extra",
				"com.docker.compose.version": "2.20.0",
			},
		});
		// the name is another one now, so that is no data of this app
		const now = await rig.h.service.composeGet(APP);
		await rig.h.service.composeSave({
			name: APP,
			text: APP_COMPOSE.replace(
				"    image: busybox:1.36\n",
				"    image: busybox:1.36\n    volumes:\n      - extra:/extra\n",
			).replace("  data: {}\n", "  data: {}\n  extra:\n    name: shop_more\n"),
			baseSha256: now.sha256,
			opId: opId(),
		} as never);
		await rig.deploy();
		const extra = stackDataId("volume", "extra");
		expect((await volume(rowOf(extra)?.volume ?? ""))?.options.device).toBe(
			at(extra),
		);
		await holds();
	});

	for (const how of ["start", "deploy"] as const)
		test(`the volumes were pruned while it was down, ${how}: neod makes them again, on the same folders`, async () => {
			await app({ place: "disk1" });
			await act("down");
			for (const item of [DATA, FILES])
				await rig.docker.removeVolume(rowOf(item)?.volume ?? "");
			// what is left of an earlier time has the labels, and no hash
			await rig.docker.createVolume({
				name: `${APP}_older`,
				driver: "local",
				options: {},
				labels: {
					"com.docker.compose.project": APP,
					"com.docker.compose.volume": "data",
				},
			});
			if (how === "start") expect((await act("up"))?.state).toBe("succeeded");
			else await rig.deploy();
			await holds();
		});

	for (const how of ["start", "deploy"] as const)
		test(`another volume has the name, ${how}: refused, and nothing runs`, async () => {
			await app({ place: "disk1" });
			await act("down");
			const name = rowOf(DATA)?.volume ?? "";
			await rig.docker.removeVolume(name);
			await rig.docker.createVolume({
				name,
				driver: "local",
				options: {},
				labels: {},
			});
			if (how === "start") {
				const job = await act("up");
				expect(job?.state).toBe("failed");
				expect(job?.message).toContain(name);
			} else await expect(rig.deploy()).rejects.toThrow(name);
			expect(await rig.containers()).toEqual([]);
			// the volume is left as it is: neod does not know what is in it
			expect((await volume(name))?.options).toEqual({});
		});

	for (const how of ["start", "deploy"] as const)
		test(`moved back to the system disk, and its volume is gone, ${how}: refused, never an empty one`, async () => {
			await app();
			await rig.move();
			await rig.move({ to: "system" });
			await act("down");
			const name = rowOf(DATA)?.volume ?? "";
			expect(name).not.toBe("");
			await rig.docker.removeVolume(name);
			if (how === "start") {
				const job = await act("up");
				expect(job?.state).toBe("failed");
				expect(job?.message).toContain("Restore");
			} else await expect(rig.deploy()).rejects.toThrow("Restore");
			expect(await volume(name)).toBeUndefined();
			expect(await rig.containers()).toEqual([]);
		});
});

describe("before a copy is offered for deletion", () => {
	test("the place in use is shown to be the one with the data", async () => {
		await app();
		await rig.move();
		const old = rig.moves.store.olds().find((o) => o.item === DATA);
		expect((await data.view(APP)).old.map((o) => o.held)).toEqual([null, null]);
		// the app runs on something else than its rows say
		await act("down");
		const name = rowOf(DATA)?.volume ?? "";
		await rig.docker.removeVolume(name);
		await rig.docker.createVolume({
			name,
			driver: "local",
			options: {},
			labels: {},
		});
		expect(
			(await data.view(APP)).old.find((o) => o.name === "data")?.held,
		).toContain("cannot show");
		await expect(data.deleteCopy(old?.id ?? "")).rejects.toThrow("cannot show");
		await rig.docker.removeVolume(name);
		await expect(data.deleteCopy(old?.id ?? "")).rejects.toThrow("cannot show");
		// put right by the next start
		expect((await act("up"))?.state).toBe("succeeded");
		await holds();
		await deleteOlds();
	});

	test("not while the disk with the data in use is away", async () => {
		await app();
		await rig.move();
		rig.disks.disk1.state = "missing";
		const old = rig.moves.store.olds().find((o) => o.item === DATA);
		await expect(data.deleteCopy(old?.id ?? "")).rejects.toThrow("cannot show");
		expect(rig.docker.dataTrees.get(`${APP}_data`)?.content).toBe("rows");
	});
});
