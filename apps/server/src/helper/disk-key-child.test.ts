import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DATA_HEADER_INFO, decryptHeader } from "../statelock/header-backup.js";
import {
	formatRecoveryKey,
	newRecoveryKey,
	parseRecoveryKey,
	recoveryPassphrase,
} from "../statelock/recovery.js";
import { folderHeaderStore } from "../statelock/recovery-host.js";
import {
	type StandinState,
	standin,
	standinHeader,
} from "./cryptsetup-standin.js";
import {
	cryptsetupAt,
	type DiskKeyDeps,
	DiskKeyRequest,
	runDiskKeyChild,
} from "./disk-key-child.js";

// The keys of the encrypted data disks, in a temporary folder. cryptsetup is a stand-in that notes what it was given.

const VOLUME = "aaaaaaaa-1111-4222-8333-444455556666";
const OTHER = "bbbbbbbb-1111-4222-8333-444455556666";
const THIRD = "cccccccc-1111-4222-8333-444455556666";
const DEVICE = "/dev/sdb1";

let base = "";
let deps: DiskKeyDeps;
let calls: { args: string[]; stdin?: string }[] = [];
/** Exit codes by the first word, or by the word and the keyslot. */
let exit = new Map<string, number>();
/** What was in the key folder when cryptsetup ran. */
let there: string[][] = [];
let clock = 1000;
/** The shares that were asked for, and as whom. */
let asked: string[] = [];

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-diskkeys-"));
	calls = [];
	asked = [];
	exit = new Map();
	there = [];
	clock = 1000;
	deps = {
		dir: join(base, "disk-keys"),
		handoff: join(base, "run"),
		rootUid: process.getuid?.() ?? 1000,
		now: () => clock++,
		store: async (share, { uid, gid }) => {
			asked.push(`${share} ${uid}:${gid}`);
			return folderHeaderStore(
				join(base, share, "neo-disk-headers"),
				`${share}/neo-disk-headers`,
			);
		},
		cryptsetup: async (args, stdin) => {
			calls.push(stdin === undefined ? { args } : { args, stdin });
			there.push(existsSync(deps.dir) ? readdirSync(deps.dir).sort() : []);
			const slot = args[args.indexOf("--key-slot") + 1];
			return exit.get(`${args[0]} ${slot}`) ?? exit.get(args[0] ?? "") ?? 0;
		},
	};
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const at = (...path: string[]) => join(deps.dir, ...path);
const mode = (path: string) => statSync(path).mode & 0o777;
const run = (request: DiskKeyRequest) => runDiskKeyChild(request, deps);
const make = (volume = VOLUME) =>
	run({ action: "make", slot: "disk1", volume });
const recoveryText = () => readFileSync(at("recovery", "disk1"), "utf8");

/** What the shell command leaves for the child. */
async function leave(text: string): Promise<void> {
	mkdirSync(deps.handoff, { mode: 0o700, recursive: true });
	writeFileSync(join(deps.handoff, "disk1"), text, { mode: 0o600 });
}
const target = (args: string[]) =>
	args[args.indexOf("--header-backup-file") + 1] as string;
/** What cryptsetup does for `luksHeaderBackup`. */
const writeHeader = (args: string[], volume: string) =>
	writeFileSync(target(args), standinHeader({ volume, slots: {} }), {
		mode: 0o600,
	});
/** A real recovery key, by making keys for another slot. */
async function someRecoveryKey(): Promise<string> {
	await run({ action: "make", slot: "disk8", volume: OTHER });
	return readFileSync(at("recovery", "disk8"), "utf8").trim();
}

