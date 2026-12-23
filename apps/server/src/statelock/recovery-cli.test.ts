import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type CliDeps,
	EXIT_FAILED,
	EXIT_OK,
	EXIT_USAGE,
	EXIT_WRONG,
	runCli,
} from "./cli.js";
import {
	decryptHeader,
	encryptHeader,
	HEADER_FILE,
	type HeaderStore,
	headerBackupName,
} from "./header-backup.js";
import {
	formatRecoveryKey,
	newRecoveryKey,
	parseRecoveryKey,
} from "./recovery.js";
import type { RecoveryDeps } from "./recovery-cli.js";

// `sudo neo-unlock recovery-kit | passwd | restore-header`, against a fake LUKS volume that knows which passwords open it and what
// its header holds. Real folders stand in for the private tmpfs folder and the backup share.

const PART = "11111111-2222-4333-8444-555555555555";
const OLD = "old password, with spaces";
const NEW = "n3w-passw0rd!";
const RESTIC = "restic-password-abcdefghijklmnopqrstuvwxyz012345";
const RECOVERY = newRecoveryKey();
const RECOVERY_TEXT = formatRecoveryKey(RECOVERY);

let base: string;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-recovery-cli-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** A LUKS volume: keyslot 0 holds a password, keyslot 1 the recovery key; the header is the bytes of both slots. */
class FakeLuks {
	slot0: string | null = OLD;
	readonly slot1 = RECOVERY_TEXT.replace(/-/g, "");
	/** The spare slot `passwd --recovery-key` works through. */
	slot2: string | null = null;
	locked = true;
	/** The order of the commands that change keyslots. */
	changes: string[] = [];
	argvs: string[][] = [];
	stdins: string[] = [];
	/** A command fails with this code. */
	fail: Record<string, number> = {};
	/** Files of the private folder as they were when luksChangeKey/luksHeaderRestore ran. */
	changeKeyNew: string | null = null;
	restoredHeader: string | null = null;
	header = () => `LUKS-HEADER slot0=${this.slot0}`;

	run = async (args: string[], stdin?: string): Promise<number> => {
		this.argvs.push(args);
		if (stdin !== undefined) this.stdins.push(stdin);
		const cmd = args[0] === "open" ? `open ${args[1]}` : (args[0] as string);
		if (this.fail[cmd] !== undefined) return this.fail[cmd] as number;
		const slotOpt = args.includes("--key-slot")
			? Number(args[args.indexOf("--key-slot") + 1])
			: null;
		if (cmd === "open --test-passphrase") {
			const slots: [number, string | null][] = [
				[0, this.slot0],
				[1, this.slot1],
				[2, this.slot2],
			];
			return slots.some(
				([n, secret]) =>
					secret !== null &&
					secret === stdin &&
					(slotOpt === null || slotOpt === n),
			)
				? 0
				: 2;
		}
		if (cmd === "luksAddKey") {
			this.changes.push(`add ${slotOpt}`);
			const knows = [this.slot0, this.slot1, this.slot2].includes(stdin ?? "");
			if (!knows) return 2;
			const secret = readFileSync(args[2] as string, "utf8");
			if (slotOpt === 0 && this.slot0 === null) this.slot0 = secret;
			else if (slotOpt === 2 && this.slot2 === null) this.slot2 = secret;
			else return 1;
			return 0;
		}
		if (cmd === "luksKillSlot") {
			const n = Number(args[2]);
			this.changes.push(`kill ${n}`);
			const others = [
				n === 0 ? null : this.slot0,
				this.slot1,
				n === 2 ? null : this.slot2,
			];
			if (!others.includes(stdin ?? "")) return 2;
			if (n === 0) this.slot0 = null;
			else if (n === 2) this.slot2 = null;
			else return 1;
			return 0;
		}
		if (cmd === "luksChangeKey") {
			if (stdin !== this.slot0) return 2;
			this.changeKeyNew = readFileSync(args[2] as string, "utf8");
			this.slot0 = this.changeKeyNew;
			return 0;
		}
		if (cmd === "luksHeaderBackup") {
			writeFileSync(
				args[args.indexOf("--header-backup-file") + 1] as string,
				this.header(),
			);
			return 0;
		}
		if (cmd === "luksHeaderRestore") {
			this.restoredHeader = readFileSync(
				args[args.indexOf("--header-backup-file") + 1] as string,
				"utf8",
			);
			this.slot0 = /slot0=(.*)$/.exec(this.restoredHeader)?.[1] ?? "";
			return 0;
		}
		return 1;
	};
}

function shareStore(dir: string): HeaderStore & {
	failRemove: Set<string>;
	/** What the share holds is not what was written. */
	damage: { on: boolean };
	/** The share is not mounted: every operation fails. */
	down: { on: boolean };
} {
	mkdirSync(dir, { recursive: true });
	const failRemove = new Set<string>();
	const damage = { on: false };
	const down = { on: false };
	const up = () => {
		if (down.on) throw new Error("the share nas is not mounted");
	};
	return {
		where: "nas/neo-backups/luks-header",
		failRemove,
		damage,
		down,
		async write(name, data) {
			up();
			writeFileSync(
				join(dir, name),
				damage.on
					? Buffer.concat([data.subarray(0, 40), Buffer.from("x")])
					: data,
			);
		},
		async read(name) {
			up();
			return readFileSync(join(dir, name));
		},
		async list() {
			up();
			return readdirSync(dir).map((name) => ({
				name,
				size: statSync(join(dir, name)).size,
				at: statSync(join(dir, name)).mtimeMs,
			}));
		},
		async remove(name) {
			up();
			if (failRemove.has(name)) throw new Error("read-only");
			rmSync(join(dir, name));
		},
	};
}

