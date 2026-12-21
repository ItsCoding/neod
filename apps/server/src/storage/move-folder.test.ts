import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunOnceSpec } from "@neo/host";
import type { NasMount, NasPanel } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { createMoveDeps } from "./move-deps.js";
import {
	clearJournal,
	type EndInfo,
	type FolderEnd,
	fingerprint,
	fsReader,
	type MoveDeps,
	MoveFailed,
	MoveRefused,
	type MoveRun,
	moveKey,
	oldNameOf,
	planMove,
	putBack,
	readNasPanels,
	readOld,
	recordOld,
	runMove,
	type SampleItem,
	samePlace,
	sampleOf,
	setAside,
	suggestPanel,
	type TreeReader,
	writeNasPanel,
} from "./move-folder.js";
import { playMove } from "./move-mock.js";

// ---- planning, with ends that are only described ----

const share = (path: string): FolderEnd => ({
	kind: "share",
	path,
	owner: "neo",
	share: "nas",
});
const info = (over: Partial<EndInfo> = {}): EndInfo => ({
	files: 10,
	bytes: 1000,
	special: 0,
	dev: "1",
	empty: false,
	...over,
});

function fakeDeps(o: {
	from?: EndInfo | null;
	to?: EndInfo | null;
	free?: number;
	fromDev?: string;
	toDev?: string;
	resume?: boolean;
}): MoveDeps {
	return {
		info: async (end) =>
			end.path.includes("/old")
				? o.from === undefined
					? info()
					: o.from
				: o.to === undefined
					? null
					: o.to,
		space: async (end) => ({
			freeBytes: o.free ?? 1_000_000,
			dev: end.path.includes("/old") ? (o.fromDev ?? "1") : (o.toDev ?? "1"),
		}),
		resumable: async () => o.resume ?? false,
	};
}

const from = share("/mnt/neo/nas/old/iCloud");
const to = share("/mnt/neo/nas/new/iCloud");
const refused = async (promise: Promise<unknown>) =>
	promise.then(
		() => null,
		(error: unknown) => (error instanceof MoveRefused ? error.reason : error),
	);

