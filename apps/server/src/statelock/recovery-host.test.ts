import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { generateKeyFile, loadKeyFile } from "../secrets/keyfile.js";
import { unwrapWithRecovery } from "../secrets/recovery.js";
import { headerPendingPath } from "./header-list.js";
import {
	folderHeaderStore,
	headerFolderOf,
	readFromServer,
	realRecoveryDeps,
	reencryptRunning,
	shareMounted,
} from "./recovery-host.js";

let base: string;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-recovery-host-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

test("the header folder is a sibling of the repository, at the top of the share", () => {
	expect(headerFolderOf("backups", "/mnt/neo")).toBe(
		"/mnt/neo/backups/neo-luks-header",
	);
});

test("the folder store writes through a temp name, lists only files, and removes", async () => {
	const dir = join(base, "share", "neo-luks-header");
	const store = folderHeaderStore(dir, "backups/neo-luks-header");
	await store.write(
		"neo-luks-header-20261127-090503.bin.enc",
		Buffer.from("abc"),
	);
	expect(readdirSync(dir)).toEqual(["neo-luks-header-20261127-090503.bin.enc"]);
	expect(
		statSync(join(dir, "neo-luks-header-20261127-090503.bin.enc")).mode & 0o777,
	).toBe(0o600);
	mkdirSync(join(dir, "sub"));
	expect(await store.list()).toEqual([
		expect.objectContaining({
			name: "neo-luks-header-20261127-090503.bin.enc",
			size: 3,
		}),
	]);
	await store.remove("neo-luks-header-20261127-090503.bin.enc");
	expect(await store.list()).toEqual([]);
	// a folder that is not there yet lists as empty (no share set up is a different answer: headerStore() is null)
	expect(await folderHeaderStore(join(base, "nope"), "x").list()).toEqual([]);
});

test("the store works as neod's user, only on a mounted share, and flushes what it writes", async () => {
	const dir = join(base, "share", "neo-luks-header");
	mkdirSync(join(base, "share"));
	const ran: string[] = [];
	let mounted = true;
	const store = folderHeaderStore(dir, "nas/neo-luks-header", {
		runAs: async (fn) => {
			ran.push("as-neo");
			return fn();
		},
		mounted: async () => mounted,
	});
	await store.write(
		"neo-luks-header-20261127-090503.bin.enc",
		Buffer.from("abc"),
	);
	expect(await store.read("neo-luks-header-20261127-090503.bin.enc")).toEqual(
		Buffer.from("abc"),
	);
	expect((await store.list()).map((e) => e.name)).toEqual([
		"neo-luks-header-20261127-090503.bin.enc",
	]);
	await store.remove("neo-luks-header-20261127-090503.bin.enc");
	// every operation ran with neo's identity (root squash on the NAS would make root nobody)
	expect(ran).toHaveLength(4);
	expect(readdirSync(dir)).toEqual([]);
	// a share that is not mounted is an empty folder of the volume: nothing is written there, listed or read
	mounted = false;
	const before = readdirSync(join(base, "share"));
	for (const op of [
		() =>
			store.write("neo-luks-header-20261127-090504.bin.enc", Buffer.from("x")),
		() => store.list(),
		() => store.read("neo-luks-header-20261127-090503.bin.enc"),
		() => store.remove("neo-luks-header-20261127-090503.bin.enc"),
	])
		await expect(op()).rejects.toThrow(/nas is not mounted/);
	expect(readdirSync(join(base, "share"))).toEqual(before);
	expect(readdirSync(dir)).toEqual([]);
});

test("the owed-backup marker is a world-readable file next to neod's database, set and cleared by the CLI", async () => {
	const dbPath = join(base, "neo.db");
	const deps = realRecoveryDeps({
		recoveryDir: join(base, "recovery"),
		dbPath,
		keyPath: join(base, "secret.key"),
		readLine: async () => "",
		now: () => Date.UTC(2026, 10, 27, 9, 5, 3),
	});
	await deps.headerPending?.set();
	expect(headerPendingPath(dbPath)).toBe(join(base, "header-backup.pending"));
	expect(readFileSync(headerPendingPath(dbPath), "utf8")).toBe(
		"2026-11-27T09:05:03.000Z\n",
	);
	expect(statSync(headerPendingPath(dbPath)).mode & 0o777).toBe(0o644);
	await deps.headerPending?.clear();
	expect(() => statSync(headerPendingPath(dbPath))).toThrow();
	// clearing what is not there is fine
	await deps.headerPending?.clear();
});

