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
import {
	type DataDiskFits,
	type Drive,
	driveLayoutDigest,
	NeoError,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { DATA_HEADER_INFO, encryptHeader } from "../statelock/header-backup.js";
import {
	formatRecoveryKey,
	newRecoveryKey,
	parseRecoveryKey,
	recoveryPassphrase,
} from "../statelock/recovery.js";
import {
	type DiskKeysDeps,
	diskKeysCommand,
	fitsText,
	parseDiskKeys,
} from "./disk-keys.js";
import { type CliIo, runNeo } from "./neo.js";

// `sudo neo disks use-again` and `recovery-key`. Nothing here runs cryptsetup or needs root: both are stand-ins.

const VOLUME = "aaaaaaaa-1111-4222-8333-444455556666";
const FS = "0f0e0d0c-1111-2222-3333-444455556666";
/** What the service user's half said: the disk of this place holds that file system. */
const FITS = `only=${FS}`;
const KEY = formatRecoveryKey(newRecoveryKey());
const DRIVE = {
	id: "ATA_ST4000-ZW60",
	path: "/dev/sdb",
	sizeBytes: 4000,
	model: "ST4000",
	vendor: "ATA",
	serial: "ZW60",
	table: "gpt",
	tableId: null,
	partitions: [
		{
			path: "/dev/sdb1",
			start: 1,
			sizeBytes: 3999,
			uuid: VOLUME,
			fsType: "crypto_LUKS",
		},
	],
} as unknown as Drive;

let base = "";
let out: string[] = [];
let err: string[] = [];
let typed: string[] = [];
let asked: string[] = [];
let calls: { op: string; args: unknown; left: string | null; mode: number }[] =
	[];
let answer: (() => unknown) | undefined;
let crypt: { args: string[]; stdin: string }[] = [];
let code = 0;
let deps: DiskKeysDeps;
/** What the command does when it is told to stop. */
let kill: (() => void) | null = null;

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-cli-disk-keys-"));
	[out, err, typed, asked, calls, crypt] = [[], [], [], [], [], []];
	answer = undefined;
	code = 0;
	const left = join(base, "run", "disk1");
	deps = {
		isRoot: () => true,
		helper: async () => ({
			call: (async (op: string, args: unknown) => {
				if (op === "disk.drives") return { drives: [DRIVE], at: 1 };
				const there = existsSync(left);
				calls.push({
					op,
					args,
					left: there ? readFileSync(left, "utf8") : null,
					mode: there ? statSync(left).mode & 0o777 : 0,
				});
				return answer?.() ?? {};
			}) as never,
		}),
		systemDevice: async () => "/dev/disk/by-partuuid/x",
		cryptsetup: async (args, stdin) => {
			crypt.push({ args, stdin });
			return code;
		},
		keys: join(base, "keys"),
		handoff: join(base, "run"),
		onKill: (work) => {
			kill = work;
			return () => {
				kill = null;
			};
		},
	};
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const io: CliIo = {
	out: (l) => out.push(l),
	err: (l) => err.push(l),
	readPassword: async () => "",
	readRecoveryCode: async () => "",
	readSecret: async (label) => {
		asked.push(label);
		return typed.shift() ?? "";
	},
};
const run = (...argv: string[]) => {
	const parsed = parseDiskKeys(argv[0] ?? "", argv.slice(1));
	if (!parsed) throw new Error("usage");
	return diskKeysCommand(parsed, io, deps);
};

describe("neo disks use-again", () => {
	test("leaves the typed key where only root reads it, for the one call, and nowhere else", async () => {
		typed = [KEY.toLowerCase().replaceAll("-", " ")];
		expect(await run("use-again", "disk1", "/dev/sdb1", FITS)).toBe(0);
		expect(calls).toEqual([
			{
				op: "datadisk.unlock",
				args: {
					driveId: DRIVE.id,
					expect: driveLayoutDigest(DRIVE),
					partition: "/dev/sdb1",
					slot: "disk1",
					fits: { only: FS },
				},
				left: KEY,
				mode: 0o600,
			},
		]);
		expect(statSync(join(base, "run")).mode & 0o777).toBe(0o700);
		expect(readdirSync(join(base, "run"))).toEqual([]);
		expect([...out, ...err].join("\n")).not.toContain(KEY.slice(0, 7));
	});

	test("takes it away also when the helper refuses", async () => {
		typed = [KEY];
		answer = () => {
			throw new NeoError(
				"INVALID",
				"That recovery key does not open this disk",
			);
		};
		expect(await run("use-again", "disk1", "/dev/sdb1", FITS)).not.toBe(0);
		expect(err).toEqual(["That recovery key does not open this disk"]);
		expect(readdirSync(join(base, "run"))).toEqual([]);
	});

	test("takes it away when it is stopped while the helper works", async () => {
		typed = [KEY];
		let there: string[] | null = null;
		answer = () => {
			kill?.();
			there = readdirSync(join(base, "run"));
			return {};
		};
		await run("use-again", "disk1", "/dev/sdb1", FITS);
		expect(calls[0]?.left).toBe(KEY);
		expect(there).toEqual([]);
		// called off with the command
		expect(kill).toBeNull();
	});

	test("asks the helper nothing for a mistyped key or another kind of partition", async () => {
		typed = ["not a key"];
		expect(await run("use-again", "disk1", "/dev/sdb1", FITS)).not.toBe(0);
		expect(await run("use-again", "disk1", "/dev/sdz1", FITS)).not.toBe(0);
		expect(calls).toEqual([]);
		expect(existsSync(join(base, "run"))).toBe(false);
	});

	test("does nothing before it was asked as neo which disk belongs there", async () => {
		expect(await run("use-again", "disk1", "/dev/sdb1")).not.toBe(0);
		expect(err.join()).toMatch(/Run this as: sudo neo disks use-again/);
		expect(asked).toEqual([]);
		for (const [text, fits] of [
			["not=", { not: [] }],
			[`not=${FS},${VOLUME}`, { not: [FS, VOLUME] }],
			[FITS, { only: FS }],
		] as const) {
			expect(fitsText(fits as DataDiskFits)).toBe(text);
			expect(
				parseDiskKeys("use-again", ["disk1", "/dev/sdb1", text]),
			).toMatchObject({ fits });
		}
		for (const bad of ["", "only=", "only=x", "not=x", KEY])
			expect(
				parseDiskKeys("use-again", ["disk1", "/dev/sdb1", bad]),
			).toBeNull();
	});

	test("does not ask again where this system has the key of that disk", async () => {
		// at another place, or put aside there: it is the disk that counts
		mkdirSync(join(base, "keys", "old"), { recursive: true, mode: 0o700 });
		for (const [kind, text] of [
			["key", "x"],
			["volume", `${VOLUME}\n`],
		] as const)
			writeFileSync(join(base, "keys", "old", `disk3-1000.${kind}`), text, {
				mode: 0o600,
			});
		expect(await run("use-again", "disk1", "/dev/sdb1", FITS)).toBe(0);
		expect(asked).toEqual([]);
		expect(calls).toMatchObject([{ left: null }]);
	});
});

describe("neo disks recovery-key", () => {
	const EARLIER = "bbbbbbbb-1111-4222-8333-444455556666";
	const EARLIER_KEY = formatRecoveryKey(newRecoveryKey());
	const keep = () => {
		mkdirSync(join(base, "keys", "recovery"), { recursive: true, mode: 0o700 });
		mkdirSync(join(base, "keys", "old"), { mode: 0o700 });
		for (const [path, text] of [
			["disk1.key", "x"],
			["disk1.volume", `${VOLUME}\n`],
			["old/disk1-1000.key", "x"],
			["old/disk1-1000.volume", `${EARLIER}\n`],
			["old/disk1-1000.recovery", `${EARLIER_KEY}\n`],
		] as const)
			writeFileSync(join(base, "keys", path), text, { mode: 0o600 });
		writeFileSync(join(base, "keys", "recovery", "disk1"), `${KEY}\n`, {
			mode: 0o600,
		});
		writeFileSync(join(base, "keys", "recovery", "disk1.unseen"), "", {
			mode: 0o600,
		});
	};

	test("shows it after the password of the system disk, and notes that it was seen", async () => {
		keep();
		typed = ["correct horse battery"];
		expect(await run("recovery-key", "disk1")).toBe(0);
		expect(out).toContain(`  ${KEY}`);
		expect(crypt).toHaveLength(1);
		expect(crypt[0]?.stdin).toBe("correct horse battery");
		expect(crypt[0]?.args).toContain("--test-passphrase");
		expect(crypt[0]?.args.join(" ")).not.toContain("correct");
		expect(readdirSync(join(base, "keys", "recovery"))).toEqual(["disk1"]);
	});

	test("says which disk it is for, and shows the one of an earlier disk by its id", async () => {
		keep();
		typed = ["correct horse battery", "correct horse battery", "x"];
		await run("recovery-key", "disk1");
		expect(out.join("\n")).toContain(VOLUME);
		expect(out.join("\n")).not.toContain(EARLIER_KEY);
		expect(out.at(-1)).toBe(
			`The key of an earlier disk is kept too: sudo neo disks recovery-key disk1 ${EARLIER}`,
		);
		out = [];
		expect(await run("recovery-key", "disk1", EARLIER)).toBe(0);
		expect(out).toContain(`  ${EARLIER_KEY}`);
		expect(out.join("\n")).not.toContain(KEY);
		// none at that place: said, and nothing else is shown
		out = [];
		expect(await run("recovery-key", "disk2")).not.toBe(0);
		expect(out).toEqual([]);
	});

	test("shows nothing for a wrong password, no password, or on a plain system", async () => {
		keep();
		code = 2;
		typed = ["wrong"];
		expect(await run("recovery-key", "disk1")).not.toBe(0);
		expect(err).toEqual(["Wrong password."]);
		expect(await run("recovery-key", "disk1")).not.toBe(0);
		deps.systemDevice = async () => null;
		expect(await run("recovery-key", "disk1")).not.toBe(0);
		expect(out).toEqual([]);
		expect(existsSync(join(base, "keys", "recovery", "disk1.unseen"))).toBe(
			true,
		);
	});

	test("takes the system's recovery key in place of the password", async () => {
		keep();
		const system = formatRecoveryKey(newRecoveryKey());
		typed = [system];
		await run("recovery-key", "disk1");
		expect(crypt[0]?.stdin).toBe(
			recoveryPassphrase(parseRecoveryKey(system) as Buffer),
		);
	});
});

describe("neo disks read-header", () => {
	const header = Buffer.alloc(4096);
	Buffer.from([0x4c, 0x55, 0x4b, 0x53, 0xba, 0xbe, 0, 2]).copy(header);
	header.write(VOLUME, 168, "latin1");
	const [copy, to] = [() => join(base, "copy"), () => join(base, "header")];
	const raw = parseRecoveryKey(KEY) as Buffer;

	test("opens a copy with the recovery key and says which partition it is of", async () => {
		writeFileSync(copy(), encryptHeader(header, raw, DATA_HEADER_INFO));
		typed = [KEY, KEY];
		expect(await run("read-header", copy(), to())).toBe(0);
		expect(readFileSync(to())).toEqual(header);
		expect(statSync(to()).mode & 0o777).toBe(0o600);
		expect(out.join("\n")).toContain(VOLUME);
		// never over a file that is there
		expect(await run("read-header", copy(), to())).not.toBe(0);
	});

	test("writes nothing for another key, another file or a path that is not whole", async () => {
		writeFileSync(copy(), encryptHeader(header, raw, DATA_HEADER_INFO));
		typed = [formatRecoveryKey(newRecoveryKey()), "not a key", KEY, KEY];
		expect(await run("read-header", copy(), to())).not.toBe(0);
		expect(await run("read-header", copy(), to())).not.toBe(0);
		// the system disk's copy is for another key even with the same recovery key
		writeFileSync(copy(), encryptHeader(header, raw));
		expect(await run("read-header", copy(), to())).not.toBe(0);
		writeFileSync(
			copy(),
			encryptHeader(Buffer.from("no header"), raw, DATA_HEADER_INFO),
		);
		expect(await run("read-header", copy(), to())).not.toBe(0);
		expect(existsSync(to())).toBe(false);
		expect(parseDiskKeys("read-header", ["copy", to()])).toBeNull();
		expect(parseDiskKeys("read-header", [copy()])).toBeNull();
	});
});

test("both need root, take a key from no argument, and do not open the database", async () => {
	deps.isRoot = () => false;
	const env = { NEO_DB: join(base, "neo.db") };
	const neo = (...argv: string[]) =>
		runNeo(argv, env, io, () => 1, { diskKeys: deps });
	expect(await neo("disks", "recovery-key", "disk1")).not.toBe(0);
	expect(err.join()).toMatch(/needs root/);
	expect(asked).toEqual([]);
	for (const argv of [
		["disks", "recovery-key"],
		["disks", "recovery-key", "disk9"],
		["disks", "use-again", "disk1"],
		["disks", "use-again", "disk1", "/dev/sdb1", KEY],
		["disks", "use-again", "disk1", "../sdb1"],
	])
		expect(await neo(...argv), argv.join(" ")).toBe(2);
	expect(existsSync(env.NEO_DB)).toBe(false);
});