function harness(
	opts: {
		luks?: FakeLuks;
		tty?: boolean;
		secrets?: string[];
		lines?: string[];
		stdin?: string;
		open?: boolean;
		material?: Partial<{
			recoveryKey: string | null;
			resticPassword: string | null;
			neoRecoveryCode: string | null;
		}>;
		store?: HeaderStore | null;
		configured?: boolean;
		/** The note that a header backup is owed cannot be written. */
		pendingFails?: boolean;
		/** A preboot host: the background encryption pass is running (true) or not (false). Absent: not a preboot host. */
		reencrypt?: boolean;
		/** A preboot host: counts the calls that clear "recovery key not written down yet"; `fails` makes the clearing fail. */
		shown?: { n: number; fails?: boolean };
	} = {},
) {
	const luks = opts.luks ?? new FakeLuks();
	const out: string[] = [];
	const err: string[] = [];
	const secrets = [...(opts.secrets ?? [])];
	const prompts: string[] = [];
	const lines = [...(opts.lines ?? [])];
	const privateRoot = join(base, "run");
	const order: string[] = [];
	const pending = { on: false };
	const store =
		opts.store === undefined ? shareStore(join(base, "share")) : opts.store;
	const recovery: RecoveryDeps = {
		config: async () =>
			opts.configured === false
				? null
				: ({
						version: 1,
						partUuid: PART,
						mapper: "neo-state",
						mountPoint: "/srv/neo-state",
					} as never),
		cryptsetup: async (args, stdin) => {
			order.push(
				`cryptsetup ${args[0]}${args[1] === "--test-passphrase" ? " test" : ""}`,
			);
			return luks.run(args, stdin);
		},
		privateRoot,
		headerPending: {
			set: async () => {
				if (opts.pendingFails) throw new Error("read-only file system");
				order.push("pending set");
				pending.on = true;
			},
			clear: async () => {
				order.push("pending clear");
				pending.on = false;
			},
		},
		headerStore: async () =>
			store
				? {
						...store,
						write: async (n, d) => {
							order.push(`write ${n}`);
							return store.write(n, d);
						},
						remove: async (n) => {
							order.push(`remove ${n}`);
							return store.remove(n);
						},
					}
				: null,
		material: async () => ({
			recoveryKey: RECOVERY_TEXT,
			resticPassword: RESTIC,
			neoRecoveryCode:
				"0123abcd-0123abcd-0123abcd-0123abcd-0123abcd-0123abcd-0123abcd-0123abcd",
			...opts.material,
		}),
		rotateNeoRecoveryCode: async () =>
			"ffffffff-ffffffff-ffffffff-ffffffff-ffffffff-ffffffff-ffffffff-ffffffff",
		readLine: async (p) => {
			prompts.push(p);
			return lines.shift() ?? "";
		},
		readFile: async (p) => readFileSync(p),
		now: () => Date.UTC(2026, 10, 27, 9, 5, 3),
		...(opts.reencrypt === undefined
			? {}
			: { reencryptRunning: async () => opts.reencrypt as boolean }),
		...(opts.shown
			? {
					recoveryKeyShown: async () => {
						if (opts.shown?.fails) throw new Error("read-only file system");
						(opts.shown as { n: number }).n++;
					},
				}
			: {}),
	};
	const deps: CliDeps = {
		isRoot: () => true,
		stdinIsTty: opts.tty ?? true,
		readSecretTty: async (p) => {
			prompts.push(p);
			const next = secrets.shift();
			if (next === undefined) throw new Error("asked too often");
			return next;
		},
		readStdin: async () => opts.stdin ?? "",
		send: async () => ({ result: "opened" }),
		env: {},
		ttyName: "/dev/pts/1",
		out: (l) => out.push(l),
		err: (l) => err.push(l),
		deviceOpen: async () => opts.open ?? true,
		unitState: async () => "active",
		sleep: async () => {},
		now: () => 0,
		recovery,
	};
	return { deps, luks, out, err, prompts, order, privateRoot, store, pending };
}

const shareFiles = () => {
	const dir = join(base, "share");
	return existsSync(dir) ? readdirSync(dir) : [];
};
const leftovers = () => {
	const dir = join(base, "run");
	return existsSync(dir) ? readdirSync(dir) : [];
};

describe("recovery-kit", () => {
	test("asks for the password, checks it with --test-passphrase, and prints the kit", async () => {
		const h = harness({ secrets: [OLD] });
		expect(await runCli(["recovery-kit"], h.deps)).toBe(EXIT_OK);
		expect(h.prompts).toEqual(["Password: "]);
		expect(h.luks.argvs[0]).toEqual([
			"open",
			"--test-passphrase",
			"--type",
			"luks2",
			"--key-file=-",
			`/dev/disk/by-partuuid/${PART}`,
		]);
		const text = h.out.join("\n");
		expect(text).toContain(RECOVERY_TEXT);
		expect(text).toContain(RESTIC);
		expect(text).toContain("0123abcd-0123abcd");
		expect(text).toContain("2026-11-27");
		expect(text).toContain(PART);
	});

	test("--html prints the printable page instead", async () => {
		const h = harness({ secrets: [OLD] });
		expect(await runCli(["recovery-kit", "--html"], h.deps)).toBe(EXIT_OK);
		expect(h.out.join("\n")).toMatch(/^<!doctype html>/);
		expect(h.out.join("\n")).toContain(RECOVERY_TEXT);
	});

	test("a wrong password prints no kit", async () => {
		const h = harness({ secrets: ["nope"] });
		expect(await runCli(["recovery-kit"], h.deps)).toBe(EXIT_WRONG);
		expect(h.out).toEqual([]);
		expect(h.err.join("\n")).toContain("Wrong password");
	});

	test("the recovery key itself opens the check too, as printed on the kit (dashes, any case)", async () => {
		const h = harness({ secrets: [RECOVERY_TEXT.replace(/-/g, "")] });
		expect(await runCli(["recovery-kit"], h.deps)).toBe(EXIT_OK);
		const h2 = harness({ secrets: [RECOVERY_TEXT.toLowerCase()] });
		expect(await runCli(["recovery-kit"], h2.deps)).toBe(EXIT_OK);
		expect(h2.luks.stdins).toEqual([RECOVERY_TEXT.replace(/-/g, "")]);
	});

	test("while locked it asks to unlock first, and asks nothing", async () => {
		const h = harness({ open: false, secrets: [OLD] });
		expect(await runCli(["recovery-kit"], h.deps)).toBe(EXIT_FAILED);
		expect(h.err.join("\n")).toContain("Unlock it first");
		expect(h.prompts).toEqual([]);
	});

	test("--stdin reads the password from the first line, a non-terminal needs it", async () => {
		const h = harness({ tty: false, stdin: `${OLD}\n` });
		expect(await runCli(["recovery-kit", "--stdin"], h.deps)).toBe(EXIT_OK);
		const h2 = harness({ tty: false, stdin: `${OLD}\n` });
		expect(await runCli(["recovery-kit"], h2.deps)).toBe(EXIT_USAGE);
	});

	test("a missing piece is said in the kit, and a volume without a recovery key cannot make one", async () => {
		const h = harness({
			secrets: [OLD],
			material: { resticPassword: null, neoRecoveryCode: null },
		});
		expect(await runCli(["recovery-kit"], h.deps)).toBe(EXIT_OK);
		expect(h.out.join("\n")).toContain("no backup repository is set up");
		const h2 = harness({ secrets: [OLD], material: { recoveryKey: null } });
		expect(await runCli(["recovery-kit"], h2.deps)).toBe(EXIT_FAILED);
		expect(h2.out).toEqual([]);
	});

	test("--new-neo-code shows a new code for neod and says the old one is dead", async () => {
		const h = harness({ secrets: [OLD] });
		expect(await runCli(["recovery-kit", "--new-neo-code"], h.deps)).toBe(
			EXIT_OK,
		);
		expect(h.out.join("\n")).toContain("ffffffff-ffffffff");
		expect(h.out.join("\n")).not.toContain("0123abcd-0123abcd");
		expect(h.err.join("\n")).toContain("earlier one does not work");
	});

	test("the password is on cryptsetup's stdin only: not in argv, not in a message", async () => {
		const h = harness({ secrets: [OLD] });
		await runCli(["recovery-kit"], h.deps);
		expect(h.luks.stdins).toEqual([OLD]);
		expect(JSON.stringify(h.luks.argvs)).not.toContain(OLD);
		expect([...h.out, ...h.err].join("\n")).not.toContain(OLD);
	});

	test("a volume that is open but not bound is said as such (not 'holds no recovery key'), for every command that reads the volume", async () => {
		for (const [argv, secrets] of [
			[["recovery-kit"], [OLD]],
			[["passwd"], [OLD, NEW, NEW]],
			[
				["passwd", "--recovery-key"],
				[RECOVERY_TEXT, NEW, NEW],
			],
			[["header-backup"], [OLD]],
		] as const) {
			const h = harness({ secrets: [...secrets] });
			h.deps.stateBound = async () => false;
			expect(await runCli([...argv], h.deps), argv.join(" ")).toBe(EXIT_FAILED);
			expect(h.err.join("\n")).toContain("open but not bound");
			expect(h.err.join("\n")).not.toContain("holds no recovery key");
			expect(h.luks.argvs, argv.join(" ")).toEqual([]);
		}
	});

	test("a recovery folder that others can read stops the kit and the header backup, with the fix in words", async () => {
		const wide = harness({ secrets: [OLD] });
		wide.deps.recovery = {
			...(wide.deps.recovery as RecoveryDeps),
			material: async () => {
				throw new Error("/srv/neo-state/recovery is not private: chmod 700 it");
			},
		};
		expect(await runCli(["recovery-kit"], wide.deps)).toBe(EXIT_FAILED);
		expect(wide.err.join("\n")).toContain("chmod 700");
		expect(wide.out).toEqual([]);
		const hb = harness({ secrets: [OLD] });
		hb.deps.recovery = wide.deps.recovery;
		expect(await runCli(["header-backup"], hb.deps)).toBe(EXIT_FAILED);
		expect(hb.err.join("\n")).toContain("chmod 700");
		expect(shareFiles()).toEqual([]);
	});

	test("an unconfigured host says so", async () => {
		const h = harness({ configured: false, secrets: [OLD] });
		expect(await runCli(["recovery-kit"], h.deps)).toBe(EXIT_FAILED);
		expect(h.err.join("\n")).toContain("no encrypted state");
	});
});