test("the recovery material is not read from a folder or a file that others can read, or from a link", async () => {
	const recoveryDir = join(base, "recovery");
	mkdirSync(recoveryDir, { mode: 0o700 });
	const file = join(recoveryDir, "recovery-key");
	writeFileSync(file, "KEYKEYK-KEYKEYK\n", { mode: 0o600 });
	const deps = () =>
		realRecoveryDeps({
			recoveryDir,
			dbPath: join(base, "missing.db"),
			keyPath: join(base, "secret.key"),
			readLine: async () => "",
		});
	expect((await deps().material()).recoveryKey).toBe("KEYKEYK-KEYKEYK");
	// a file others can read
	chmodSync(file, 0o640);
	await expect(deps().material()).rejects.toThrow(
		/recovery\/recovery-key.*readable|not private/,
	);
	chmodSync(file, 0o600);
	// a folder others can enter
	chmodSync(recoveryDir, 0o755);
	await expect(deps().material()).rejects.toThrow(/not private/);
	chmodSync(recoveryDir, 0o700);
	// a link, even to a private file
	rmSync(file);
	writeFileSync(join(base, "elsewhere"), "KEYKEYK-KEYKEYK\n", { mode: 0o600 });
	symlinkSync(join(base, "elsewhere"), file);
	await expect(deps().material()).rejects.toThrow(/not private/);
	// no folder at all (a host that was not converted) is simply no material
	rmSync(recoveryDir, { recursive: true });
	expect((await deps().material()).recoveryKey).toBeNull();
});

test("a share counts as mounted only when mountinfo lists it as a network file system", async () => {
	const info = [
		"1 0 8:1 / / rw - ext4 /dev/sda1 rw",
		"2 1 0:40 / /mnt/neo/nas rw - nfs 192.168.1.20:/volume1/neo rw",
		"3 1 0:41 / /mnt/neo/usb rw - ext4 /dev/sdb1 rw",
	].join("\n");
	const reading = async () => info;
	const seen = async () => undefined;
	expect(await shareMounted("/mnt/neo/nas", reading, seen)).toBe(true);
	expect(await shareMounted("/mnt/neo/usb", reading, seen)).toBe(false);
	expect(await shareMounted("/mnt/neo/gone", reading, seen)).toBe(false);
});

test("an automounted share that nothing has looked at yet is looked at first, so it is not taken for a share that is down (review 6, N-m2)", async () => {
	const placeholder = "2 1 0:40 / /mnt/neo/nas rw - autofs systemd-1 rw";
	const mounted = `${placeholder}\n3 2 0:41 / /mnt/neo/nas rw - nfs 192.168.1.20:/volume1/neo rw`;
	let info = placeholder;
	const reading = async () => info;
	// looking at the folder is what mounts it
	const touched: string[] = [];
	const mounts = async (path: string) => {
		touched.push(path);
		info = mounted;
	};
	expect(await shareMounted("/mnt/neo/nas", reading, mounts)).toBe(true);
	expect(touched).toEqual(["/mnt/neo/nas"]);
	// the NAS is down: the look fails, or mounts nothing, or hangs
	info = placeholder;
	expect(
		await shareMounted("/mnt/neo/nas", reading, async () => {
			throw new Error("EIO");
		}),
	).toBe(false);
	expect(await shareMounted("/mnt/neo/nas", reading, async () => {})).toBe(
		false,
	);
	expect(
		await shareMounted(
			"/mnt/neo/nas",
			reading,
			() => new Promise(() => {}),
			20,
		),
	).toBe(false);
});