describe("making the keys", () => {
	it("writes 64 random bytes and a recovery key, both for root alone", async () => {
		expect(await make()).toEqual({ ok: true });
		const key = readFileSync(at("disk1.key"));
		expect(key).toHaveLength(64);
		expect(mode(deps.dir)).toBe(0o700);
		expect(mode(at("recovery"))).toBe(0o700);
		for (const path of [
			at("disk1.key"),
			at("disk1.volume"),
			at("recovery", "disk1"),
			at("recovery", "disk1.unseen"),
		])
			expect(mode(path), path).toBe(0o600);
		expect(parseRecoveryKey(recoveryText())).not.toBeNull();
		expect(recoveryText()).toMatch(/^([A-Z2-7]{7}-){7}[A-Z2-7]{7}\n$/);
		await run({ action: "make", slot: "disk2", volume: OTHER });
		expect(readFileSync(at("disk2.key")).equals(key)).toBe(false);
	});

	it("never answers with a key", async () => {
		const answers = [
			await make(),
			await run({ action: "volume", slot: "disk1" }),
			await run({
				action: "recovery",
				slot: "disk1",
				volume: VOLUME,
				device: DEVICE,
			}),
		];
		expect(answers).toEqual([
			{ ok: true },
			{ ok: true, volume: VOLUME },
			{ ok: true, header: false },
		]);
	});

	it("keeps the files of an earlier disk of that place", async () => {
		await make(OTHER);
		const key = readFileSync(at("disk1.key"));
		const recovery = recoveryText();
		await make();
		expect(readFileSync(at("disk1.key")).equals(key)).toBe(false);
		const old = readdirSync(at("old"));
		const kept = (kind: string) =>
			readFileSync(
				at("old", old.find((n) => n.endsWith(`.${kind}`)) ?? "none"),
			);
		expect(kept("key").equals(key)).toBe(true);
		expect(kept("recovery").toString()).toBe(recovery);
		expect(kept("volume").toString()).toBe(`${OTHER}\n`);
		expect(mode(at("old"))).toBe(0o700);
	});

	it("refuses a folder that is not root's alone, or a link", async () => {
		mkdirSync(deps.dir);
		chmodSync(deps.dir, 0o750);
		await expect(make()).rejects.toThrow();
		expect(readdirSync(deps.dir)).toEqual([]);
		rmSync(deps.dir, { recursive: true });
		mkdirSync(join(base, "elsewhere"), { mode: 0o700 });
		symlinkSync(join(base, "elsewhere"), deps.dir);
		await expect(make()).rejects.toThrow();
		expect(readdirSync(join(base, "elsewhere"))).toEqual([]);
	});

	it("takes away only the keys of that volume", async () => {
		await make();
		await run({ action: "drop", slot: "disk1", volume: OTHER });
		expect(existsSync(at("disk1.key"))).toBe(true);
		await run({ action: "drop", slot: "disk1", volume: VOLUME });
		expect(readdirSync(deps.dir)).toEqual(["recovery"]);
		expect(readdirSync(at("recovery"))).toEqual([]);
	});

	it("puts back what it moved aside when the set up is taken back", async () => {
		await make(OTHER);
		const files = () =>
			[
				"disk1.key",
				"disk1.volume",
				"recovery/disk1",
				"recovery/disk1.unseen",
			].map((name) => readFileSync(at(name)).toString("hex"));
		const before = files();
		await make();
		expect(files()).not.toEqual(before);
		await run({ action: "drop", slot: "disk1", volume: VOLUME });
		expect(files()).toEqual(before);
		expect(readdirSync(deps.dir).sort()).toEqual([
			"disk1.key",
			"disk1.volume",
			"old",
			"recovery",
		]);
		expect(readdirSync(at("old"))).toEqual([]);
		// the set up of the disk whose keys these are is another one: they are not taken back with it
		await run({ action: "drop", slot: "disk1", volume: VOLUME });
		expect(files()).toEqual(before);
	});

	it("puts back only what this set up moved, not what is older", async () => {
		await make(OTHER);
		await make(THIRD);
		await make();
		await run({ action: "drop", slot: "disk1", volume: VOLUME });
		expect(readFileSync(at("disk1.volume"), "utf8")).toBe(`${THIRD}\n`);
		expect(
			readdirSync(at("old")).filter((n) => n.endsWith(".key")),
		).toHaveLength(1);
	});

	it("puts them back also when the new ones cannot be written", async () => {
		await make(OTHER);
		const key = readFileSync(at("disk1.key"));
		// a volume id that cannot be a file's text stands in for a full disk
		await expect(
			run({ action: "make", slot: "disk1", volume: Symbol("x") as never }),
		).rejects.toThrow();
		expect(readFileSync(at("disk1.key")).equals(key)).toBe(true);
		expect(readFileSync(at("disk1.volume"), "utf8")).toBe(`${OTHER}\n`);
	});

	it("keeps with a key that its recovery key was never shown", async () => {
		await make(OTHER);
		await make();
		expect(
			readdirSync(at("old")).filter((n) => n.endsWith(".unseen")),
		).toHaveLength(1);
	});

	it("does not count keys that were not finished", async () => {
		await make();
		rmSync(at("disk1.volume"));
		expect(await run({ action: "volume", slot: "disk1" })).toEqual({
			ok: true,
			volume: null,
		});
	});
});