describe("passwd", () => {
	test("old password checked, new one asked twice, keyslot 0 changed through stdin and a private file, then the new header backup, then the old ones go", async () => {
		const store = shareStore(join(base, "share"));
		writeFileSync(
			join(base, "share", "neo-luks-header-20261101-000000.bin.enc"),
			"old copy",
		);
		writeFileSync(
			join(base, "share", "neo-luks-header-20261120-000000.bin.enc"),
			"older copy",
		);
		const h = harness({ secrets: [OLD, NEW, NEW], store });
		expect(await runCli(["passwd"], h.deps)).toBe(EXIT_OK);
		expect(h.prompts).toEqual([
			"Current password: ",
			"New password: ",
			"Type it again: ",
		]);
		expect(h.luks.slot0).toBe(NEW);
		const change = h.luks.argvs.find(
			(a) => a[0] === "luksChangeKey",
		) as string[];
		expect(change.slice(0, 2)).toEqual([
			"luksChangeKey",
			`/dev/disk/by-partuuid/${PART}`,
		]);
		expect(change).toContain("--key-slot");
		expect(change[change.indexOf("--key-slot") + 1]).toBe("0");
		expect(change).toContain("--key-file=-");
		expect(change[change.indexOf("--pbkdf") + 1]).toBe("argon2id");
		// the old password is on stdin, the new one only in a file of the private folder
		expect(h.luks.stdins).toContain(OLD);
		expect(h.luks.changeKeyNew).toBe(NEW);
		expect(JSON.stringify(h.luks.argvs)).not.toContain(OLD);
		expect(JSON.stringify(h.luks.argvs)).not.toContain(NEW);
		// the order: change, check the new one, new header backup written, only then the older ones deleted
		const steps = h.order.filter(
			(s) => !s.startsWith("cryptsetup open") && s !== "cryptsetup open test",
		);
		const writeAt = h.order.findIndex((s) =>
			s.startsWith("write neo-luks-header-"),
		);
		const removeAt = h.order.findIndex((s) => s.startsWith("remove "));
		expect(h.order.indexOf("cryptsetup luksChangeKey")).toBeLessThan(writeAt);
		expect(writeAt).toBeLessThan(removeAt);
		expect(steps.length).toBeGreaterThan(0);
		// one header backup is left: the new one, and it holds the header with the NEW password and opens with the recovery key
		const files = shareFiles();
		expect(files).toEqual(["neo-luks-header-20261127-090503.bin.enc"]);
		const header = decryptHeader(
			readFileSync(join(base, "share", files[0] as string)),
			parseRecoveryKey(RECOVERY_TEXT) as Buffer,
		);
		expect(header.toString()).toBe(`LUKS-HEADER slot0=${NEW}`);
		expect(h.out.join("\n")).toContain("Deleted 2 older header backups");
		expect(h.out.join("\n")).toContain("snapshots or recycle bin");
		// nothing of the passwords is left in the private folder or in any message
		expect(leftovers()).toEqual([]);
		expect([...h.out, ...h.err].join("\n")).not.toContain(NEW);
		expect([...h.out, ...h.err].join("\n")).not.toContain(OLD);
	});

	test("a wrong old password changes nothing", async () => {
		const h = harness({ secrets: ["nope", NEW, NEW] });
		expect(await runCli(["passwd"], h.deps)).toBe(EXIT_WRONG);
		expect(h.luks.slot0).toBe(OLD);
		expect(h.luks.argvs.some((a) => a[0] === "luksChangeKey")).toBe(false);
		expect(shareFiles()).toEqual([]);
	});

	test("two different new entries ask again; a password over 512 units is refused, with the old password untouched", async () => {
		const h = harness({ secrets: [OLD, "a", "b", NEW, NEW] });
		expect(await runCli(["passwd"], h.deps)).toBe(EXIT_OK);
		expect(h.luks.slot0).toBe(NEW);
		const long = "x".repeat(513);
		const h2 = harness({ secrets: [OLD, long, long, long, long, long, long] });
		expect(await runCli(["passwd"], h2.deps)).toBe(EXIT_USAGE);
		expect(h2.luks.slot0).toBe(OLD);
		expect(h2.err.join("\n")).toContain("at most 512 characters");
	});

	test("a new password of 11 characters is refused on both ways to change it (one rule: 12 to 512, like the conversion)", async () => {
		const short = "x".repeat(11);
		const h = harness({ tty: false, stdin: `${OLD}\n${short}\n` });
		expect(await runCli(["passwd", "--stdin"], h.deps)).toBe(EXIT_USAGE);
		expect(h.luks.slot0).toBe(OLD);
		expect(h.err.join("\n")).toContain("at least 12");
		const h2 = harness({
			secrets: [OLD, short, short, short, short, short, short],
		});
		expect(await runCli(["passwd"], h2.deps)).toBe(EXIT_USAGE);
		expect(h2.luks.slot0).toBe(OLD);
		expect(h2.err.join("\n")).toContain("at least 12");
	});

	test("the same password as before is refused", async () => {
		const h = harness({ secrets: [OLD, OLD, OLD] });
		expect(await runCli(["passwd"], h.deps)).toBe(EXIT_USAGE);
		expect(h.luks.argvs.some((a) => a[0] === "luksChangeKey")).toBe(false);
	});

	test("if the change itself fails, the old password still works and no header backup is made or deleted", async () => {
		const luks = new FakeLuks();
		luks.fail.luksChangeKey = 1;
		const store = shareStore(join(base, "share"));
		writeFileSync(
			join(base, "share", "neo-luks-header-20261101-000000.bin.enc"),
			"old copy",
		);
		const h = harness({ luks, secrets: [OLD, NEW, NEW], store });
		expect(await runCli(["passwd"], h.deps)).toBe(EXIT_FAILED);
		expect(h.err.join("\n")).toContain("The old password still works");
		expect(shareFiles()).toEqual(["neo-luks-header-20261101-000000.bin.enc"]);
		expect(leftovers()).toEqual([]);
	});

	test("if the new header backup cannot be written the old ones stay, and the owner is told they would accept the old password together with the recovery key", async () => {
		const luks = new FakeLuks();
		luks.fail.luksHeaderBackup = 1;
		const store = shareStore(join(base, "share"));
		writeFileSync(
			join(base, "share", "neo-luks-header-20261101-000000.bin.enc"),
			"old copy",
		);
		const h = harness({ luks, secrets: [OLD, NEW, NEW], store });
		expect(await runCli(["passwd"], h.deps)).toBe(EXIT_FAILED);
		expect(luks.slot0).toBe(NEW);
		expect(shareFiles()).toEqual(["neo-luks-header-20261101-000000.bin.enc"]);
		expect(h.err.join("\n")).toContain(
			"old password together with the recovery key",
		);
		expect(leftovers()).toEqual([]);
	});

	test("an old copy that cannot be deleted is named, with the exit code of a failure", async () => {
		const store = shareStore(join(base, "share"));
		writeFileSync(
			join(base, "share", "neo-luks-header-20261101-000000.bin.enc"),
			"old copy",
		);
		(store as { failRemove: Set<string> }).failRemove.add(
			"neo-luks-header-20261101-000000.bin.enc",
		);
		const h = harness({ secrets: [OLD, NEW, NEW], store });
		expect(await runCli(["passwd"], h.deps)).toBe(EXIT_FAILED);
		expect(h.err.join("\n")).toContain("20261101");
		expect(h.err.join("\n")).toContain(
			"old password together with the recovery key",
		);
	});

	test("without a backup share the password changes and the owner is told no header backup was made", async () => {
		const h = harness({ secrets: [OLD, NEW, NEW], store: null });
		expect(await runCli(["passwd"], h.deps)).toBe(EXIT_FAILED);
		expect(h.luks.slot0).toBe(NEW);
		expect(h.err.join("\n")).toContain("No header backup was made");
	});

	test("--stdin takes the old and the new password from two lines", async () => {
		const h = harness({ tty: false, stdin: `${OLD}\n${NEW}\n` });
		expect(await runCli(["passwd", "--stdin"], h.deps)).toBe(EXIT_OK);
		expect(h.luks.slot0).toBe(NEW);
	});

	test("while locked it asks to unlock first", async () => {
		const h = harness({ open: false, secrets: [OLD, NEW, NEW] });
		expect(await runCli(["passwd"], h.deps)).toBe(EXIT_FAILED);
		expect(h.luks.slot0).toBe(OLD);
	});
});