test("a copy is read back with O_DIRECT, falls back to a normal read where the file system refuses it, and a missing file is still missing (review 6, N-m4)", async () => {
	const path = join(base, "copy.bin");
	writeFileSync(path, "from the plain read");
	const einval = Object.assign(new Error("invalid"), { code: "EINVAL" });
	const flagsSeen: number[] = [];
	const viaDirect = {
		direct: 0o40000,
		open: (async (_p: string, flags: number) => {
			flagsSeen.push(flags);
			return {
				readFile: async () => Buffer.from("from the server"),
				close: async () => {},
			};
		}) as never,
		readFile,
	};
	expect((await readFromServer(path, viaDirect)).toString()).toBe(
		"from the server",
	);
	expect(flagsSeen[0] ? flagsSeen[0] & 0o40000 : 0).toBe(0o40000);
	const refused = {
		...viaDirect,
		open: (async () => {
			throw einval;
		}) as never,
	};
	expect((await readFromServer(path, refused)).toString()).toBe(
		"from the plain read",
	);
	const noDirect = { ...viaDirect, direct: undefined };
	expect((await readFromServer(path, noDirect)).toString()).toBe(
		"from the plain read",
	);
	const missing = {
		...viaDirect,
		open: (async () => {
			throw Object.assign(new Error("gone"), { code: "ENOENT" });
		}) as never,
	};
	await expect(readFromServer(path, missing)).rejects.toMatchObject({
		code: "ENOENT",
	});
	// the real thing reads a plain file on this host, whatever it supports
	expect((await readFromServer(path)).toString()).toBe("from the plain read");
});

test("a new neod code keeps the blob with the owner of the key file (verify.sh wants neo:neo 0600), set before the rename, and neod's code file stays root's", async () => {
	const recoveryDir = join(base, "recovery");
	mkdirSync(recoveryDir);
	const keyPath = join(base, "secret.key");
	generateKeyFile(keyPath);
	writeFileSync(`${keyPath}.recovery`, "old blob\n", { mode: 0o600 });
	const owner = statSync(keyPath);
	const calls: { path: string; uid: number; gid: number; sawFinal: string }[] =
		[];
	const deps = realRecoveryDeps({
		recoveryDir,
		dbPath: join(base, "missing.db"),
		keyPath,
		readLine: async () => "",
		chown: async (_file, path, uid, gid) => {
			calls.push({
				path,
				uid,
				gid,
				// the old blob is still in place while the new one gets its owner
				sawFinal: readFileSync(`${keyPath}.recovery`, "utf8"),
			});
		},
	});
	await deps.rotateNeoRecoveryCode();
	expect(calls).toEqual([
		{
			path: `${keyPath}.recovery.new`,
			uid: owner.uid,
			gid: owner.gid,
			sawFinal: "old blob\n",
		},
	]);
	expect(statSync(`${keyPath}.recovery`).mode & 0o777).toBe(0o600);
	// the code file in the recovery folder is root's own: it is not handed to anyone
	expect(calls.some((c) => c.path.startsWith(recoveryDir))).toBe(false);
});

test("root's writes in neod's folder do not follow a link neod planted: the target is untouched and the new file is a plain one (review 6, N-m1)", async () => {
	const recoveryDir = join(base, "recovery");
	mkdirSync(recoveryDir, { mode: 0o700 });
	const keyPath = join(base, "secret.key");
	generateKeyFile(keyPath);
	const dbPath = join(base, "neo.db");
	const victim = join(base, "victim");
	writeFileSync(victim, "keep", { mode: 0o644 });
	const victimMode = statSync(victim).mode & 0o777;
	symlinkSync(victim, `${keyPath}.recovery.new`);
	symlinkSync(victim, headerPendingPath(dbPath));
	const deps = realRecoveryDeps({
		recoveryDir,
		dbPath,
		keyPath,
		readLine: async () => "",
	});
	await deps.rotateNeoRecoveryCode();
	await deps.headerPending?.set();
	expect(readFileSync(victim, "utf8")).toBe("keep");
	expect(statSync(victim).mode & 0o777).toBe(victimMode);
	for (const path of [`${keyPath}.recovery`, headerPendingPath(dbPath)]) {
		expect(lstatSync(path).isFile()).toBe(true);
		expect(lstatSync(path).isSymbolicLink()).toBe(false);
	}
	expect(statSync(`${keyPath}.recovery`).mode & 0o777).toBe(0o600);
	expect(() => lstatSync(`${keyPath}.recovery.new`)).toThrow();
});