describe("finding the key of a disk", () => {
	const fetch = (slot: "disk1" | "disk2" = "disk1") =>
		run({ action: "fetch", slot, volume: VOLUME, device: DEVICE });
	const volumeAt = async (slot: "disk1" | "disk2") =>
		(await run({ action: "volume", slot })) as { volume: string | null };

	it("takes the one of the place when it opens the disk", async () => {
		await make();
		expect(await fetch()).toEqual({ ok: true, volume: VOLUME, moved: false });
		expect(calls.map((c) => c.args.at(-3))).toEqual([at("disk1.key")]);
		expect(calls[0]?.args).toContain("--test-passphrase");
	});

	it("finds it at another place, and among the old ones", async () => {
		await make();
		const key = readFileSync(at("disk1.key"));
		expect(await fetch("disk2")).toEqual({
			ok: true,
			volume: VOLUME,
			moved: true,
		});
		expect(readFileSync(at("disk2.key")).equals(key)).toBe(true);
		expect((await volumeAt("disk1")).volume).toBe(VOLUME);

		await make(OTHER);
		await run({ action: "make", slot: "disk2", volume: THIRD });
		expect(await fetch()).toEqual({ ok: true, volume: VOLUME, moved: true });
		expect(readFileSync(at("disk1.key")).equals(key)).toBe(true);
		// the disk that had the place still has its key, and gets the place back when this set up is refused
		await run({ action: "drop", slot: "disk1", volume: VOLUME });
		expect((await volumeAt("disk1")).volume).toBe(OTHER);
		expect(await fetch()).toMatchObject({ volume: VOLUME });
	});

	it("moves nothing for a key that does not open the disk", async () => {
		await make();
		await make(OTHER);
		exit.set("open 0", 2);
		expect(await fetch()).toEqual({ ok: true, volume: null, moved: false });
		expect((await volumeAt("disk1")).volume).toBe(OTHER);
	});

	it("says whether this system has the key of a disk at all", async () => {
		await make();
		await make(OTHER);
		const known = (volume: string) => run({ action: "known", volume });
		expect(await known(VOLUME)).toEqual({ ok: true, volume: VOLUME });
		expect(await known(THIRD)).toEqual({ ok: true, volume: null });
		expect(calls).toEqual([]);
	});

	it("does not count an old key without the id of its volume", async () => {
		await make();
		await make(OTHER);
		for (const name of readdirSync(at("old")))
			if (name.endsWith(".volume")) rmSync(at("old", name));
		expect(await fetch()).toMatchObject({ volume: null });
		expect(calls).toEqual([]);
	});
});