describe("planMove", () => {
	it("describes a move: counts, room, and a rename when both are on one file system", async () => {
		const plan = await planMove({ from, to, deps: fakeDeps({}) });
		expect(plan).toMatchObject({
			files: 10,
			bytes: 1000,
			sameFs: true,
			resume: false,
		});
		const other = await planMove({ from, to, deps: fakeDeps({ toDev: "2" }) });
		expect(other.sameFs).toBe(false);
	});

	it("is a rename only inside one mount, whatever the file system ids say", async () => {
		// two shares of one NAS volume can show one device id: they are still two mounts, and a rename across them is EXDEV
		const other: FolderEnd = {
			...share("/mnt/neo/private/new/iCloud"),
			share: "private",
		};
		const across = await planMove({ from, to: other, deps: fakeDeps({}) });
		expect(across.sameFs).toBe(false);
		expect(across.freeBytes).toBeGreaterThan(0);
		const home = (path: string): FolderEnd => ({
			kind: "home",
			path,
			owner: "login",
		});
		const local = (path: string): FolderEnd => ({
			kind: "local",
			path,
			owner: "neo",
		});
		// the same dev for a home folder and a share, or a share and a local folder: copy
		const mixed = await planMove({
			from: home("/home/user/old/iCloud"),
			to: { ...share("/mnt/neo/nas/new/iCloud"), owner: "login" },
			deps: fakeDeps({}),
		});
		expect(mixed.sameFs).toBe(false);
		const toLocal = await planMove({
			from,
			to: local("/srv/data/new/iCloud"),
			deps: fakeDeps({}),
		});
		expect(toLocal.sameFs).toBe(false);
		// one share, the home folder, and the local folders of one file system are renames
		const inHome = await planMove({
			from: home("/home/user/old/iCloud"),
			to: home("/home/user/new/iCloud"),
			deps: fakeDeps({}),
		});
		expect(inHome.sameFs).toBe(true);
		const inLocal = await planMove({
			from: local("/srv/data/old/iCloud"),
			to: local("/srv/data/new/iCloud"),
			deps: fakeDeps({}),
		});
		expect(inLocal.sameFs).toBe(true);
		// a share end without a share name is never trusted to be the same share
		const unnamed = (path: string): FolderEnd => ({
			kind: "share",
			path,
			owner: "neo",
			share: null,
		});
		const nameless = await planMove({
			from: unnamed("/mnt/neo/nas/old/iCloud"),
			to: unnamed("/mnt/neo/nas/new/iCloud"),
			deps: fakeDeps({}),
		});
		expect(nameless.sameFs).toBe(false);
		// and a rename that failed with EXDEV is planned as a copy
		const noRename = await planMove({
			from,
			to,
			deps: fakeDeps({}),
			noRename: true,
		});
		expect(noRename.sameFs).toBe(false);
	});

	it("is a copy, never a rename, between a folder of the login user and one of neod's", async () => {
		const login: FolderEnd = { ...to, owner: "login" };
		const mixed = await planMove({ from, to: login, deps: fakeDeps({}) });
		expect(mixed.sameFs).toBe(false);
		const same = await planMove({
			from: { ...from, owner: "login" },
			to: login,
			deps: fakeDeps({}),
		});
		expect(same.sameFs).toBe(true);
	});

	it("refuses overlapping folders, whatever their case, and paths that are not plain", async () => {
		expect(
			await refused(
				planMove({
					from,
					to: share("/mnt/neo/nas/old/iCloud/inside"),
					deps: fakeDeps({}),
				}),
			),
		).toBe("overlap");
		expect(
			await refused(
				planMove({ from, to: share("/mnt/neo/nas/OLD"), deps: fakeDeps({}) }),
			),
		).toBe("overlap");
		expect(
			await refused(planMove({ from, to: from, deps: fakeDeps({}) })),
		).toBe("overlap");
		expect(
			await refused(
				planMove({ from, to: share("/mnt/neo/nas/../x"), deps: fakeDeps({}) }),
			),
		).toBe("bad_path");
		expect(
			await refused(
				planMove({ from: share("relative"), to, deps: fakeDeps({}) }),
			),
		).toBe("bad_path");
	});

	it("refuses a source that is missing or holds a link", async () => {
		expect(
			await refused(planMove({ from, to, deps: fakeDeps({ from: null }) })),
		).toBe("source_missing");
		expect(
			await refused(
				planMove({ from, to, deps: fakeDeps({ from: info({ special: 2 }) }) }),
			),
		).toBe("source_links");
	});

	it("refuses a target that holds something, unless a stopped move of these two folders left it", async () => {
		const full = info({ empty: false });
		expect(
			await refused(planMove({ from, to, deps: fakeDeps({ to: full }) })),
		).toBe("target_not_empty");
		const plan = await planMove({
			from,
			to,
			deps: fakeDeps({ to: full, resume: true }),
		});
		expect(plan.resume).toBe(true);
		// a resumed move is a copy: the target is not empty, so never one rename
		expect(plan.sameFs).toBe(false);
		const empty = await planMove({
			from,
			to,
			deps: fakeDeps({ to: info({ empty: true, files: 0, bytes: 0 }) }),
		});
		expect(empty.sameFs).toBe(true);
	});

	it("needs the bytes and 5 % of room for a copy, none for a rename", async () => {
		const copy = { toDev: "2" };
		expect(
			await refused(
				planMove({ from, to, deps: fakeDeps({ ...copy, free: 1049 }) }),
			),
		).toBe("no_room");
		expect(
			(await planMove({ from, to, deps: fakeDeps({ ...copy, free: 1050 }) }))
				.freeBytes,
		).toBe(1050);
		expect(
			(await planMove({ from, to, deps: fakeDeps({ free: 1 }) })).sameFs,
		).toBe(true);
	});

	it("is a copy when the folders only share `/` or a shallow place, and when only parts of the folder move", async () => {
		const shallow = await planMove({
			from: { kind: "local", path: "/srv/old", owner: "neo" },
			to: { kind: "local", path: "/srv/new", owner: "neo" },
			deps: fakeDeps({}),
		});
		expect(shallow.sameFs).toBe(false);
		const parts = await planMove({
			from,
			to,
			deps: fakeDeps({}),
			pieces: [{ src: "Drive", dst: "" }],
		});
		expect(parts.sameFs).toBe(false);
	});

	it("says the share is not reachable when the target's disk cannot be looked at", async () => {
		const deps = {
			...fakeDeps({}),
			space: async () => Promise.reject(new Error("gone")),
		} satisfies MoveDeps;
		expect(await refused(planMove({ from, to, deps }))).toBe("unavailable");
	});
});