const OLD_COPY = "neo-luks-header-20261101-000000.bin.enc";

describe("header-backup", () => {
	test("asks for the password, writes a copy, reads it back, and only then deletes the older ones and clears the marker", async () => {
		const store = shareStore(join(base, "share"));
		writeFileSync(join(base, "share", OLD_COPY), "old copy");
		const h = harness({ secrets: [OLD], store });
		expect(await runCli(["header-backup"], h.deps)).toBe(EXIT_OK);
		expect(h.prompts).toEqual(["Password: "]);
		const files = shareFiles();
		expect(files).toHaveLength(1);
		expect(files[0]).not.toBe(OLD_COPY);
		const header = decryptHeader(
			readFileSync(join(base, "share", files[0] as string)),
			RECOVERY,
		);
		expect(header.toString()).toBe(`LUKS-HEADER slot0=${OLD}`);
		// luksHeaderBackup, the write, the delete of the old copy, and the marker cleared once the new copy is verified
		const writeAt = h.order.findIndex((o) => o.startsWith("write "));
		const clearAt = h.order.indexOf("pending clear");
		const removeAt = h.order.indexOf(`remove ${OLD_COPY}`);
		expect(writeAt).toBeGreaterThan(-1);
		expect(clearAt).toBeGreaterThan(writeAt);
		expect(removeAt).toBeGreaterThan(clearAt);
		expect(h.pending.on).toBe(false);
		expect(leftovers()).toEqual([]);
	});

	test("the recovery key, dashes and all, authorises it too (a host whose password is lost)", async () => {
		const h = harness({ secrets: [RECOVERY_TEXT.toLowerCase()] });
		expect(await runCli(["header-backup"], h.deps)).toBe(EXIT_OK);
		expect(shareFiles()).toHaveLength(1);
	});

	test("a wrong password writes nothing", async () => {
		const h = harness({ secrets: ["nope"] });
		expect(await runCli(["header-backup"], h.deps)).toBe(EXIT_WRONG);
		expect(shareFiles()).toEqual([]);
	});

	test("--stdin takes the password from line 1; a locked volume is refused", async () => {
		const h = harness({ tty: false, stdin: `${OLD}\n` });
		expect(await runCli(["header-backup", "--stdin"], h.deps)).toBe(EXIT_OK);
		const locked = harness({ open: false, secrets: [OLD] });
		expect(await runCli(["header-backup"], locked.deps)).toBe(EXIT_FAILED);
		expect(locked.err.join("\n")).toContain("Unlock it first");
	});

	test("a copy that does not read back keeps the older ones and the marker, and says so", async () => {
		const store = shareStore(join(base, "share"));
		writeFileSync(join(base, "share", OLD_COPY), "old copy");
		store.damage.on = true;
		const h = harness({ secrets: [OLD], store });
		h.pending.on = true;
		expect(await runCli(["header-backup"], h.deps)).toBe(EXIT_FAILED);
		expect(h.err.join("\n")).toMatch(/does not read back/);
		expect(shareFiles()).toEqual([OLD_COPY]);
		expect(h.pending.on).toBe(true);
	});

	test("a share that is not mounted writes nothing, keeps the marker, and the older copies stay", async () => {
		const store = shareStore(join(base, "share"));
		writeFileSync(join(base, "share", OLD_COPY), "old copy");
		store.down.on = true;
		const h = harness({ secrets: [OLD], store });
		expect(await runCli(["header-backup"], h.deps)).toBe(EXIT_FAILED);
		expect(h.err.join("\n")).toMatch(/not mounted/);
		expect(shareFiles()).toEqual([OLD_COPY]);
	});

	test("no backup share is said, not a crash", async () => {
		const h = harness({ secrets: [OLD], store: null });
		expect(await runCli(["header-backup"], h.deps)).toBe(EXIT_FAILED);
		expect(h.err.join("\n")).toContain("no backup share");
	});
});