describe("the recovery key in keyslot 1", () => {
	const add = () =>
		run({ action: "recovery", slot: "disk1", volume: VOLUME, device: DEVICE });

	it("goes in through standard input, is proven, and is in no argument", async () => {
		await make();
		await add();
		const secret = recoveryPassphrase(
			parseRecoveryKey(recoveryText()) as Buffer,
		);
		expect(calls.map((c) => c.args[0])).toEqual([
			"luksAddKey",
			"open",
			"luksHeaderBackup",
		]);
		// `-` as the new key is what cryptsetup reads from its standard input; the key that is there goes by the path of its file
		expect(calls[0]?.args).toEqual([
			"luksAddKey",
			"--batch-mode",
			"--key-slot",
			"1",
			"--key-file",
			at("disk1.key"),
			"--pbkdf",
			"argon2id",
			"--pbkdf-memory",
			"524288",
			"--iter-time",
			"2000",
			"--",
			DEVICE,
			"-",
		]);
		expect(calls[0]?.stdin).toBe(secret);
		expect(calls[1]?.args).toContain("--test-passphrase");
		expect(calls[1]?.stdin).toBe(secret);
		const argv = calls.flatMap((c) => c.args).join(" ");
		expect(argv).not.toContain(secret);
		expect(argv).not.toContain(recoveryText().trim());
	});

	it("keeps a copy of the header once the recovery key is proven, not before", async () => {
		await make();
		exit.set("open 1", 2);
		await add();
		expect(calls.map((c) => c.args[0])).not.toContain("luksHeaderBackup");
		exit.clear();
		calls = [];
		const real = deps.cryptsetup;
		deps.cryptsetup = async (args, stdin) => {
			if (args[0] === "luksHeaderBackup") writeHeader(args, VOLUME);
			return real(args, stdin);
		};
		expect(await add()).toEqual({ ok: true, header: true });
		expect(calls.map((c) => c.args[0])).toEqual([
			"luksAddKey",
			"open",
			"luksHeaderBackup",
		]);
		expect(readFileSync(at("disk1.header")).toString("latin1")).toContain(
			VOLUME,
		);
		expect(mode(at("disk1.header"))).toBe(0o600);
		// it goes where the keys go
		await make(OTHER);
		expect(existsSync(at("disk1.header"))).toBe(false);
		expect(readdirSync(at("old")).some((n) => n.endsWith(".header"))).toBe(
			true,
		);
		await run({ action: "drop", slot: "disk1", volume: OTHER });
		expect(existsSync(at("disk1.header"))).toBe(true);
		await run({ action: "drop", slot: "disk1", volume: VOLUME });
		expect(readdirSync(deps.dir).sort()).toEqual(["old", "recovery"]);
	});

	it("keeps no copy that is not of this volume, and the disk is set up without one", async () => {
		await make();
		for (const work of [
			(args: string[]) => writeHeader(args, OTHER),
			(args: string[]) => writeFileSync(target(args), "something else"),
			() => {
				throw new Error("no room");
			},
		]) {
			const real = deps.cryptsetup;
			deps.cryptsetup = async (args, stdin) => {
				if (args[0] === "luksHeaderBackup") work(args);
				return real(args, stdin);
			};
			expect(await add()).toEqual({ ok: true, header: false });
			expect(readdirSync(deps.dir).filter((n) => /header/.test(n))).toEqual([]);
			deps.cryptsetup = real;
		}
	});

	it("fails when it does not open the disk", async () => {
		await make();
		exit.set("open 1", 2);
		expect(await add()).toEqual({ ok: false, refusal: "failed" });
	});

	it("is not added to another volume", async () => {
		await make(OTHER);
		expect(await add()).toEqual({ ok: false, refusal: "failed" });
		expect(calls).toEqual([]);
	});
});

describe("cryptsetup as it is really started", () => {
	/** The real spawn, with a program that opens and reads the keys it is given as cryptsetup does. */
	const really = (slots: Record<string, Buffer | string>) => {
		const state = join(base, "volume.json");
		writeFileSync(
			state,
			JSON.stringify({
				volume: VOLUME,
				slots: Object.fromEntries(
					Object.entries(slots).map(([n, key]) => [
						n,
						Buffer.from(key).toString("base64"),
					]),
				),
				open: [],
				log: [],
			} satisfies StandinState),
		);
		const program = join(base, "cryptsetup");
		const script = fileURLToPath(
			new URL("./cryptsetup-standin.ts", import.meta.url),
		);
		writeFileSync(
			program,
			`#!/bin/sh\nexec '${process.execPath}' '${script}' '${state}' "$@"\n`,
			{ mode: 0o755 },
		);
		deps.cryptsetup = cryptsetupAt(program);
		return () => {
			const now = JSON.parse(readFileSync(state, "utf8")) as StandinState;
			return {
				...now,
				slot: (n: number) => Buffer.from(now.slots[n] ?? "", "base64"),
			};
		};
	};

	it("hands over the recovery key so that the volume opens with it", async () => {
		await make();
		const volume = really({ 0: readFileSync(at("disk1.key")) });
		expect(
			await run({
				action: "recovery",
				slot: "disk1",
				volume: VOLUME,
				device: DEVICE,
			}),
		).toEqual({ ok: true, header: true });
		expect(volume().slot(1).toString()).toBe(
			recoveryPassphrase(parseRecoveryKey(recoveryText()) as Buffer),
		);
	});
});