// ---- the real thing, over folders in a temp directory, with the mock worker playing the container ----

let base: string;
let calls: RunOnceSpec[];
const at = (...parts: string[]) => join(base, ...parts);
const put = (path: string, data: string) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, data);
};
const tree = (root: string): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const name of readdirSync(root, { recursive: true }) as string[]) {
		try {
			out[name] = readFileSync(join(root, name), "utf8");
		} catch {
			// a folder
		}
	}
	return out;
};

function run(
	over: Partial<MoveRun> = {},
	hook?: (spec: RunOnceSpec) => void,
): MoveRun {
	return {
		docker: {
			runOnce: async (spec) => {
				calls.push(spec);
				hook?.(spec);
				const job = spec.mounts.find((m) => m.target === "/job")
					?.source as string;
				const input = JSON.parse(readFileSync(join(job, "input.json"), "utf8"));
				rmSync(join(job, "input.json"));
				return { code: await playMove(spec, input) };
			},
		},
		image: "sha256:test",
		journalRoot: at("journals"),
		who: null,
		neoUser: "1000:1000",
		labels: { "dev.neo.icloud": "1" },
		name: "neo-move-test",
		signal: new AbortController().signal,
		today: () => "20261221",
		...over,
	};
}
const end = (path: string): FolderEnd => ({
	kind: "share",
	path,
	owner: "neo",
	share: "nas",
});
const planOf = (a: string, b: string) =>
	planMove({
		from: end(a),
		to: end(b),
		deps: createMoveDeps({ journalRoot: at("journals") }),
	});

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-move-")));
	calls = [];
	mkdirSync(at("journals"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("runMove", () => {
	it("copies every file, checks the target against the source and leaves the source as it was", async () => {
		put(at("a/x/one.txt"), "one");
		put(at("a/two.txt"), "two");
		mkdirSync(at("a/empty"));
		mkdirSync(at("b"));
		const plan = await planOf(at("a"), at("b"));
		// both are in one folder: a rename would be possible, and this test is about the copy
		await runMove({ ...plan, sameFs: false }, run());
		expect(tree(at("b"))).toEqual({ "x/one.txt": "one", "two.txt": "two" });
		expect(existsSync(at("b/empty"))).toBe(true);
		expect(tree(at("a"))).toEqual({ "x/one.txt": "one", "two.txt": "two" });
		const copy = calls[0] as RunOnceSpec;
		expect(copy.network).toBe("none");
		expect(copy.mounts.find((m) => m.target === "/from")).toMatchObject({
			source: at("a"),
			readOnly: true,
		});
		expect(copy.mounts.find((m) => m.target === "/to")).toMatchObject({
			source: at("b"),
			readOnly: false,
		});
		expect(copy.user).toBe("1000:1000");
		expect(copy.groupAdd).toBeUndefined();
		expect(copy.confined).toBeDefined();
	});

	it("runs as the login user, with the group that shares the journal folder, when a folder is theirs", async () => {
		put(at("a/one.txt"), "one");
		mkdirSync(at("b"));
		const plan = await planOf(at("a"), at("b"));
		await runMove(
			{ ...plan, sameFs: false },
			run({ who: { user: "1001:1002", groupAdd: [process.getgid?.() ?? 1] } }),
		);
		expect(calls[0]).toMatchObject({
			user: "1001:1002",
			groupAdd: [String(process.getgid?.() ?? 1)],
		});
	});

	it("is one rename on one file system, and the old folder is gone by it", async () => {
		put(at("space/old/iCloud/one.txt"), "one");
		mkdirSync(at("space/new"), { recursive: true });
		const plan = await planOf(at("space/old/iCloud"), at("space/new/iCloud"));
		expect(plan.sameFs).toBe(true);
		await runMove(plan, run());
		expect(calls).toHaveLength(1);
		expect(calls[0]?.mounts.find((m) => m.target === "/space")).toMatchObject({
			source: at("space"),
			readOnly: false,
		});
		expect(tree(at("space/new/iCloud"))).toEqual({ "one.txt": "one" });
		expect(existsSync(at("space/old/iCloud"))).toBe(false);
	});

	it("goes on where it was after a stop: no file is copied twice and the check passes", async () => {
		for (let n = 0; n < 6; n += 1) put(at(`a/f${n}.txt`), `data ${n}`);
		mkdirSync(at("b"));
		const plan = { ...(await planOf(at("a"), at("b"))), sameFs: false };
		const stop = new AbortController();
		let seen = 0;
		const first = run({
			signal: stop.signal,
			onProgress: (p) => {
				if (p.phase !== "copy") return;
				seen += 1;
				if (seen === 3) stop.abort();
			},
		});
		await expect(runMove(plan, first)).rejects.toMatchObject({
			code: "stopped",
		});
		const journal = join(
			at("journals"),
			moveKey(plan.from, plan.to),
			"journal.jsonl",
		);
		const before = readFileSync(journal, "utf8").trim().split("\n");
		expect(before.length).toBeGreaterThanOrEqual(3);
		expect(before.length).toBeLessThan(6);
		// the target is not empty now, and the plan knows why
		const again = { ...(await planOf(at("a"), at("b"))), sameFs: false };
		expect(again.resume).toBe(true);
		await runMove(again, run());
		const after = readFileSync(journal, "utf8").trim().split("\n");
		const names = after.map((line) => JSON.parse(line).p as string);
		expect(new Set(names).size).toBe(6);
		expect(names).toHaveLength(6);
		expect(Object.keys(tree(at("b"))).sort()).toEqual(
			[0, 1, 2, 3, 4, 5].map((n) => `f${n}.txt`),
		);
		await clearJournal(at("journals"), plan.from, plan.to);
		expect(existsSync(join(at("journals"), moveKey(plan.from, plan.to)))).toBe(
			false,
		);
	});

	it("copies a file that was added to the source while the folder was copied, then checks the whole", async () => {
		for (let n = 0; n < 3; n += 1) put(at(`a/f${n}.txt`), `data ${n}`);
		mkdirSync(at("b"));
		const plan = { ...(await planOf(at("a"), at("b"))), sameFs: false };
		let seen = 0;
		await runMove(
			plan,
			run({
				onProgress: (p) => {
					seen += 1;
					if (p.phase === "copy" && seen === 2)
						put(at("a/new/late.txt"), "late");
				},
			}),
		);
		expect(tree(at("b"))["new/late.txt"]).toBe("late");
		expect(Object.keys(tree(at("b")))).toHaveLength(4);
	});

	it("stops without calling it done when the source keeps changing, or loses a file", async () => {
		for (let n = 0; n < 3; n += 1) put(at(`a/f${n}.txt`), `data ${n}`);
		mkdirSync(at("b"));
		const plan = { ...(await planOf(at("a"), at("b"))), sameFs: false };
		let more = 0;
		await expect(
			runMove(
				plan,
				run({
					onProgress: (p) => {
						if (p.phase !== "copy") return;
						more += 1;
						put(at(`a/more${more}.txt`), "m");
					},
				}),
			),
		).rejects.toMatchObject({ code: "source_changed" });
		rmSync(at("b"), { recursive: true });
		rmSync(at(`journals/${moveKey(plan.from, plan.to)}`), { recursive: true });
		mkdirSync(at("b"));
		const plan2 = { ...(await planOf(at("a"), at("b"))), sameFs: false };
		let once = false;
		await expect(
			runMove(
				plan2,
				run({
					onProgress: (p) => {
						if (p.phase === "copy" && !once) {
							once = true;
							rmSync(at("a/f0.txt"), { force: true });
						}
					},
				}),
			),
		).rejects.toMatchObject({ code: "source_changed" });
	});

	it("stops before the first file when the folder holds a link, and says nothing about its name", async () => {
		put(at("a/one.txt"), "one");
		symlinkSync(at("a/one.txt"), at("a/secret-link-name"));
		mkdirSync(at("b"));
		const plan = {
			from: end(at("a")),
			to: end(at("b")),
			sameFs: false,
			files: 1,
			bytes: 3,
			freeBytes: 1e9,
			pieces: [{ src: "", dst: "" }],
			transforms: [],
			resume: false,
		};
		const failure = await runMove(plan, run()).catch((e: unknown) => e);
		expect(failure).toBeInstanceOf(MoveFailed);
		expect((failure as MoveFailed).code).toBe("source_links");
		expect((failure as MoveFailed).message).not.toContain("secret-link-name");
		expect(readdirSync(at("b"))).toEqual([]);
	});

	it("never overwrites what is in the target and was not put there by this move", async () => {
		put(at("a/one.txt"), "one");
		put(at("b/mine.txt"), "mine");
		const plan = {
			from: end(at("a")),
			to: end(at("b")),
			sameFs: false,
			files: 1,
			bytes: 3,
			freeBytes: 1e9,
			pieces: [{ src: "", dst: "" }],
			transforms: [],
			resume: false,
		};
		await expect(runMove(plan, run())).rejects.toMatchObject({
			code: "target_not_empty",
		});
		expect(tree(at("b"))).toEqual({ "mine.txt": "mine" });
	});

	it("moves parts of a folder to places in the target, with the lists cut in two", async () => {
		put(at("legacy/.neo-account"), '"abc"');
		put(at("legacy/Drive/d.txt"), "d");
		put(at("legacy/Photos/p.jpg"), "p");
		put(
			at("legacy/.neo/files.json"),
			JSON.stringify({ "Drive/d.txt": 1, "Photos/p.jpg": 2 }),
		);
		mkdirSync(at("drive"));
		const plan = await planMove({
			from: end(at("legacy")),
			to: end(at("drive")),
			deps: createMoveDeps({ journalRoot: at("journals") }),
			pieces: [{ src: "Drive", dst: "" }],
			transforms: [
				{ kind: "marker", from: ".neo-account", to: ".neo/account" },
				{
					kind: "split-keys",
					from: ".neo/files.json",
					to: ".neo/files.json",
					keep: "drive",
				},
			],
		});
		await runMove(plan, run());
		const found = tree(at("drive"));
		expect(found["d.txt"]).toBe("d");
		expect(found[".neo/account"]).toBe('"abc"');
		expect(JSON.parse(found[".neo/files.json"] as string)).toEqual({
			"Drive/d.txt": 1,
		});
		expect(found["p.jpg"]).toBeUndefined();
	});
});

describe("setAside and putBack", () => {
	it("renames the old folder beside itself as _old-<date>-<name>, and keeps it", async () => {
		put(at("parent/iCloud/one.txt"), "one");
		const done = await setAside(end(at("parent/iCloud")), run());
		expect(done.oldName).toBe("_old-20261221-iCloud");
		expect(done.oldPath).toBe(at("parent/_old-20261221-iCloud"));
		expect(tree(at("parent/_old-20261221-iCloud"))).toEqual({
			"one.txt": "one",
		});
		expect(existsSync(at("parent/iCloud"))).toBe(false);
		expect(calls[0]?.mounts.find((m) => m.target === "/parent")).toMatchObject({
			source: at("parent"),
			readOnly: false,
		});
		expect(oldNameOf("x", "20261221")).toBe("_old-20261221-x");
		// the job folder of the rename is not left behind
		expect(readdirSync(at("journals"))).toEqual([]);
	});

	it("takes the next name when the name is taken, and never renames over a folder", async () => {
		put(at("parent/iCloud/one.txt"), "one");
		put(at("parent/_old-20261221-iCloud/earlier.txt"), "earlier");
		const done = await setAside(end(at("parent/iCloud")), run());
		expect(done.oldName).toBe("_old-20261221-iCloud-2");
		expect(tree(at("parent/_old-20261221-iCloud"))).toEqual({
			"earlier.txt": "earlier",
		});
	});

	it("puts an old folder back under its name", async () => {
		put(at("parent/_old-20261221-iCloud/one.txt"), "one");
		const back = await putBack(
			at("parent/_old-20261221-iCloud"),
			"iCloud",
			{ path: at("parent/_old-20261221-iCloud") },
			run(),
		);
		expect(back).toEqual({ name: "iCloud" });
		expect(tree(at("parent/iCloud"))).toEqual({ "one.txt": "one" });
		expect(calls[0]).toBeDefined();
	});

	it("never numbers the name it puts back: something in the way stops it and nothing moves", async () => {
		put(at("parent/_old-20261221-iCloud/one.txt"), "one");
		put(at("parent/iCloud/mine.txt"), "mine");
		await expect(
			putBack(
				at("parent/_old-20261221-iCloud"),
				"iCloud",
				{ path: at("parent/_old-20261221-iCloud") },
				run(),
			),
		).rejects.toMatchObject({ code: "name_taken" });
		expect(tree(at("parent/iCloud"))).toEqual({ "mine.txt": "mine" });
		expect(tree(at("parent/_old-20261221-iCloud"))).toEqual({
			"one.txt": "one",
		});
		expect(existsSync(at("parent/iCloud-2"))).toBe(false);
	});

	it("takes away a folder with nothing in it that is in the way (Docker makes one for a bind whose folder is missing)", async () => {
		put(at("parent/_old-20261221-iCloud/one.txt"), "one");
		mkdirSync(at("parent/iCloud"));
		await putBack(
			at("parent/_old-20261221-iCloud"),
			"iCloud",
			{ path: at("parent/_old-20261221-iCloud") },
			run(),
		);
		expect(tree(at("parent/iCloud"))).toEqual({ "one.txt": "one" });
	});

	it("refuses when the old folder is not there", async () => {
		await expect(
			setAside(end(at("parent/nothing")), run()),
		).rejects.toMatchObject({ code: "source_missing" });
	});
});

// ---- "already moved on the NAS" ----

const sample = (n: number): TreeReader => ({
	async *files() {
		for (let i = 0; i < n; i += 1)
			yield { rel: `d${i % 50}/f${i}.bin`, size: 100 + (i % 7) };
	},
	sha256: async (path) => `sha-of-${path.split("/").slice(-2).join("/")}`,
});
const fp = (reader: TreeReader, path = "/p") =>
	fingerprint(path, {
		reader,
		signal: new AbortController().signal,
		now: () => 1,
	});

describe("fingerprint and samePlace", () => {
	it("checks every file up to 2,000 and 1,000 chosen by a stable hash plus the 20 largest above that", async () => {
		const small = await fp(sample(2000));
		expect(small.sample).toHaveLength(2000);
		const big = await fp(sample(5000));
		expect(big.files).toBe(5000);
		expect(big.sample.length).toBeGreaterThanOrEqual(1000);
		expect(big.sample.length).toBeLessThanOrEqual(1020);
		const largest = Math.max(...big.sample.map((s) => s.size));
		expect(largest).toBe(106);
		// stable: the same files give the same sample, wherever they lie
		const again = await fp(sample(5000), "/elsewhere");
		expect(again.sample.map((s) => s.rel)).toEqual(
			big.sample.map((s) => s.rel),
		);
		expect(sampleOf([{ rel: "a", size: 1 }])).toEqual([{ rel: "a", size: 1 }]);
	});

	it("says the same place is the same", async () => {
		const a = await fp(sample(300));
		const b = await fp(sample(300), "/new");
		expect(samePlace(a, b)).toEqual({ ok: true, problems: [] });
	});

	const withSample = async (
		change: (s: SampleItem[]) => SampleItem[],
		files?: number,
		bytes?: number,
	) => {
		const a = await fp(sample(300));
		const b = await fp(sample(300), "/new");
		return samePlace(a, {
			...b,
			sample: change(b.sample),
			files: files ?? b.files,
			bytes: bytes ?? b.bytes,
		});
	};

	it("fails on a missing file, a changed size, a changed checksum and a different count", async () => {
		expect((await withSample((s) => s.slice(1))).problems.join()).toMatch(
			/missing/,
		);
		expect(
			(
				await withSample((s) =>
					s.map((x, i) => (i === 0 ? { ...x, size: x.size + 1 } : x)),
				)
			).problems.join(),
		).toMatch(/another size/);
		expect(
			(
				await withSample((s) =>
					s.map((x, i) => (i === 0 ? { ...x, sha256: "zz" } : x)),
				)
			).problems.join(),
		).toMatch(/differ/);
		expect((await withSample((s) => s, 299)).ok).toBe(false);
		expect((await withSample((s) => s, undefined, 1)).ok).toBe(false);
		// the problems are counts, never a name
		expect((await withSample((s) => s.slice(1))).problems.join()).not.toMatch(
			/\.bin/,
		);
	});

	it("needs a repository to pass its check at the new place", async () => {
		const before = { ...(await fp(sample(3))), resticCheck: "passed" as const };
		const after = await fp(sample(3), "/new");
		expect(samePlace(before, { ...after, resticCheck: "passed" }).ok).toBe(
			true,
		);
		expect(samePlace(before, { ...after, resticCheck: "failed" }).ok).toBe(
			false,
		);
		expect(samePlace(before, { ...after, resticCheck: null }).ok).toBe(false);
		expect(samePlace({ ...before, resticCheck: null }, after).ok).toBe(true);
	});

	it("reads a folder on this host without following links, and takes a checksum of a file", async () => {
		put(at("t/one.txt"), "one");
		put(at("t/sub/two.txt"), "twotwo");
		symlinkSync(at("t/one.txt"), at("t/link"));
		const print = await fingerprint(at("t"), {
			reader: fsReader,
			signal: new AbortController().signal,
		});
		expect(print.files).toBe(2);
		expect(print.bytes).toBe(9);
		expect(print.sample.map((s) => s.rel)).toEqual(["one.txt", "sub/two.txt"]);
		expect(print.sample[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
	});
});

// ---- the panel rule ----

const mount = (name: string, server: string): NasMount =>
	({
		spec: { name, server, export: "/volume1/x", version: "3", readOnly: false },
		purposes: [],
		status: {},
	}) as unknown as NasMount;
const GB = 1_000_000_000;
const plan = (
	bytes: number,
	kinds: [FolderEnd["kind"], FolderEnd["kind"]] = ["share", "share"],
) => ({
	from: { kind: kinds[0], path: "/a", owner: "neo" as const },
	to: { kind: kinds[1], path: "/b", owner: "neo" as const },
	bytes,
});

describe("suggestPanel", () => {
	const panels = (kind: NasPanel) => ({ "192.168.1.5": kind });
	const nas = (name: string) => mount(name, "192.168.1.5");

	it("suggests it over 5 GB on one share of a NAS marked as having a panel, not at 4 GB", () => {
		const o = {
			fromShare: nas("nas"),
			toShare: nas("nas"),
			panels: panels("ugreen"),
		};
		expect(suggestPanel(plan(4 * GB), o)).toBe(false);
		expect(suggestPanel(plan(6 * GB), o)).toBe(true);
		expect(suggestPanel(plan(5 * GB), o)).toBe(false);
	});

	it("suggests it for 1 GB across shares", () => {
		const o = {
			fromShare: nas("nas"),
			toShare: nas("private"),
			panels: panels("synology"),
		};
		expect(suggestPanel(plan(1 * GB), o)).toBe(true);
		expect(
			suggestPanel(plan(1 * GB), { ...o, panels: panels("other-panel") }),
		).toBe(true);
	});

	it("never for an unmarked or `none` server, a different server, a home folder or a local end", () => {
		const big = plan(60 * GB);
		const ok = { fromShare: nas("nas"), toShare: nas("private") };
		expect(suggestPanel(big, { ...ok, panels: {} })).toBe(false);
		expect(suggestPanel(big, { ...ok, panels: panels("none") })).toBe(false);
		expect(
			suggestPanel(big, {
				...ok,
				toShare: mount("private", "192.168.1.9"),
				panels: panels("ugreen"),
			}),
		).toBe(false);
		expect(
			suggestPanel(plan(60 * GB, ["share", "home"]), {
				...ok,
				panels: panels("ugreen"),
			}),
		).toBe(false);
		expect(
			suggestPanel(plan(60 * GB, ["local", "share"]), {
				...ok,
				panels: panels("ugreen"),
			}),
		).toBe(false);
		expect(
			suggestPanel(big, {
				fromShare: null,
				toShare: nas("x"),
				panels: panels("ugreen"),
			}),
		).toBe(false);
	});
});

describe("the settings rows", () => {
	let db: Db;
	beforeEach(() => {
		db = openDb(":memory:");
		runMigrations(db);
	});

	it("keeps what the owner said about a NAS, by server name, and refuses what is not a server", () => {
		expect(readNasPanels(db)).toEqual({});
		writeNasPanel(db, "192.168.1.5", "ugreen", 1);
		writeNasPanel(db, "Nas.Example.com", "none", 2);
		expect(readNasPanels(db)).toEqual({
			"192.168.1.5": "ugreen",
			"nas.example.com": "none",
		});
		writeNasPanel(db, "192.168.1.5", "synology", 3);
		expect(readNasPanels(db)["192.168.1.5"]).toBe("synology");
		expect(() => writeNasPanel(db, "not a server!", "ugreen", 4)).toThrow(
			/NAS/,
		);
		expect(() =>
			writeNasPanel(db, "192.168.1.5", "bogus" as NasPanel, 4),
		).toThrow();
	});

	it("lists the old folders that were kept, once each", () => {
		recordOld(db, {
			path: "/mnt/neo/nas/_old-20261221-x",
			at: 1,
			by: "icloud",
		});
		recordOld(db, {
			path: "/mnt/neo/nas/_old-20261221-x",
			at: 2,
			by: "icloud",
		});
		recordOld(db, { path: "/home/user/_old-20261221-y", at: 3, by: "icloud" });
		expect(readOld(db).map((e) => e.path)).toEqual([
			"/mnt/neo/nas/_old-20261221-x",
			"/home/user/_old-20261221-y",
		]);
	});
});
