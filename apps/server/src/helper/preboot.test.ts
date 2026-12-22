import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EncryptionStatus, HELPER_OPS, inplacePending } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	countLogins,
	createPrebootModule,
	deviceOf,
	type PrebootDeps,
	readRootFile,
	savedEntryOf,
} from "./preboot.js";

// preboot.status / preboot.attempts / preboot.refresh: root reads of the encrypted host's facts. The test asserts what LEAVES the helper:
// of the LUKS dump only the five facts, of the key files only their presence, of the authorized_keys only a count.

const UUID = "0f1e2d3c-4b5a-4968-8777-6655443322ff";
const CONF = {
	version: 1,
	partUuid: UUID,
	mapper: "neo-root",
	layout: "inplace",
	sshPort: 2222,
	tailscale: "host",
	createdAt: 1766300000000,
};
const KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDummyDummyDummyDummyDummyDummyDummyDummy me@laptop";
const CANARY = "CANARY-DO-NOT-LEAK-7f3a";
const DUMP = JSON.stringify({
	keyslots: {
		"0": {
			type: "luks2",
			key_size: 64,
			af: { type: "luks1", stripes: 4000, hash: "sha256" },
			area: {
				type: "raw",
				encryption: "aes-xts-plain64",
				key_size: 64,
				offset: "32768",
				size: "258048",
			},
			kdf: { type: "argon2id", time: 4, memory: 524288, cpus: 4, salt: CANARY },
		},
		"1": {
			type: "luks2",
			key_size: 64,
			kdf: { type: "argon2id", salt: CANARY },
		},
	},
	tokens: { "0": { type: CANARY } },
	segments: {
		"0": {
			type: "crypt",
			offset: "16777216",
			size: "dynamic",
			iv_tweak: "0",
			encryption: "aes-xts-plain64",
			sector_size: 4096,
		},
	},
	digests: {
		"0": {
			type: "pbkdf2",
			keyslots: ["0", "1"],
			segments: ["0"],
			hash: "sha256",
			digest: CANARY,
			salt: CANARY,
		},
	},
	config: { json_size: "12288", keyslots_size: "16744448" },
});

let dir: string;
let calls: { file: string; args: string[] }[];
let answers: Record<string, { code: number; stdout: string } | Error>;
let uid: number;

const deps = (): PrebootDeps => ({
	run: async (call) => {
		calls.push({ file: call.file, args: call.args });
		const tool = call.args[call.args.indexOf("--") + 1] ?? "";
		const a = answers[tool];
		if (a instanceof Error) throw a;
		return a ?? { code: 0, stdout: "" };
	},
	systemdRun: "/usr/bin/systemd-run",
	cryptsetup: "/usr/sbin/cryptsetup",
	grubEditenv: "/usr/bin/grub-editenv",
	neoPreboot: "/usr/local/sbin/neo-preboot",
	paths: {
		conf: join(dir, "preboot.conf"),
		dir: join(dir, "preboot"),
		state: join(dir, "state"),
		attempts: join(dir, "run", "attempts"),
		reencrypt: join(dir, "run", "reencrypt.json"),
		reencryptLast: join(dir, "state", "reencrypt.last.json"),
		journal: join(dir, "esp", "EFI", "neod", "inplace.json"),
	},
	rootUid: uid,
	now: () => 1766300000000,
	newId: () => "t1",
});

const put = (path: string, text: string, mode = 0o644) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
	chmodSync(path, mode);
};
const op = <
	K extends "preboot.status" | "preboot.attempts" | "preboot.refresh",
>(
	name: K,
	d = deps(),
) => (createPrebootModule(d).ops[name] as () => Promise<unknown>)();