describe("a disk of an earlier system", () => {
	const adopt = () =>
		run({ action: "adopt", slot: "disk1", volume: VOLUME, device: DEVICE });

	/** The volume as the other system left it: its key in keyslot 0, the recovery key in 1. */
	const theirs = async (extra: Record<string, string> = {}) => {
		const typed = await someRecoveryKey();
		const secret = recoveryPassphrase(parseRecoveryKey(typed) as Buffer);
		const path = join(base, "volume.json");
		const b64 = (text: string) => Buffer.from(text).toString("base64");
		writeFileSync(
			path,
			JSON.stringify({
				volume: VOLUME,
				slots: { 0: b64("their key"), 1: b64(secret), ...extra },
				open: [],
				log: [],
			} satisfies StandinState),
		);
		const real: DiskKeyDeps["cryptsetup"] = async (args, stdin) =>
			standin(path, args, () => Buffer.from(stdin ?? ""));
		deps.cryptsetup = real;
		const state = () => JSON.parse(readFileSync(path, "utf8")) as StandinState;
		return {
			typed,
			state,
			real,
			slots: () => Object.keys(state().slots),
			/** Whether the key file of the place, theirs, or the recovery key opens it. */
			ours: () =>
				existsSync(at("disk1.key")) &&
				Object.values(state().slots).includes(
					readFileSync(at("disk1.key")).toString("base64"),
				),
			theirs: () => state().slots[0] === b64("their key"),
			recovery: () => state().slots[1] === b64(secret),
		};
	};

	it("gets a key of this system in keyslot 0, with the recovery key", async () => {
		const v = await theirs();
		await leave(`${v.typed.toLowerCase().replaceAll("-", " ")}\n`);
		expect(await adopt()).toEqual({ ok: true, header: true });
		// the new key is in a spare keyslot and proven before the old one goes, and proven again before the spare one goes
		expect(v.state().log.filter((l) => l !== "test 1")).toEqual([
			"luksAddKey 2",
			"test 2",
			"luksKillSlot 0",
			"luksAddKey 0",
			"test 0",
			"luksKillSlot 2",
			"luksHeaderBackup",
		]);
		expect(readFileSync(at("disk1.header"))).toEqual(standinHeader(v.state()));
		expect(v.slots()).toEqual(["0", "1"]);
		expect(v.state().slots[0]).toBe(
			readFileSync(at("disk1.key")).toString("base64"),
		);
		expect(recoveryText().trim()).toBe(v.typed);
		expect(existsSync(at("recovery", "disk1.unseen"))).toBe(false);
	});

	it("puts its key into any free spare keyslot", async () => {
		const v = await theirs({ 2: "c29tZWJvZHk=" });
		await leave(v.typed);
		expect(await adopt()).toEqual({ ok: true, header: true });
		expect(v.slots()).toEqual(["0", "1", "2"]);
		expect(v.state().slots[2]).toBe("c29tZWJvZHk=");
	});

	it("is looked into read only, with the recovery key, before anything changes", async () => {
		const v = await theirs();
		await leave(v.typed);
		const look = () =>
			run({ action: "try", slot: "disk1", volume: VOLUME, device: DEVICE });
		expect(await look()).toEqual({ ok: true });
		expect(v.state().open).toEqual([
			{ name: "neo-disk1", slot: "1", readOnly: true },
		]);
		expect(v.slots()).toEqual(["0", "1"]);
		expect(existsSync(at("disk1.key"))).toBe(false);
		// the key is still there for the step that follows
		expect(await adopt()).toEqual({ ok: true, header: true });
		expect(readdirSync(deps.handoff)).toEqual([]);
		await leave(formatRecoveryKey(newRecoveryKey()));
		expect(await look()).toEqual({ ok: false, refusal: "wrong-key" });
		expect(readdirSync(deps.handoff)).toEqual([]);
		expect(await look()).toEqual({ ok: false, refusal: "no-key" });
	});

	it("that is somebody else's and has no keyslot 1 is not opened by the recovery key either", async () => {
		const v = await theirs();
		const state = v.state();
		delete state.slots[1];
		writeFileSync(join(base, "volume.json"), JSON.stringify(state));
		await leave(v.typed);
		expect(
			await run({
				action: "try",
				slot: "disk1",
				volume: VOLUME,
				device: DEVICE,
			}),
		).toEqual({ ok: false, refusal: "wrong-key" });
		expect(v.state().open).toEqual([]);
	});

	describe("finished after a cut", () => {
		const finish = () =>
			run({ action: "finish", slot: "disk1", volume: VOLUME, device: DEVICE });
		/** The key of this system in those keyslots, somebody's in the others. */
		const half = async (ours: number[], other: Record<string, string> = {}) => {
			await make();
			const key = readFileSync(at("disk1.key")).toString("base64");
			const v = await theirs(other);
			const state = v.state();
			for (const n of ours) state.slots[n] = key;
			writeFileSync(join(base, "volume.json"), JSON.stringify(state));
			return v;
		};

		it("empties the spare keyslots that hold this system's key and no other, and copies the header", async () => {
			const v = await half([0, 2, 4], { 3: "c29tZWJvZHk=" });
			// a copy from before the spare ones went does not do
			writeFileSync(at("disk1.header"), standinHeader(v.state()), {
				mode: 0o600,
			});
			expect(await finish()).toEqual({ ok: true, header: true });
			expect(v.slots()).toEqual(["0", "1", "3"]);
			expect(readFileSync(at("disk1.header"))).toEqual(
				standinHeader(v.state()),
			);
			// again: there is nothing left to do
			const before = v.state().log.length;
			expect(await finish()).toEqual({ ok: true, header: true });
			expect(v.state().log.slice(before)).toEqual([
				"test 0",
				"test 2",
				"test 3",
				"test 4",
			]);
		});

		it("touches no keyslot while keyslot 0 does not open with this system's key", async () => {
			const v = await half([2]);
			const before = v.state().slots;
			expect(await finish()).toEqual({ ok: false, refusal: "failed" });
			expect(v.state().slots).toEqual(before);
			expect(existsSync(at("disk1.header"))).toBe(false);
		});

		it("says when there is still no copy of the header", async () => {
			await half([0]);
			const real = deps.cryptsetup;
			deps.cryptsetup = async (args, stdin) =>
				args[0] === "luksHeaderBackup" ? 1 : real(args, stdin);
			expect(await finish()).toEqual({ ok: true, header: false });
			expect(
				await run({ action: "has-header", slot: "disk1", volume: VOLUME }),
			).toEqual({ ok: true, header: false });
		});
	});

	/** What happens to the n-th call of cryptsetup, and whether it did its work first. */
	const mishaps = [
		{ how: "cut", worked: false },
		{ how: "cut", worked: true },
		{ how: "error", worked: false },
		{ how: "error", worked: true },
		// it says it did it
		{ how: "nothing", worked: false },
	];
	it.each(mishaps)(
		"always leaves two proven keys, and carries on afterwards ($how, work done: $worked)",
		async ({ how, worked }) => {
			let reached = 0;
			for (let n = 1; n < 20; n += 1) {
				rmSync(deps.dir, { recursive: true, force: true });
				const v = await theirs();
				rmSync(deps.dir, { recursive: true, force: true });
				let call = 0;
				deps.cryptsetup = async (args, stdin) => {
					call += 1;
					if (call !== n) return v.real(args, stdin);
					if (worked) await v.real(args, stdin);
					if (how === "cut") throw new Error("the power went");
					return how === "nothing" ? 0 : 1;
				};
				await leave(v.typed);
				const answer = await adopt().catch(() => null);
				if (call < n) break;
				reached = n;
				const what = `call ${n}: ${v.state().log.at(-1)}`;
				expect(v.recovery(), what).toBe(true);
				expect(v.theirs() || v.ours(), what).toBe(true);
				// it says yes only when a start of the system opens the disk
				if (answer?.ok)
					expect(v.state().slots[0], what).toBe(
						readFileSync(at("disk1.key")).toString("base64"),
					);
				// a key file the disk does not take is not left at the place by an error neod sees
				if (how === "error" && !answer?.ok && !v.ours())
					expect(existsSync(at("disk1.volume")), what).toBe(false);

				deps.cryptsetup = v.real;
				await leave(v.typed);
				expect(await adopt(), what).toEqual({ ok: true, header: true });
				expect(v.ours() && !v.theirs() && v.recovery(), what).toBe(true);
			}
			expect(reached).toBeGreaterThan(6);
		},
	);

	it("lets go of the copies of the header with the old keyslots", async () => {
		const v = await theirs();
		await make();
		writeFileSync(at("disk1.header"), standinHeader(v.state()), {
			mode: 0o600,
		});
		await run({ action: "make", slot: "disk2", volume: OTHER });
		writeFileSync(at("disk2.header"), "another disk's", { mode: 0o600 });
		await leave(v.typed);
		expect(await adopt()).toEqual({ ok: true, header: true });
		// the set of before is kept, but not the header that would bring the other system's key back
		expect(
			readdirSync(at("old"))
				.map((n) => n.split(".")[1])
				.sort(),
		).toEqual(["key", "recovery", "unseen", "volume"]);
		expect(existsSync(at("disk2.header"))).toBe(true);
	});

	it("leaves the keys of the disk that had the place when the new key is not taken", async () => {
		const v = await theirs();
		await make(OTHER);
		const key = readFileSync(at("disk1.key"));
		deps.cryptsetup = async (args, stdin) =>
			args[0] === "luksAddKey" ? 1 : v.real(args, stdin);
		await leave(v.typed);
		expect(await adopt()).toEqual({ ok: false, refusal: "failed" });
		expect(readFileSync(at("disk1.key")).equals(key)).toBe(true);
		expect(readFileSync(at("disk1.volume"), "utf8")).toBe(`${OTHER}\n`);
		expect(v.slots()).toEqual(["0", "1"]);
	});

	it("never takes away a key file the disk has, whatever was answered", async () => {
		const v = await theirs();
		deps.cryptsetup = async (args, stdin) => {
			const code = await v.real(args, stdin);
			return args[0] === "luksAddKey" ? 1 : code;
		};
		await leave(v.typed);
		expect(await adopt()).toEqual({ ok: false, refusal: "half" });
		expect(v.ours() && v.recovery()).toBe(true);
	});

	it("says so when the old key cannot be taken off, and keeps the new one", async () => {
		const v = await theirs();
		deps.cryptsetup = async (args, stdin) =>
			args[0] === "luksKillSlot" ? 1 : v.real(args, stdin);
		await leave(v.typed);
		expect(await adopt()).toEqual({ ok: false, refusal: "half" });
		expect(v.ours() && v.theirs()).toBe(true);
	});

	it("takes the recovery key it was left away at once, right or wrong", async () => {
		await leave(await someRecoveryKey());
		exit.set("open 1", 2);
		expect(await adopt()).toEqual({ ok: false, refusal: "wrong-key" });
		expect(readdirSync(deps.handoff)).toEqual([]);
		expect(calls).toHaveLength(1);
		expect(existsSync(at("disk1.key"))).toBe(false);
	});

	it("is left as it is without a recovery key, or with a mistyped one", async () => {
		expect(await adopt()).toEqual({ ok: false, refusal: "no-key" });
		const typed = await someRecoveryKey();
		await leave(typed.replace(/^./, (c) => (c === "A" ? "B" : "A")));
		expect(await adopt()).toEqual({ ok: false, refusal: "not-a-key" });
		expect(calls).toEqual([]);
	});

	it("does not read a recovery key somebody else could have left", async () => {
		await leave(await someRecoveryKey());
		chmodSync(join(deps.handoff, "disk1"), 0o644);
		expect(await adopt()).toEqual({ ok: false, refusal: "no-key" });
	});
});