describe("the header backup after a keyslot change", () => {
	test("passwd marks the header backup as owed before the change, and clears it only once the new copy is verified", async () => {
		const store = shareStore(join(base, "share"));
		const h = harness({ secrets: [OLD, NEW, NEW], store });
		expect(await runCli(["passwd"], h.deps)).toBe(EXIT_OK);
		const set = h.order.indexOf("pending set");
		const change = h.order.indexOf("cryptsetup luksChangeKey");
		const write = h.order.findIndex((o) => o.startsWith("write "));
		const clear = h.order.indexOf("pending clear");
		expect(set).toBeGreaterThan(-1);
		expect(change).toBeGreaterThan(set);
		expect(clear).toBeGreaterThan(write);
		expect(h.pending.on).toBe(false);
	});

	test("a copy that cannot be written leaves the marker, so Home keeps asking", async () => {
		const store = shareStore(join(base, "share"));
		store.down.on = true;
		const h = harness({ secrets: [OLD, NEW, NEW], store });
		expect(await runCli(["passwd"], h.deps)).toBe(EXIT_FAILED);
		expect(h.pending.on).toBe(true);
		expect(h.err.join("\n")).toContain("sudo neo-unlock header-backup");
	});

	test("passwd --recovery-key marks and clears the same way", async () => {
		const h = harness({ secrets: [RECOVERY_TEXT, NEW, NEW] });
		expect(await runCli(["passwd", "--recovery-key"], h.deps)).toBe(EXIT_OK);
		expect(h.order.indexOf("pending set")).toBeLessThan(
			h.order.indexOf("cryptsetup luksAddKey"),
		);
		expect(h.pending.on).toBe(false);
	});

	test("when the owed-backup note cannot be written nothing is changed, for both ways to change the password (review 6, N-m8)", async () => {
		const h = harness({ secrets: [OLD, NEW, NEW], pendingFails: true });
		expect(await runCli(["passwd"], h.deps)).toBe(EXIT_FAILED);
		expect(h.luks.slot0).toBe(OLD);
		expect(h.err.join("\n")).toMatch(/Nothing was changed/);
		expect(h.order.some((o) => o.startsWith("cryptsetup luksChangeKey"))).toBe(
			false,
		);
		const byKey = harness({
			secrets: [RECOVERY_TEXT, NEW, NEW],
			pendingFails: true,
		});
		expect(await runCli(["passwd", "--recovery-key"], byKey.deps)).toBe(
			EXIT_FAILED,
		);
		expect(byKey.luks.slot0).toBe(OLD);
		expect(byKey.order.some((o) => o.startsWith("cryptsetup luksAddKey"))).toBe(
			false,
		);
	});

	test("the messages do not overstate: the older copies need the recovery key too", async () => {
		const store = shareStore(join(base, "share"));
		store.down.on = true;
		const h = harness({ secrets: [OLD, NEW, NEW], store });
		await runCli(["passwd"], h.deps);
		expect(h.err.join("\n")).toMatch(/together with the recovery key/);
		expect(h.err.join("\n")).not.toMatch(/still open the disk with the OLD/);
	});
});

describe("passwd --recovery-key (the owner who lost the password)", () => {
	const DASHED = RECOVERY_TEXT.toLowerCase();
	const PLAIN = RECOVERY_TEXT.replace(/-/g, "");

	test("the dashed key, in any case, opens the check, and a new password is set through a spare keyslot so a failure never leaves one slot", async () => {
		const store = shareStore(join(base, "share"));
		writeFileSync(
			join(base, "share", "neo-luks-header-20261101-000000.bin.enc"),
			"old copy",
		);
		const h = harness({ secrets: [DASHED, NEW, NEW], store });
		expect(await runCli(["passwd", "--recovery-key"], h.deps)).toBe(EXIT_OK);
		expect(h.prompts).toEqual([
			"Recovery key: ",
			"New password: ",
			"Type it again: ",
		]);
		// the new password is in slot 0 again, the recovery key in slot 1, and the spare slot is empty
		expect(h.luks.slot0).toBe(NEW);
		expect(h.luks.slot2).toBeNull();
		// a new slot first, then the old one goes, then the standard layout is restored: never fewer than two slots
		expect(h.luks.changes).toEqual(["add 2", "kill 0", "add 0", "kill 2"]);
		// the recovery key reaches cryptsetup on stdin, undashed and upper case; argv has no secret
		expect(h.luks.stdins.every((s) => s === PLAIN || s === NEW)).toBe(true);
		expect(h.luks.stdins).toContain(PLAIN);
		expect(JSON.stringify(h.luks.argvs)).not.toContain(PLAIN);
		expect(JSON.stringify(h.luks.argvs)).not.toContain(NEW);
		expect([...h.out, ...h.err].join("\n")).not.toContain(PLAIN);
		// the old password no longer opens, the new one does, and the recovery key still does
		expect(await h.luks.run(["open", "--test-passphrase"], OLD)).toBe(2);
		expect(await h.luks.run(["open", "--test-passphrase"], NEW)).toBe(0);
		expect(await h.luks.run(["open", "--test-passphrase"], PLAIN)).toBe(0);
		// then the new header backup, and only then the older ones go
		expect(shareFiles()).toHaveLength(1);
		expect(shareFiles()[0]).not.toBe("neo-luks-header-20261101-000000.bin.enc");
		expect(h.order.at(-1)).toBe(
			"remove neo-luks-header-20261101-000000.bin.enc",
		);
		expect(leftovers()).toEqual([]);
	});

	test("--stdin: line 1 the recovery key, line 2 the new password", async () => {
		const h = harness({ tty: false, stdin: `${RECOVERY_TEXT}\n${NEW}\n` });
		expect(await runCli(["passwd", "--recovery-key", "--stdin"], h.deps)).toBe(
			EXIT_OK,
		);
		expect(h.luks.slot0).toBe(NEW);
	});

	test("--recovery-key: a new password of 11 characters is refused and nothing changes", async () => {
		const h = harness({
			tty: false,
			stdin: `${RECOVERY_TEXT}\n${"x".repeat(11)}\n`,
		});
		expect(await runCli(["passwd", "--recovery-key", "--stdin"], h.deps)).toBe(
			EXIT_USAGE,
		);
		expect(h.luks.slot0).not.toBe("x".repeat(11));
		expect(h.err.join("\n")).toContain("at least 12");
	});

	test("a key with a typo is refused before cryptsetup is asked anything", async () => {
		const typo = `${RECOVERY_TEXT.slice(0, -1)}${RECOVERY_TEXT.endsWith("A") ? "B" : "A"}`;
		const h = harness({ secrets: [typo] });
		expect(await runCli(["passwd", "--recovery-key"], h.deps)).toBe(EXIT_WRONG);
		expect(h.err.join("\n")).toContain("not a valid recovery key");
		expect(h.luks.argvs).toEqual([]);
	});

	test("a well-formed key of another disk changes nothing", async () => {
		const other = formatRecoveryKey(newRecoveryKey());
		const h = harness({ secrets: [other] });
		expect(await runCli(["passwd", "--recovery-key"], h.deps)).toBe(EXIT_WRONG);
		expect(h.err.join("\n")).toContain("does not open this disk");
		expect(h.luks.changes).toEqual([]);
		expect(h.luks.slot0).toBe(OLD);
	});

	test("a failure after the first step leaves the new password in the spare slot, says so, and the recovery key still opens", async () => {
		const h = harness({ secrets: [RECOVERY_TEXT, NEW, NEW] });
		h.luks.fail.luksKillSlot = 1;
		expect(await runCli(["passwd", "--recovery-key"], h.deps)).toBe(
			EXIT_FAILED,
		);
		expect(h.luks.slot2).toBe(NEW);
		expect(await h.luks.run(["open", "--test-passphrase"], PLAIN)).toBe(0);
		expect(h.err.join("\n")).toMatch(/new password already opens the disk/);
		expect(shareFiles()).toEqual([]);
		expect(leftovers()).toEqual([]);
	});

	test("a spare slot left by an earlier attempt is cleared and the change goes through", async () => {
		const h = harness({ secrets: [RECOVERY_TEXT, NEW, NEW] });
		h.luks.slot2 = "leftover";
		expect(await runCli(["passwd", "--recovery-key"], h.deps)).toBe(EXIT_OK);
		expect(h.luks.slot0).toBe(NEW);
		expect(h.luks.slot2).toBeNull();
	});

	test("the plain passwd tells whoever types the recovery key to use the other form, and asks cryptsetup nothing", async () => {
		const h = harness({ secrets: [RECOVERY_TEXT] });
		expect(await runCli(["passwd"], h.deps)).toBe(EXIT_USAGE);
		expect(h.err.join("\n")).toContain("passwd --recovery-key");
		expect(h.luks.argvs).toEqual([]);
	});

	test("the kit's lost-password steps name the commands that work", async () => {
		const h = harness({ secrets: [OLD] });
		await runCli(["recovery-kit"], h.deps);
		const text = h.out.join("\n");
		expect(text).toContain("passwd --recovery-key");
		expect(text).not.toContain("takes the password only");
	});
});