function fullHost() {
	put(join(dir, "preboot.conf"), JSON.stringify(CONF));
	put(
		join(dir, "state", "check.json"),
		JSON.stringify([
			{ kernel: "6.12.1", ok: true, missing: [], builtAt: 1766300000000 },
			{
				kernel: "6.12.2",
				ok: false,
				missing: ["dropbear"],
				builtAt: 1766300000001,
			},
		]),
	);
	put(join(dir, "state", "pinned"), "6.12.1\n");
	put(
		join(dir, "run", "reencrypt.json"),
		JSON.stringify({
			state: "running",
			bytesDone: 42,
			bytesTotal: 100,
			rateBps: 10,
			etaSeconds: 6,
			at: 1766300000000,
		}),
	);
	put(
		join(dir, "preboot", "authorized_keys"),
		`command="/neo-preboot/ssh-menu",no-port-forwarding ${KEY}\n# a comment\n${KEY}\n\n`,
		0o600,
	);
	put(join(dir, "preboot", "recovery", "recovery-key"), `${CANARY}\n`, 0o600);
	put(join(dir, "preboot", "recovery", "recovery-key.unseen"), "", 0o600);
	answers["/usr/sbin/cryptsetup"] = { code: 0, stdout: DUMP };
	answers["/usr/bin/grub-editenv"] = {
		code: 0,
		stdout:
			"saved_entry=gnulinux-advanced-0f1e>gnulinux-6.12.1-advanced-0f1e\nboot_once=\n",
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-preboot-helper-"));
	calls = [];
	answers = {};
	uid = process.getuid?.() ?? 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("an in-place host: the header and the step record say whether the pass has ended", () => {
	const inplaceConf = () =>
		put(
			join(dir, "preboot.conf"),
			JSON.stringify({ ...CONF, layout: "inplace" }),
		);
	const status = async () => EncryptionStatus.parse(await op("preboot.status"));

	test("reads the step record of the ESP and whether the header still says online-reencrypt", async () => {
		inplaceConf();
		put(
			join(dir, "esp", "EFI", "neod", "inplace.json"),
			'{"version":1,"step":"encrypt-running","at":1}\n',
		);
		answers["/usr/sbin/cryptsetup"] = { code: 0, stdout: DUMP };
		expect(await status()).toMatchObject({
			layout: "inplace",
			inplaceStep: "encrypt-running",
			reencryptOnline: false,
		});
	});

	test("the header text decides online-reencrypt, whatever the progress file says", async () => {
		inplaceConf();
		answers["/usr/sbin/cryptsetup"] = {
			code: 0,
			stdout: `${DUMP} online-reencrypt`,
		};
		expect((await status()).reencryptOnline).toBe(true);
		answers["/usr/sbin/cryptsetup"] = { code: 1, stdout: "" };
		expect((await status()).reencryptOnline).toBe(false);
	});

	test("the copy of the progress that survived a restart is used when the file of /run is gone", async () => {
		inplaceConf();
		answers["/usr/sbin/cryptsetup"] = { code: 0, stdout: DUMP };
		put(
			join(dir, "state", "reencrypt.last.json"),
			JSON.stringify({
				state: "failed",
				bytesDone: 5,
				bytesTotal: 10,
				rateBps: 0,
				etaSeconds: null,
				at: 1766300000000,
			}),
		);
		expect((await status()).reencrypt).toMatchObject({
			state: "failed",
			bytesDone: 5,
		});
		// the file of /run wins
		put(
			join(dir, "run", "reencrypt.json"),
			JSON.stringify({
				state: "running",
				bytesDone: 7,
				bytesTotal: 10,
				rateBps: 1,
				etaSeconds: 1,
				at: 1766300000000,
			}),
		);
		expect((await status()).reencrypt).toMatchObject({
			state: "running",
			bytesDone: 7,
		});
	});

	test("a refusal carries its reason (one line, cut); a record without one has none", async () => {
		inplaceConf();
		put(
			join(dir, "esp", "EFI", "neod", "inplace.json"),
			JSON.stringify({
				step: "split-refused",
				reason: `the file system\nneeds a check ${"x".repeat(400)}`,
			}),
		);
		const s = await status();
		expect(s.inplaceStep).toBe("split-refused");
		expect(s.inplaceReason?.startsWith("the file system needs a check")).toBe(
			true,
		);
		expect(s.inplaceReason).not.toContain("\n");
		expect(s.inplaceReason?.length).toBeLessThanOrEqual(200);
		put(
			join(dir, "esp", "EFI", "neod", "inplace.json"),
			'{"step":"encrypt-running"}',
		);
		expect((await status()).inplaceReason).toBeNull();
	});

	test("no step record, an unreadable one or a fresh host: no step", async () => {
		inplaceConf();
		expect((await status()).inplaceStep).toBeNull();
		put(join(dir, "esp", "EFI", "neod", "inplace.json"), "no step");
		expect((await status()).inplaceStep).toBeNull();
		put(
			join(dir, "preboot.conf"),
			JSON.stringify({ ...CONF, layout: "fresh" }),
		);
		put(
			join(dir, "esp", "EFI", "neod", "inplace.json"),
			'{"step":"encrypt-running"}',
		);
		expect((await status()).inplaceStep).toBeNull();
	});
});

describe("the operations are on the allow-list with no argument", () => {
	test("each takes an empty object only", () => {
		for (const name of [
			"preboot.status",
			"preboot.attempts",
			"preboot.refresh",
		] as const) {
			const schema = HELPER_OPS[name].args;
			expect(schema.safeParse({}).success).toBe(true);
			expect(schema.safeParse({ device: "/dev/sda" }).success).toBe(false);
		}
	});
});

describe("preboot.status", () => {
	test("a host with no preboot.conf is not configured and runs nothing", async () => {
		const status = await op("preboot.status");
		expect(EncryptionStatus.parse(status)).toMatchObject({
			configured: false,
			broken: null,
			device: null,
			initramfs: [],
		});
		expect(calls).toEqual([]);
	});

	test("no preboot.conf, but the steps that come before it: the step record and the boot-split verdict are told, nothing else", async () => {
		put(
			join(dir, "esp", "EFI", "neod", "inplace.json"),
			JSON.stringify({
				step: "split-refused",
				reason: `The boot partition is too small\n${"x".repeat(300)}`,
			}),
		);
		put(
			join(dir, "state", "check.json"),
			JSON.stringify([
				{ kernel: "6.12.1", ok: false, missing: ["dropbear"], builtAt: 1 },
				{
					kernel: "boot-split",
					ok: false,
					missing: ["no new /boot"],
					builtAt: 2,
				},
			]),
		);
		put(join(dir, "state", "pinned"), "6.12.1\n");
		const status = EncryptionStatus.parse(await op("preboot.status"));
		expect(status).toMatchObject({
			configured: false,
			broken: null,
			layout: null,
			device: null,
			pinnedKernel: null,
			inplaceStep: "split-refused",
		});
		expect(
			status.inplaceReason?.startsWith("The boot partition is too small"),
		).toBe(true);
		expect(status.inplaceReason?.length).toBeLessThanOrEqual(200);
		// only the boot-split verdict: a plain host has no unlock environment to be incomplete
		expect(status.initramfs.map((c) => c.kernel)).toEqual(["boot-split"]);
		expect(calls).toEqual([]);
	});

	test("no preboot.conf and a step record someone else could write: its content is not read, but it is told as an unfinished split (M-d: fail closed)", async () => {
		const journal = join(dir, "esp", "EFI", "neod", "inplace.json");
		put(journal, JSON.stringify({ step: "encrypt-requested" }), 0o666);
		const status = EncryptionStatus.parse(await op("preboot.status"));
		expect(status.inplaceStep).toBeNull();
		expect(inplacePending(status).splitUnfinished).toBe(true);
		expect(status.initramfs).toEqual([
			{
				kernel: "boot-split",
				ok: false,
				missing: ["the step record of the in-place encryption cannot be read"],
				builtAt: expect.any(Number),
			},
		]);
	});

	test("no preboot.conf and a step record without a step: told as unfinished (M-d)", async () => {
		put(join(dir, "esp", "EFI", "neod", "inplace.json"), "not a record");
		const status = EncryptionStatus.parse(await op("preboot.status"));
		expect(inplacePending(status).splitUnfinished).toBe(true);
	});

	test("no preboot.conf and a check.json that is not valid, or not root's to trust: told as unfinished (M-d)", async () => {
		const check = join(dir, "state", "check.json");
		put(check, "{ this is not json");
		let status = EncryptionStatus.parse(await op("preboot.status"));
		expect(inplacePending(status).splitUnfinished).toBe(true);
		expect(status.initramfs[0]?.missing).toEqual([
			"the check of the boot split cannot be read",
		]);
		put(check, JSON.stringify([]), 0o666);
		status = EncryptionStatus.parse(await op("preboot.status"));
		expect(inplacePending(status).splitUnfinished).toBe(true);
	});

	test("no preboot.conf and no such files, or good ones: nothing is told (a plain host is not held back)", async () => {
		let status = EncryptionStatus.parse(await op("preboot.status"));
		expect(inplacePending(status).splitUnfinished).toBe(false);
		put(
			join(dir, "state", "check.json"),
			JSON.stringify([
				{ kernel: "6.12.1", ok: false, missing: ["dropbear"], builtAt: 1 },
			]),
		);
		put(
			join(dir, "esp", "EFI", "neod", "inplace.json"),
			JSON.stringify({ step: "encrypt-finished" }),
		);
		status = EncryptionStatus.parse(await op("preboot.status"));
		expect(status.initramfs).toEqual([]);
		expect(inplacePending(status).splitUnfinished).toBe(false);
	});

	test("a configured host: the facts of config, header, checks, pass, GRUB and recovery files", async () => {
		fullHost();
		const status = EncryptionStatus.parse(await op("preboot.status"));
		expect(status).toMatchObject({
			configured: true,
			broken: null,
			layout: "inplace",
			sshPort: 2222,
			tailscale: "host",
			pinnedKernel: "6.12.1",
			recoveryKeyPresent: true,
			recoveryKeyUnseen: true,
			sshLogins: 2,
			grubSavedEntry: "gnulinux-advanced-0f1e>gnulinux-6.12.1-advanced-0f1e",
			device: {
				partUuid: UUID,
				cipher: "aes-xts-plain64",
				keySize: 512,
				pbkdf: "argon2id",
				sectorSize: 4096,
				keyslots: [0, 1],
			},
			reencrypt: { state: "running", bytesDone: 42, bytesTotal: 100 },
		});
		expect(status.initramfs.map((c) => [c.kernel, c.ok])).toEqual([
			["6.12.1", true],
			["6.12.2", false],
		]);
	});

	test("nothing of the dump, the keys or the key files leaves: only the named facts", async () => {
		fullHost();
		const text = JSON.stringify(await op("preboot.status"));
		expect(text).not.toContain(CANARY);
		expect(text).not.toContain("AAAAC3");
		expect(text).not.toContain("salt");
		expect(text).not.toContain("digest");
		expect(text).not.toContain("authorized_keys");
		expect(text).not.toContain("me@laptop");
		expect(text).not.toContain(dir);
	});

	test("programs run in transient units with fixed argv built from the validated UUID", async () => {
		fullHost();
		await op("preboot.status");
		const lines = calls.map((c) => c.args.slice(c.args.indexOf("--") + 1));
		expect(lines).toContainEqual([
			"/usr/sbin/cryptsetup",
			"luksDump",
			"--dump-json-metadata",
			`/dev/disk/by-partuuid/${UUID}`,
		]);
		expect(lines).toContainEqual(["/usr/bin/grub-editenv", "list"]);
		for (const c of calls) {
			expect(c.file).toBe("/usr/bin/systemd-run");
			expect(c.args).toContain("--property=NoNewPrivileges=yes");
			expect(c.args).toContain("--property=PrivateNetwork=yes");
			expect(c.args.some((a) => a.startsWith("--unit=neo-preboot-"))).toBe(
				true,
			);
		}
		expect(calls).toHaveLength(2);
	});

	test("a header that cannot be read or a GRUB that fails only blanks those two facts", async () => {
		fullHost();
		answers["/usr/sbin/cryptsetup"] = { code: 1, stdout: "" };
		answers["/usr/bin/grub-editenv"] = new Error("boom");
		const s = EncryptionStatus.parse(await op("preboot.status"));
		expect(s.configured).toBe(true);
		expect(s.device).toBeNull();
		expect(s.grubSavedEntry).toBeNull();
		expect(s.pinnedKernel).toBe("6.12.1");
		answers["/usr/sbin/cryptsetup"] = { code: 0, stdout: "not json" };
		expect(
			EncryptionStatus.parse(await op("preboot.status")).device,
		).toBeNull();
	});

	test("unreadable check.json, pinned and progress files mean 'no verdict', never an error", async () => {
		fullHost();
		put(join(dir, "state", "check.json"), "{");
		put(join(dir, "run", "reencrypt.json"), JSON.stringify({ state: "maybe" }));
		const s = EncryptionStatus.parse(await op("preboot.status"));
		expect(s.initramfs).toEqual([]);
		expect(s.reencrypt).toBeNull();
		expect(s.pinnedKernel).toBe("6.12.1");
	});

	test("a preboot.conf that is invalid is an encrypted host with a reason, and no program runs", async () => {
		put(join(dir, "preboot.conf"), JSON.stringify({ ...CONF, mapper: CANARY }));
		const s = EncryptionStatus.parse(await op("preboot.status"));
		expect(s).toMatchObject({ configured: true, device: null });
		expect(s.broken).toBeTruthy();
		expect(JSON.stringify(s)).not.toContain(CANARY);
		expect(calls).toEqual([]);
	});

	test("a preboot.conf that is a link, or that others can write, is broken, not trusted", async () => {
		put(join(dir, "real.conf"), JSON.stringify(CONF));
		symlinkSync(join(dir, "real.conf"), join(dir, "preboot.conf"));
		expect(((await op("preboot.status")) as EncryptionStatus).broken).toContain(
			"plain file",
		);
		rmSync(join(dir, "preboot.conf"));
		put(join(dir, "preboot.conf"), JSON.stringify(CONF), 0o664);
		expect(((await op("preboot.status")) as EncryptionStatus).broken).toContain(
			"plain file",
		);
		expect(calls).toEqual([]);
	});

	test("a file of another owner is not read (a planted check.json does not decide)", async () => {
		fullHost();
		const d = deps();
		const other = { ...d, rootUid: uid + 1 };
		const s = EncryptionStatus.parse(await op("preboot.status", other));
		expect(s.configured).toBe(true);
		expect(s.broken).toContain("plain file");
	});

	test("the recovery marker files count only when they are plain files", async () => {
		fullHost();
		rmSync(join(dir, "preboot", "recovery", "recovery-key"));
		symlinkSync(
			"/etc/hostname",
			join(dir, "preboot", "recovery", "recovery-key"),
		);
		const s = EncryptionStatus.parse(await op("preboot.status"));
		expect(s.recoveryKeyPresent).toBe(false);
	});
});

describe("pure pieces", () => {
	test("deviceOf picks five facts, takes the first crypt segment, and refuses non-json", () => {
		const two = JSON.stringify({
			keyslots: {
				"3": { key_size: 32, kdf: { type: "pbkdf2" } },
				"0": { key_size: 64, kdf: { type: "argon2id" } },
			},
			segments: {
				"1": { type: "linear" },
				"0": { type: "crypt", encryption: "aes-xts-plain64", sector_size: 512 },
			},
		});
		expect(deviceOf(UUID, two)).toEqual({
			partUuid: UUID,
			cipher: "aes-xts-plain64",
			keySize: 512,
			pbkdf: "argon2id",
			sectorSize: 512,
			keyslots: [0, 3],
		});
		expect(deviceOf(UUID, "x")).toBeNull();
		expect(deviceOf(UUID, "[]")).toBeNull();
	});
	test("savedEntryOf and countLogins", () => {
		expect(savedEntryOf("boot_once=\nsaved_entry=a>b\n")).toBe("a>b");
		expect(savedEntryOf("boot_once=")).toBeNull();
		expect(savedEntryOf("saved_entry=\n")).toBeNull();
		expect(countLogins(`${KEY}\nnot a key\ncommand="x" ${KEY}\n`)).toBe(2);
		expect(countLogins("")).toBe(0);
	});
	test("readRootFile refuses a big file, but reads the end of one when asked", async () => {
		put(join(dir, "big"), "0123456789");
		await expect(
			readRootFile({ rootUid: uid }, join(dir, "big"), 4),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(
			await readRootFile({ rootUid: uid }, join(dir, "big"), 4, true),
		).toBe("6789");
		expect(
			await readRootFile({ rootUid: uid }, join(dir, "none"), 4),
		).toBeNull();
	});
});

describe("preboot.attempts", () => {
	test("returns the end of the attempts file, null when it is not there", async () => {
		expect(await op("preboot.attempts")).toEqual({ text: null });
		const line =
			'{"at":"2026-12-21T10:00:00.000Z","source":"192.168.1.20","result":"wrong"}\n';
		put(join(dir, "run", "attempts"), line, 0o600);
		expect(await op("preboot.attempts")).toEqual({ text: line });
		expect(calls).toEqual([]);
	});
	test("a file that others can write, or a link, is refused", async () => {
		put(join(dir, "run", "attempts"), "x", 0o666);
		await expect(op("preboot.attempts")).rejects.toMatchObject({
			code: "INVALID",
		});
	});
});

describe("preboot.refresh", () => {
	test("runs exactly neo-preboot refresh --now in a transient unit and returns its last lines, redacted and cleaned", async () => {
		put(join(dir, "preboot.conf"), JSON.stringify(CONF));
		answers["/usr/local/sbin/neo-preboot"] = {
			code: 0,
			stdout: `ok 6.12.1\n\u001b[31mpinned 6.12.1\nBearer abcdefghijklmnop\n\n${"x".repeat(400)}\n`,
		};
		const r = (await op("preboot.refresh")) as { ok: boolean; lines: string[] };
		expect(r.ok).toBe(true);
		expect(r.lines[0]).toBe("ok 6.12.1");
		expect(r.lines.join("\n")).not.toContain("abcdefghijklmnop");
		expect(r.lines.every((l) => l.length <= 300 && !l.includes("\u001b"))).toBe(
			true,
		);
		expect(calls).toHaveLength(1);
		const args = calls[0]?.args ?? [];
		expect(args.slice(args.indexOf("--") + 1)).toEqual([
			"/usr/local/sbin/neo-preboot",
			"refresh",
			"--now",
		]);
		expect(args).toContain("--pipe");
	});
	test("a failing run is ok:false with its lines; only the last 50 lines are kept", async () => {
		put(join(dir, "preboot.conf"), JSON.stringify(CONF));
		answers["/usr/local/sbin/neo-preboot"] = {
			code: 1,
			stdout: Array.from({ length: 80 }, (_v, i) => `line ${i}`).join("\n"),
		};
		const r = (await op("preboot.refresh")) as { ok: boolean; lines: string[] };
		expect(r.ok).toBe(false);
		expect(r.lines).toHaveLength(50);
		expect(r.lines.at(-1)).toBe("line 79");
	});
	test("a host without preboot.conf refuses, and a second call while one runs is a conflict", async () => {
		await expect(op("preboot.refresh")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		put(join(dir, "preboot.conf"), JSON.stringify(CONF));
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const d = deps();
		const slow: PrebootDeps = {
			...d,
			run: async (call) => {
				calls.push({ file: call.file, args: call.args });
				await gate;
				return { code: 0, stdout: "done" };
			},
		};
		const module = createPrebootModule(slow);
		const first = module.ops["preboot.refresh"]({});
		await expect(module.ops["preboot.refresh"]({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
		release();
		expect(await first).toEqual({ ok: true, lines: ["done"] });
		// and it can run again afterwards
		expect(await module.ops["preboot.refresh"]({})).toEqual({
			ok: true,
			lines: ["done"],
		});
	});
});