test("the material comes from the recovery folder; a new neod code replaces the blob and the file, and the data key still opens", async () => {
	const recoveryDir = join(base, "recovery");
	mkdirSync(recoveryDir, { mode: 0o700 });
	writeFileSync(join(recoveryDir, "recovery-key"), "KEYKEYK-KEYKEYK\n", {
		mode: 0o600,
	});
	const keyPath = join(base, "secret.key");
	generateKeyFile(keyPath);
	const deps = realRecoveryDeps({
		recoveryDir,
		dbPath: join(base, "missing.db"),
		keyPath,
		readLine: async () => "",
	});
	// no database: the restic password is missing, not an error
	expect(await deps.material()).toEqual({
		recoveryKey: "KEYKEYK-KEYKEYK",
		resticPassword: null,
		neoRecoveryCode: null,
	});
	expect(await deps.headerStore()).toBeNull();
	const code = await deps.rotateNeoRecoveryCode();
	expect(code).toMatch(/^([0-9a-f]{8}-){7}[0-9a-f]{8}$/);
	expect((await deps.material()).neoRecoveryCode).toBe(code);
	expect(statSync(join(recoveryDir, "neo-recovery-code")).mode & 0o777).toBe(
		0o600,
	);
	const blob = readFileSync(`${keyPath}.recovery`, "utf8").trim();
	expect(unwrapWithRecovery(blob, code).equals(loadKeyFile(keyPath))).toBe(
		true,
	);
	// a second code kills the first
	const second = await deps.rotateNeoRecoveryCode();
	expect(() =>
		unwrapWithRecovery(
			readFileSync(`${keyPath}.recovery`, "utf8").trim(),
			code,
		),
	).toThrow();
	expect(
		unwrapWithRecovery(
			readFileSync(`${keyPath}.recovery`, "utf8").trim(),
			second,
		).length,
	).toBe(32);
});

const PREBOOT_CONF = {
	version: 1,
	partUuid: "0f1e2d3c-4b5a-4968-8777-6655443322ff",
	mapper: "neo-root",
	layout: "fresh",
	sshPort: 2222,
	tailscale: "host",
	createdAt: 1766300000000,
};

test("a preboot host: the device comes from preboot.conf, and 'shown' removes the unseen marker only", async () => {
	const recoveryDir = join(base, "recovery");
	mkdirSync(recoveryDir, { mode: 0o700 });
	writeFileSync(join(recoveryDir, "recovery-key"), "KEYKEYK-KEYKEYK\n", {
		mode: 0o600,
	});
	writeFileSync(join(recoveryDir, "recovery-key.unseen"), "");
	const conf = join(base, "preboot.conf");
	writeFileSync(conf, JSON.stringify(PREBOOT_CONF));
	const deps = realRecoveryDeps({
		preboot: true,
		prebootConf: conf,
		recoveryDir,
		dbPath: join(base, "neo.db"),
		keyPath: join(base, "secret.key"),
		readLine: async () => "",
	});
	expect((await deps.config())?.partUuid).toBe(PREBOOT_CONF.partUuid);
	await deps.recoveryKeyShown?.();
	expect(readdirSync(recoveryDir)).toEqual(["recovery-key"]);
	// again: nothing to clear is fine
	await deps.recoveryKeyShown?.();
});

test("a plain bind-lock host has no preboot hooks", () => {
	const deps = realRecoveryDeps({
		recoveryDir: join(base, "recovery"),
		dbPath: join(base, "neo.db"),
		keyPath: join(base, "secret.key"),
		readLine: async () => "",
	});
	expect(deps.reencryptRunning).toBeUndefined();
	expect(deps.recoveryKeyShown).toBeUndefined();
});

test("reencryptRunning: running and paused are running; done, failed and an absent file are not; a broken file is (safe)", async () => {
	const at = 1_766_300_000_000;
	const file = join(base, "reencrypt.json");
	const put = (v: unknown) => writeFileSync(file, JSON.stringify(v));
	const progress = (state: string) => ({
		state,
		bytesDone: 1,
		bytesTotal: 2,
		rateBps: 1,
		etaSeconds: null,
		at,
	});
	expect(await reencryptRunning(file)).toBe(false);
	for (const [state, expected] of [
		["running", true],
		["paused", true],
		["done", false],
		["failed", false],
	] as const) {
		put(progress(state));
		expect(await reencryptRunning(file), state).toBe(expected);
	}
	writeFileSync(file, "{");
	expect(await reencryptRunning(file)).toBe(true);
	put({ state: "maybe" });
	expect(await reencryptRunning(file)).toBe(true);
});

// ---- an in-place host: the header and the step record are the truth, anything missing or unreadable refuses ----------------------