describe("restore-header", () => {
	const makeCopy = (header: string, key = RECOVERY) => {
		mkdirSync(join(base, "share"), { recursive: true });
		const name = headerBackupName(Date.UTC(2026, 10, 1));
		const file = join(base, "share", name);
		writeFileSync(file, encryptHeader(Buffer.from(header), key));
		return file;
	};

	test("decrypts with the recovery key, asks for a typed RESTORE, and restores the header while locked", async () => {
		const file = makeCopy("LUKS-HEADER slot0=the password of that day");
		const h = harness({
			open: false,
			secrets: [RECOVERY_TEXT],
			lines: ["RESTORE"],
		});
		expect(await runCli(["restore-header", file], h.deps)).toBe(EXIT_OK);
		expect(h.prompts).toEqual(["Recovery key: ", "Type RESTORE to go on: "]);
		const call = h.luks.argvs.find(
			(a) => a[0] === "luksHeaderRestore",
		) as string[];
		expect(call.slice(0, 2)).toEqual([
			"luksHeaderRestore",
			`/dev/disk/by-partuuid/${PART}`,
		]);
		expect(call).toContain("--batch-mode");
		expect(h.luks.restoredHeader).toBe(
			"LUKS-HEADER slot0=the password of that day",
		);
		expect(leftovers()).toEqual([]);
		expect(h.out.join("\n")).toContain("sudo neo-unlock");
		// the key is not in any argument or message
		expect(JSON.stringify(h.luks.argvs)).not.toContain(RECOVERY_TEXT);
		expect([...h.out, ...h.err].join("\n")).not.toContain(RECOVERY_TEXT);
	});

	test("without the typed confirmation nothing is restored", async () => {
		const file = makeCopy("LUKS-HEADER slot0=x");
		for (const typed of ["", "restore", "yes"]) {
			const h = harness({
				open: false,
				secrets: [RECOVERY_TEXT],
				lines: [typed],
			});
			expect(await runCli(["restore-header", file], h.deps), typed).toBe(
				EXIT_USAGE,
			);
			expect(h.luks.argvs.some((a) => a[0] === "luksHeaderRestore")).toBe(
				false,
			);
		}
	});

	test("a wrong recovery key, a mistyped one and a foreign file restore nothing", async () => {
		const file = makeCopy("LUKS-HEADER slot0=x");
		const other = formatRecoveryKey(newRecoveryKey());
		for (const key of [other, "AAAAAAA-BBBBBBB", ""]) {
			const h = harness({ open: false, secrets: [key], lines: ["RESTORE"] });
			expect(await runCli(["restore-header", file], h.deps), key).toBe(
				EXIT_WRONG,
			);
			expect(h.luks.argvs.some((a) => a[0] === "luksHeaderRestore")).toBe(
				false,
			);
		}
		const junk = join(base, "junk.bin");
		writeFileSync(junk, "not a header backup at all, not at all");
		const h = harness({
			open: false,
			secrets: [RECOVERY_TEXT],
			lines: ["RESTORE"],
		});
		expect(await runCli(["restore-header", junk], h.deps)).toBe(EXIT_WRONG);
		expect(h.err.join("\n")).toContain("not an encrypted LUKS header backup");
	});

	test("with the volume open it refuses, and a missing file or argument is a usage error", async () => {
		const file = makeCopy("LUKS-HEADER slot0=x");
		const open = harness({
			open: true,
			secrets: [RECOVERY_TEXT],
			lines: ["RESTORE"],
		});
		expect(await runCli(["restore-header", file], open.deps)).toBe(EXIT_FAILED);
		expect(open.err.join("\n")).toContain("volume is open");
		const none = harness({ open: false });
		expect(await runCli(["restore-header"], none.deps)).toBe(EXIT_USAGE);
		const missing = harness({ open: false, secrets: [RECOVERY_TEXT] });
		expect(
			await runCli(["restore-header", join(base, "nope.enc")], missing.deps),
		).toBe(EXIT_FAILED);
	});

	test("--stdin: line 1 the recovery key, line 2 RESTORE", async () => {
		const file = makeCopy("LUKS-HEADER slot0=x");
		const h = harness({
			open: false,
			tty: false,
			stdin: `${RECOVERY_TEXT}\nRESTORE\n`,
		});
		expect(await runCli(["restore-header", file, "--stdin"], h.deps)).toBe(
			EXIT_OK,
		);
		expect(h.luks.restoredHeader).toBe("LUKS-HEADER slot0=x");
	});

	test("cryptsetup refusing the header (another volume's) is a failure that says nothing was changed", async () => {
		const file = makeCopy("LUKS-HEADER slot0=x");
		const luks = new FakeLuks();
		luks.fail.luksHeaderRestore = 2;
		const h = harness({
			luks,
			open: false,
			secrets: [RECOVERY_TEXT],
			lines: ["RESTORE"],
		});
		expect(await runCli(["restore-header", file], h.deps)).toBe(EXIT_FAILED);
		expect(h.err.join("\n")).toContain("exit code 2");
		expect(leftovers()).toEqual([]);
		expect(HEADER_FILE.test(file.split("/").at(-1) as string)).toBe(true);
	});
});