describe("the copy of the header on the backup share", () => {
	const share = () => join(base, "nas", "neo-disk-headers");
	const copy = (over: object = {}) =>
		run({
			action: "copy-header",
			slot: "disk1",
			volume: VOLUME,
			share: "nas",
			uid: 995,
			gid: 994,
			...over,
		} as DiskKeyRequest);
	const header = standinHeader({ volume: VOLUME, slots: { 0: "eA==" } });
	const ready = async () => {
		await make();
		writeFileSync(at("disk1.header"), header, { mode: 0o600 });
	};

	it("is encrypted with the disk's own recovery key, and the older ones of the disk go", async () => {
		await ready();
		mkdirSync(share(), { recursive: true });
		const others = [
			`neo-disk-header-${OTHER}-20260101-000000.bin.enc`,
			"neo-luks-header-20260101-000000.bin.enc",
		];
		for (const name of others) writeFileSync(join(share(), name), "x");
		expect(await copy()).toEqual({ ok: true, older: false });
		clock += 5000;
		expect(await copy()).toEqual({ ok: true, older: false });
		expect(asked).toEqual(["nas 995:994", "nas 995:994"]);
		const mine = readdirSync(share()).filter((n) => !others.includes(n));
		expect(mine).toHaveLength(1);
		expect(readdirSync(share())).toHaveLength(3);
		const file = readFileSync(join(share(), mine[0] ?? ""));
		expect(file.includes(Buffer.from(VOLUME))).toBe(false);
		expect(
			decryptHeader(
				file,
				parseRecoveryKey(recoveryText()) as Buffer,
				DATA_HEADER_INFO,
			),
		).toEqual(header);
	});

	it("is refused without a header of that very disk, or when the share does not take it", async () => {
		const no = { ok: false, refusal: "no-header" };
		await make();
		expect(await copy()).toEqual(no);
		writeFileSync(
			at("disk1.header"),
			standinHeader({ volume: OTHER, slots: {} }),
			{ mode: 0o600 },
		);
		expect(await copy()).toEqual(no);
		expect(await copy({ volume: OTHER })).toEqual(no);
		expect(asked).toEqual([]);
		writeFileSync(at("disk1.header"), header, { mode: 0o600 });
		deps.store = async () => {
			throw new Error("the share nas is not mounted");
		};
		expect(await copy()).toEqual({ ok: false, refusal: "not-copied" });
	});

	it("is there although an older one could not be removed, and that is said", async () => {
		await ready();
		expect(await copy()).toEqual({ ok: true, older: false });
		clock += 5000;
		const real = deps.store;
		deps.store = async (share, owner) => ({
			...(await real(share, owner)),
			remove: async () => {
				throw new Error("read only");
			},
		});
		expect(await copy()).toEqual({ ok: true, older: true });
		expect(readdirSync(share())).toHaveLength(2);
	});
});