describe("an in-place host", () => {
	const at = 1_766_300_000_000;
	const progress = (state: string) =>
		JSON.stringify({
			state,
			bytesDone: 1,
			bytesTotal: 2,
			rateBps: 1,
			etaSeconds: null,
			at,
		});
	const CLEAN_DUMP =
		"LUKS header information\nVersion: 2\nRequirements: (none)\n";
	const REENCRYPT_DUMP =
		"LUKS header information\nVersion: 2\nRequirements: online-reencrypt\n";

	/** The files of an in-place host; a key set to null is absent. */
	function inplace(
		files: {
			progress?: string | null;
			last?: string | null;
			journal?: string | null;
			dump?: string | null;
			key?: boolean;
			staged?: string | null;
		} = {},
	) {
		const dir = mkdtempSync(join(base, "ip-"));
		const recoveryDir = join(dir, "recovery");
		mkdirSync(recoveryDir, { mode: 0o700 });
		const put = (name: string, text: string | null | undefined) => {
			if (text) writeFileSync(join(dir, name), text);
		};
		put("progress.json", files.progress);
		put("last.json", files.last);
		put("inplace.json", files.journal);
		if (files.key)
			writeFileSync(join(recoveryDir, "recovery-key"), "AAAAAAA-BBBBBBB\n", {
				mode: 0o600,
			});
		if (files.staged)
			writeFileSync(
				join(recoveryDir, "recovery-key.new"),
				`${files.staged}\n`,
				{ mode: 0o600 },
			);
		const conf = join(dir, "preboot.conf");
		writeFileSync(conf, JSON.stringify({ ...PREBOOT_CONF, layout: "inplace" }));
		const dumps: string[] = [];
		return {
			recoveryDir,
			deps: realRecoveryDeps({
				preboot: true,
				prebootConf: conf,
				recoveryDir,
				reencryptFile: join(dir, "progress.json"),
				lastFile: join(dir, "last.json"),
				journalFile: join(dir, "inplace.json"),
				luksDump: async (device) => {
					dumps.push(device);
					return files.dump === undefined ? CLEAN_DUMP : files.dump;
				},
				dbPath: join(dir, "neo.db"),
				keyPath: join(dir, "secret.key"),
				readLine: async () => "",
			}),
			dumps,
		};
	}
	const FINISHED = '{"version":1,"step":"encrypt-finished","at":1}\n';

	test("everything says finished: a header copy may be made", async () => {
		const h = inplace({
			progress: progress("done"),
			last: progress("done"),
			journal: FINISHED,
		});
		expect(await h.deps.reencryptRunning?.()).toBe(false);
		expect(h.dumps).toEqual([`/dev/disk/by-partuuid/${PREBOOT_CONF.partUuid}`]);
	});

	test("no progress file at all (after a restart, before the unit started) is not enough to allow it when the header or the step record say otherwise", async () => {
		expect(
			await inplace({
				journal: '{"step":"encrypt-running"}\n',
			}).deps.reencryptRunning?.(),
		).toBe(true);
		expect(
			await inplace({
				dump: REENCRYPT_DUMP,
				journal: FINISHED,
			}).deps.reencryptRunning?.(),
		).toBe(true);
		// last.json says running although the file of /run is gone
		expect(
			await inplace({
				last: progress("running"),
				journal: FINISHED,
			}).deps.reencryptRunning?.(),
		).toBe(true);
	});

	test.each(["running", "paused", "failed"])(
		"a progress file in state %s refuses (a failed pass is tried again by the unit)",
		async (state) => {
			expect(
				await inplace({
					progress: progress(state),
					journal: FINISHED,
				}).deps.reencryptRunning?.(),
			).toBe(true);
			expect(
				await inplace({
					last: progress(state),
					journal: FINISHED,
				}).deps.reencryptRunning?.(),
			).toBe(true);
		},
	);

	test.each(["encrypt-requested", "encrypt-initializing", "encrypt-running"])(
		"the step record at %s refuses",
		async (step) => {
			expect(
				await inplace({
					journal: `{"version":1,"step":"${step}","at":1}\n`,
				}).deps.reencryptRunning?.(),
			).toBe(true);
		},
	);

	test("a step record that is not there refuses (M9: fail closed; an unmounted ESP or a lost record proves nothing)", async () => {
		// everything else says finished: only the step record is missing
		const h = inplace({
			progress: progress("done"),
			last: progress("done"),
		});
		expect(await h.deps.reencryptRunning?.()).toBe(true);
		// and with no progress files at all, only a clean header
		expect(await inplace({}).deps.reencryptRunning?.()).toBe(true);
	});

	test("a header that cannot be read refuses (fail closed)", async () => {
		expect(
			await inplace({
				dump: null,
				journal: FINISHED,
			}).deps.reencryptRunning?.(),
		).toBe(true);
	});

	test("an unreadable progress file, step record or preboot.conf refuses", async () => {
		expect(
			await inplace({
				progress: "{",
				journal: FINISHED,
			}).deps.reencryptRunning?.(),
		).toBe(true);
		expect(
			await inplace({ journal: "no step here" }).deps.reencryptRunning?.(),
		).toBe(true);
		const bad = join(base, "bad.conf");
		writeFileSync(bad, "{");
		const deps = realRecoveryDeps({
			preboot: true,
			prebootConf: bad,
			recoveryDir: join(base, "r"),
			dbPath: join(base, "neo.db"),
			keyPath: join(base, "secret.key"),
			readLine: async () => "",
		});
		expect(await deps.reencryptRunning?.()).toBe(true);
	});

	test("a fresh host keeps the old rule: an absent file is not a pass", async () => {
		const conf = join(base, "fresh.conf");
		writeFileSync(conf, JSON.stringify(PREBOOT_CONF));
		const deps = realRecoveryDeps({
			preboot: true,
			prebootConf: conf,
			recoveryDir: join(base, "r"),
			reencryptFile: join(base, "none.json"),
			dbPath: join(base, "neo.db"),
			keyPath: join(base, "secret.key"),
			readLine: async () => "",
		});
		expect(await deps.reencryptRunning?.()).toBe(false);
	});

	test("reencryptEnded: only when no progress is running or paused and the header shows no online re-encryption", async () => {
		expect(
			await inplace({
				journal: '{"step":"encrypt-running"}\n',
			}).deps.reencryptEnded?.(),
		).toBe(true);
		expect(
			await inplace({ progress: progress("failed") }).deps.reencryptEnded?.(),
		).toBe(true);
		expect(
			await inplace({ progress: progress("running") }).deps.reencryptEnded?.(),
		).toBe(false);
		expect(
			await inplace({ last: progress("paused") }).deps.reencryptEnded?.(),
		).toBe(false);
		expect(
			await inplace({ dump: REENCRYPT_DUMP }).deps.reencryptEnded?.(),
		).toBe(false);
		expect(await inplace({ dump: null }).deps.reencryptEnded?.()).toBe(false);
		expect(await inplace({ progress: "{" }).deps.reencryptEnded?.()).toBe(
			false,
		);
	});

	test("the recovery key files: stage before, staged finds it, commit renames it and sets the unseen marker (0600)", async () => {
		const h = inplace();
		const files = h.deps.recoveryKeyFiles;
		expect(await files?.staged()).toBeNull();
		await files?.stage(
			"AAAAAAA-BBBBBBB-CCCCCCC-DDDDDDD-EEEEEEE-FFFFFFF-GGGGGGG-HHHHHHH",
		);
		expect(statSync(join(h.recoveryDir, "recovery-key.new")).mode & 0o777).toBe(
			0o600,
		);
		expect(await files?.staged()).toMatch(/^AAAAAAA-/);
		expect(readdirSync(h.recoveryDir)).toEqual(["recovery-key.new"]);
		await files?.commit();
		expect(readdirSync(h.recoveryDir).sort()).toEqual([
			"recovery-key",
			"recovery-key.unseen",
		]);
		expect(statSync(join(h.recoveryDir, "recovery-key")).mode & 0o777).toBe(
			0o600,
		);
		expect(
			statSync(join(h.recoveryDir, "recovery-key.unseen")).mode & 0o777,
		).toBe(0o600);
		expect((await h.deps.material()).recoveryKey).toMatch(/^AAAAAAA-/);
	});

	test("a plain bind-lock host has none of these hooks", () => {
		const deps = realRecoveryDeps({
			recoveryDir: join(base, "recovery"),
			dbPath: join(base, "neo.db"),
			keyPath: join(base, "secret.key"),
			readLine: async () => "",
		});
		expect(deps.reencryptEnded).toBeUndefined();
		expect(deps.recoveryKeyFiles).toBeUndefined();
		expect(deps.finishInplace).toBeUndefined();
	});
});