describe("the private folder", () => {
	test("is 0700 while a command runs and is gone afterwards, also after a failure", async () => {
		let mode = 0;
		const luks = new FakeLuks();
		const original = luks.run;
		luks.run = async (args, stdin) => {
			if (args[0] === "luksChangeKey") {
				mode = statSync(join(args[2] as string, "..")).mode & 0o777;
				const file = args[2] as string;
				expect(statSync(file).mode & 0o777).toBe(0o600);
				return 1;
			}
			return original(args, stdin);
		};
		const h = harness({ luks, secrets: [OLD, NEW, NEW] });
		expect(await runCli(["passwd"], h.deps)).toBe(EXIT_FAILED);
		expect(mode).toBe(0o700);
		expect(leftovers()).toEqual([]);
	});
});

describe("on a preboot host", () => {
	test("recovery-kit shows the kit and then clears the 'not written down yet' marker, once", async () => {
		const shown = { n: 0 };
		const h = harness({ secrets: [OLD], shown });
		expect(await runCli(["recovery-kit"], h.deps)).toBe(EXIT_OK);
		expect(h.out.join("\n")).toContain(RECOVERY_TEXT);
		expect(shown.n).toBe(1);
	});

	test("the marker stays when the kit was not shown (a wrong password, a volume without a key)", async () => {
		const shown = { n: 0 };
		const wrong = harness({ secrets: ["not it"], shown });
		expect(await runCli(["recovery-kit"], wrong.deps)).toBe(EXIT_WRONG);
		const none = harness({
			secrets: [OLD],
			shown,
			material: { recoveryKey: null },
		});
		expect(await runCli(["recovery-kit"], none.deps)).toBe(EXIT_FAILED);
		expect(shown.n).toBe(0);
	});

	test("a marker that cannot be cleared is told, and the kit was still shown (exit 0)", async () => {
		const h = harness({ secrets: [OLD], shown: { n: 0, fails: true } });
		expect(await runCli(["recovery-kit"], h.deps)).toBe(EXIT_OK);
		expect(h.out.join("\n")).toContain(RECOVERY_TEXT);
		expect(h.err.join("\n")).toContain("could not be cleared");
	});

	test("header-backup is refused while the encryption pass runs: no password asked, nothing written", async () => {
		const h = harness({ secrets: [OLD], reencrypt: true });
		expect(await runCli(["header-backup"], h.deps)).toBe(EXIT_FAILED);
		expect(h.err.join("\n")).toContain("still being encrypted");
		expect(h.prompts).toEqual([]);
		expect(h.luks.argvs).toEqual([]);
		expect(shareFiles()).toEqual([]);
	});

	test("header-backup works when no pass runs", async () => {
		const h = harness({ secrets: [OLD], reencrypt: false });
		expect(await runCli(["header-backup"], h.deps)).toBe(EXIT_OK);
		expect(shareFiles()).toHaveLength(1);
	});

	test("passwd during the pass changes the password, makes no header copy and keeps the marker", async () => {
		const h = harness({
			secrets: [OLD, NEW, NEW],
			reencrypt: true,
		});
		await runCli(["passwd"], h.deps);
		expect(h.err.join("\n")).toContain("still being encrypted");
		expect(shareFiles()).toEqual([]);
		expect(h.pending.on).toBe(true);
	});

	test("a pass whose state cannot be read counts as running (the safe answer)", async () => {
		const h = harness({ secrets: [OLD] });
		h.deps.recovery = {
			...(h.deps.recovery as RecoveryDeps),
			reencryptRunning: async () => {
				throw new Error("unreadable");
			},
		};
		expect(await runCli(["header-backup"], h.deps)).toBe(EXIT_FAILED);
		expect(shareFiles()).toEqual([]);
	});
});