describe("a recovery key that was left and not used", () => {
	it("goes with its call, or later when its command was killed", async () => {
		const there = () => readdirSync(deps.handoff).sort();
		const typed = formatRecoveryKey(newRecoveryKey());
		await leave(typed);
		writeFileSync(join(deps.handoff, "disk2"), typed, { mode: 0o600 });
		// a command may be waiting for the helper that starts right now
		deps.now = () => Date.now();
		await run({ action: "clear", slot: null });
		expect(there()).toEqual(["disk1", "disk2"]);
		await run({ action: "clear", slot: "disk1" });
		expect(there()).toEqual(["disk2"]);
		deps.now = () => Date.now() + 60 * 60_000;
		await run({ action: "clear", slot: null });
		expect(there()).toEqual([]);
	});
});

describe("what it can be asked", () => {
	it("is a slot, an id and a device name", () => {
		const ok = {
			action: "adopt",
			slot: "disk1",
			volume: VOLUME,
			device: DEVICE,
		};
		expect(DiskKeyRequest.safeParse(ok).success).toBe(true);
		for (const bad of [
			{ ...ok, slot: "../disk1" },
			{ ...ok, volume: "x" },
			{ ...ok, device: "/dev/../etc/passwd" },
			{ ...ok, device: "/etc/passwd" },
			{ ...ok, key: "x" },
		])
			expect(DiskKeyRequest.safeParse(bad).success).toBe(false);
	});
});