describe("passwd --recovery-key on a host encrypted in place that has no recovery key", () => {
	/** A volume whose keyslot 1 is empty: `luksAddKey --key-slot 1` fills it. */
	class NoKeyLuks {
		slot0: string = OLD;
		slot1: string | null = null;
		adds: { slot: number; secret: string; stdin: string }[] = [];
		fail: Record<string, number> = {};
		argvs: string[][] = [];
		run = async (args: string[], stdin?: string): Promise<number> => {
			this.argvs.push(args);
			const cmd = args[0] === "open" ? "open" : (args[0] as string);
			if (this.fail[cmd] !== undefined) return this.fail[cmd] as number;
			const slotOpt = args.includes("--key-slot")
				? Number(args[args.indexOf("--key-slot") + 1])
				: null;
			if (cmd === "open") {
				const slots: [number, string | null][] = [
					[0, this.slot0],
					[1, this.slot1],
				];
				return slots.some(
					([n, s]) =>
						s !== null && s === stdin && (slotOpt === null || slotOpt === n),
				)
					? 0
					: 2;
			}
			if (cmd === "luksAddKey") {
				if (stdin !== this.slot0) return 2;
				const secret = readFileSync(args[2] as string, "utf8");
				this.adds.push({ slot: slotOpt ?? -1, secret, stdin: stdin ?? "" });
				if (slotOpt === 1 && this.slot1 === null) {
					this.slot1 = secret;
					return 0;
				}
				return 1;
			}
			if (cmd === "luksHeaderBackup") {
				writeFileSync(
					args[args.indexOf("--header-backup-file") + 1] as string,
					`LUKS-HEADER slot0=${this.slot0} slot1=${this.slot1}`,
				);
				return 0;
			}
			return 1;
		};
	}

	function make(
		opts: {
			layout?: "inplace" | "fresh";
			ended?: boolean | "throws";
			staged?: string | null;
			finish?: number | "throws";
			luks?: NoKeyLuks;
			secrets?: string[];
			stdin?: string;
			tty?: boolean;
			recoveryKey?: string | null;
		} = {},
	) {
		const luks = opts.luks ?? new NoKeyLuks();
		const h = harness({
			secrets: opts.secrets ?? [OLD],
			...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
			...(opts.tty !== undefined ? { tty: opts.tty } : {}),
			material: { recoveryKey: opts.recoveryKey ?? null },
		});
		const files = {
			staged: opts.staged === undefined ? null : opts.staged,
			stagedCalls: 0,
			committed: 0,
			events: [] as string[],
		};
		const base0 = h.deps.recovery as RecoveryDeps;
		const events = files.events;
		h.deps.recovery = {
			...base0,
			config: async () =>
				({
					partUuid: PART,
					layout: opts.layout ?? "inplace",
				}) as never,
			cryptsetup: async (args, stdin) => {
				events.push(`cryptsetup ${args[0]}`);
				return luks.run(args, stdin);
			},
			headerPending: {
				set: async () => {
					events.push("pending set");
				},
				clear: async () => {
					events.push("pending clear");
				},
			},
			material: async () => ({
				...(await base0.material()),
				recoveryKey:
					files.committed > 0
						? (files.staged ?? null)
						: (opts.recoveryKey ?? null),
			}),
			reencryptRunning: async () => false,
			reencryptEnded: async () => {
				if (opts.ended === "throws") throw new Error("boom");
				return opts.ended ?? true;
			},
			recoveryKeyFiles: {
				staged: async () => files.staged,
				stage: async (dashed) => {
					events.push("stage");
					files.staged = dashed;
				},
				commit: async () => {
					events.push("commit");
					files.committed += 1;
				},
			},
			finishInplace: async () => {
				events.push("finish");
				if (opts.finish === "throws") throw new Error("x");
				return opts.finish ?? 0;
			},
		};
		return { ...h, luks, files, events };
	}

	test("asks for the password (not a key), stages the key BEFORE adding it, checks it, commits, finishes, makes the header copy", async () => {
		const t = make();
		expect(await runCli(["passwd", "--recovery-key"], t.deps)).toBe(EXIT_OK);
		expect(t.prompts).toEqual(["Password: "]);
		expect(t.events.filter((e) => !e.startsWith("cryptsetup open"))).toEqual([
			"stage",
			"pending set",
			"cryptsetup luksAddKey",
			"commit",
			"finish",
			"cryptsetup luksHeaderBackup",
			"pending clear",
		]);
		// the key that was added is the one that was staged, in the 56-character form
		const staged = t.files.staged as string;
		expect(parseRecoveryKey(staged)).not.toBeNull();
		expect(t.luks.slot1).toBe(staged.replace(/-/g, ""));
		expect(t.luks.adds).toEqual([
			{ slot: 1, secret: staged.replace(/-/g, ""), stdin: OLD },
		]);
		// the password never reaches an argument list, the key file was a private file that is gone
		for (const argv of t.luks.argvs) expect(argv.join(" ")).not.toContain(OLD);
		expect(t.out.join("\n")).toContain("sudo neo-unlock recovery-kit");
		expect(t.out.join("\n")).not.toContain(staged);
		expect(leftovers()).toEqual([]);
		// and the key itself is not printed
		expect(t.err.join("\n")).not.toContain(staged.replace(/-/g, ""));
	});

	test("--stdin: line 1 is the password", async () => {
		const t = make({ tty: false, stdin: `${OLD}\n`, secrets: [] });
		expect(await runCli(["passwd", "--recovery-key", "--stdin"], t.deps)).toBe(
			EXIT_OK,
		);
		expect(t.luks.slot1).not.toBeNull();
	});

	test("the pass is not over (or the header cannot be read): nothing is asked, nothing changes", async () => {
		for (const ended of [false, "throws"] as const) {
			const t = make({ ended });
			expect(await runCli(["passwd", "--recovery-key"], t.deps)).toBe(
				EXIT_FAILED,
			);
			expect(t.err.join("\n")).toContain("still being encrypted");
			expect(t.prompts).toEqual([]);
			expect(t.luks.argvs).toEqual([]);
			expect(t.events).toEqual([]);
		}
	});

	test("a wrong password stages and changes nothing", async () => {
		const t = make({ secrets: ["not it"] });
		expect(await runCli(["passwd", "--recovery-key"], t.deps)).toBe(EXIT_WRONG);
		expect(t.files.staged).toBeNull();
		expect(t.luks.slot1).toBeNull();
		expect(t.events.some((e) => e === "stage" || e === "pending set")).toBe(
			false,
		);
	});

	test("a cut after the key was staged: the next run reuses that key", async () => {
		const key = formatRecoveryKey(newRecoveryKey());
		const t = make({ staged: key });
		expect(await runCli(["passwd", "--recovery-key"], t.deps)).toBe(EXIT_OK);
		expect(t.events).not.toContain("stage");
		expect(t.luks.slot1).toBe(key.replace(/-/g, ""));
	});

	test("a cut after luksAddKey: the key is in slot 1 already, nothing is added twice, the rest is done", async () => {
		const key = formatRecoveryKey(newRecoveryKey());
		const luks = new NoKeyLuks();
		luks.slot1 = key.replace(/-/g, "");
		const t = make({ staged: key, luks });
		expect(await runCli(["passwd", "--recovery-key"], t.deps)).toBe(EXIT_OK);
		expect(luks.adds).toEqual([]);
		expect(t.files.committed).toBe(1);
	});

	test("a staged key that is no key is refused and nothing is changed", async () => {
		const t = make({ staged: "garbage" });
		expect(await runCli(["passwd", "--recovery-key"], t.deps)).toBe(
			EXIT_FAILED,
		);
		expect(t.luks.slot1).toBeNull();
		expect(t.files.committed).toBe(0);
	});

	test("luksAddKey fails: the key stays staged, no commit, no header copy", async () => {
		const luks = new NoKeyLuks();
		luks.fail.luksAddKey = 1;
		const t = make({ luks });
		expect(await runCli(["passwd", "--recovery-key"], t.deps)).toBe(
			EXIT_FAILED,
		);
		expect(t.err.join("\n")).toContain("recovery-key.new");
		expect(t.files.committed).toBe(0);
		expect(t.events).not.toContain("finish");
		expect(shareFiles()).toEqual([]);
		expect(leftovers()).toEqual([]);
	});

	test("the note that a header copy is owed cannot be written: nothing is added", async () => {
		const t = make();
		(t.deps.recovery as RecoveryDeps).headerPending = {
			set: async () => {
				throw new Error("read-only file system");
			},
			clear: async () => {},
		};
		expect(await runCli(["passwd", "--recovery-key"], t.deps)).toBe(
			EXIT_FAILED,
		);
		expect(t.luks.adds).toEqual([]);
		expect(t.files.committed).toBe(0);
	});

	test("a finish that fails is told and the key stays made", async () => {
		const t = make({ finish: 1 });
		const code = await runCli(["passwd", "--recovery-key"], t.deps);
		expect(t.files.committed).toBe(1);
		expect(t.err.join("\n")).toContain("sudo neo-preboot inplace finish");
		expect(code).toBe(EXIT_OK);
		const crash = make({ finish: "throws" });
		await runCli(["passwd", "--recovery-key"], crash.deps);
		expect(crash.err.join("\n")).toContain("sudo neo-preboot inplace finish");
	});

	test("a host that has a recovery key, or a fresh host, keeps the old behaviour (asks for the recovery key)", async () => {
		const has = make({ recoveryKey: RECOVERY_TEXT, secrets: ["not a key"] });
		await runCli(["passwd", "--recovery-key"], has.deps);
		expect(has.prompts[0]).toBe("Recovery key: ");
		expect(has.luks.adds).toEqual([]);
		const fresh = make({ layout: "fresh", secrets: ["not a key"] });
		await runCli(["passwd", "--recovery-key"], fresh.deps);
		expect(fresh.prompts[0]).toBe("Recovery key: ");
	});
});

describe("typed secrets: the echo stays off until the last prompt of a command (secretPrompts in cli.ts)", () => {
	test.each([
		[["passwd"], [OLD, NEW, NEW]],
		[
			["passwd", "--recovery-key"],
			[RECOVERY_TEXT, NEW, NEW],
		],
		[["header-backup"], [OLD]],
		[["recovery-kit"], [OLD]],
	])(
		"%j gives it back after the last one, not before",
		async (argv, secrets) => {
			const h = harness({
				secrets: [...secrets],
				store: shareStore(join(base, "share")),
			});
			const events: string[] = [];
			const read = h.deps.readSecretTty;
			h.deps.readSecretTty = (p) => {
				events.push(p);
				return read(p);
			};
			h.deps.echoOn = () => events.push("echo on");
			expect(await runCli(argv, h.deps), h.err.join("\n")).toBe(EXIT_OK);
			expect(events.indexOf("echo on")).toBe(secrets.length);
		},
	);
});
