import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	FS_UUID,
	InplaceHost,
	REENCRYPT_SH,
	ROOT_PARTUUID,
	stubKey,
} from "./preboot-inplace-fixture.js";
import { TEST_BASH } from "./test-bash.js";

// The background pass and its finish (plan T32): install/preboot/reencrypt-run.sh, the unit that starts it, and `neo-preboot inplace status|pause|resume|finish`.
// The cryptsetup, shred, systemctl and neo-preboot commands are stand-ins (tests/unit-scripts/bin/preboot-inplace/stub) on a fake root folder.

let h: InplaceHost;
afterEach(() => h?.cleanup());

const PASSWORD = "CANARY correct horse 91 battery";
const LINE1 =
	'{"device":"/dev/sda1","device_bytes":"754974720","device_size":"21441282048","speed":"28643911","eta_ms":"722188","time_ms":"26357"}';
const LINE2 =
	'{"device":"/dev/sda1","device_bytes":"1509949440","device_size":"21441282048","speed":"30000000","eta_ms":"660000","time_ms":"51000"}';
const STORED_KEY =
	"ABCDEFG-HIJKLMN-OPQRSTU-VWXYZ23-4567ABC-DEFGHIJ-KLMNOPQ-RSTUVWX";
const PASS56 = STORED_KEY.replace(/-/g, "");

const DEV = `dev/disk/by-partuuid/${ROOT_PARTUUID}`;
const JOURNAL = "boot/efi/EFI/neod/inplace.json";
const RECOVERY = "etc/neo/preboot/recovery";
const PROGRESS = "run/neo-preboot/reencrypt.json";
const LAST = "var/lib/neo-preboot/reencrypt.last.json";
const KEY = "run/neo-preboot/resume.key";

const dump = (o: { reencrypt: boolean; slot1: boolean }) =>
	[
		"LUKS header information",
		"Version:        2",
		"Epoch:          4",
		"Metadata area:  16384 [bytes]",
		"Keyslots area:  16744448 [bytes]",
		o.reencrypt
			? "Requirements:   online-reencrypt-v2"
			: "Requirements:   (no requirements)",
		"",
		"Data segments:",
		"  0: crypt",
		"\toffset: 16777216 [bytes]",
		"",
		"Keyslots:",
		"  0: luks2",
		"\tKey:        512 bits",
		...(o.slot1 ? ["  1: luks2", "\tKey:        512 bits"] : []),
		"Tokens:",
		"Digests:",
		"  0: pbkdf2",
		"",
	].join("\n");

interface Setup {
	step?: string;
	layout?: string;
	/** the volume as luksDump shows it at the start */
	reencrypt?: boolean;
	slot1?: boolean;
	withKey?: boolean;
	lines?: string[];
}

function setup(o: Setup = {}): void {
	h = new InplaceHost({ bootSeparate: true });
	h.put(
		"etc/neo/preboot.conf",
		`{ "version": 1, "partUuid": "${ROOT_PARTUUID}", "mapper": "neo-root", "layout": "${o.layout ?? "inplace"}", "sshPort": 2222, "tailscale": "off", "createdAt": 1 }\n`,
	);
	h.put(DEV, "");
	h.putJournal({
		version: 1,
		step: o.step ?? "encrypt-running",
		partUuid: ROOT_PARTUUID,
		fsUuid: FS_UUID,
	});
	if (o.withKey !== false) h.put(KEY, PASSWORD, 0o600);
	const dumpArgs = `luksDump ${h.path(DEV)}`;
	h.out(
		"cryptsetup",
		dumpArgs,
		dump({ reencrypt: o.reencrypt ?? true, slot1: o.slot1 ?? false }),
	);
	h.out("dumps", "done", dump({ reencrypt: false, slot1: false }));
	h.out("dumps", "slot1", dump({ reencrypt: false, slot1: true }));
	const target = join(h.state, "fx/out/cryptsetup", stubKey(dumpArgs));
	// the pass ends the requirement, the added key shows as keyslot 1
	h.effect(
		"cryptsetup",
		[
			'case "$1" in',
			`reencrypt) cp "$S/fx/out/dumps/done" "${target}" ;;`,
			`luksAddKey) cp "$S/fx/out/dumps/slot1" "${target}" ;;`,
			"esac",
		].join("\n"),
	);
	h.out(
		"cryptsetup",
		`reencrypt --resume-only --key-file ${h.path(KEY)} --progress-json --progress-frequency=5 ${h.path(DEV)}`,
		`${(o.lines ?? [LINE1, "unrelated noise", LINE2]).join("\n")}\n`,
	);
	// what the finish does is recorded at the moment it happens
	h.effect(
		"shred",
		[
			'for a in "$@"; do last="$a"; done',
			`cp "${h.path(JOURNAL)}" "$S/journal-at-shred"`,
			`ls "${h.path(RECOVERY)}" > "$S/recovery-at-shred"`,
			`[ ! -f "${h.path(PROGRESS)}" ] || cp "${h.path(PROGRESS)}" "$S/progress-at-shred"`,
			'rm -f "$last"',
		].join("\n"),
	);
	h.effect(
		"neo-preboot",
		[
			`cp "${h.path(JOURNAL)}" "$S/journal-at-refresh"`,
			`[ ! -f "${h.path(KEY)}" ] || cp "${h.path(KEY)}" "$S/key-at-refresh"`,
		].join("\n"),
	);
}

const pass = (env: Record<string, string> = {}) =>
	h.script(REENCRYPT_SH, ["run"], {
		env: { NEO_PREBOOT_PROGRESS_MIN_S: "0", ...env },
	});
const progress = (file = PROGRESS) =>
	JSON.parse(h.read(file)) as Record<string, unknown>;
const stateFile = (name: string) => readFileSync(join(h.state, name), "utf8");
const index = (needle: RegExp) => h.calls().findIndex((c) => needle.test(c));

// ------------------------------------------------------------------------------------------------------------------ the pass

describe("reencrypt-run.sh: the pass", () => {
	test("a record left at encrypt-initializing (the boot script was killed after --init-only) on a volume marked for re-encryption: the record moves on and the pass runs (review minor 2)", () => {
		setup({ step: "encrypt-initializing" });
		const r = pass();
		expect(r.status, r.stderr).toBe(0);
		expect(
			h.callsOf("cryptsetup").filter((c) => c.startsWith("reencrypt")),
		).toHaveLength(1);
		expect(h.read(JOURNAL)).toContain("encrypt-finished");
	});

	test("encrypt-initializing on a volume that is not marked for re-encryption is still no pass to run", () => {
		setup({ step: "encrypt-initializing", reencrypt: false });
		const r = pass();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("no background pass to run");
		expect(h.read(JOURNAL)).toContain("encrypt-initializing");
		expect(
			h.callsOf("cryptsetup").filter((c) => c.startsWith("reencrypt")),
		).toEqual([]);
	});

	test("runs `cryptsetup reencrypt --resume-only` with the key file and the progress flag, and the password is never in argv or on stdin of it", () => {
		setup();
		const r = pass();
		expect(r.status, r.stderr).toBe(0);
		expect(
			h.callsOf("cryptsetup").filter((c) => c.startsWith("reencrypt")),
		).toEqual([
			`reencrypt --resume-only --key-file ${h.path(KEY)} --progress-json --progress-frequency=5 ${h.path(DEV)}`,
		]);
		expect(h.calls().join("\n")).not.toContain(PASSWORD);
		expect(r.stdout + r.stderr).not.toContain(PASSWORD);
		// the first cryptsetup call that is not luksDump is the pass: it read nothing on stdin
		const n = h
			.callsOf("cryptsetup")
			.findIndex((c) => c.startsWith("reencrypt"));
		expect(h.stdin("cryptsetup", n + 1)).toBe("");
	});

	test("the progress of the S6 format becomes a ReencryptProgress in /run and a copy in /var/lib", () => {
		setup();
		// the effect of the pass holds it for a second, then copies what the parser wrote by then
		h.effect(
			"cryptsetup",
			[
				'case "$1" in',
				`reencrypt) /bin/sleep 1; cp "${h.path(PROGRESS)}" "$S/captured.json"; cp "${h.path(LAST)}" "$S/captured-last.json" ;;`,
				"esac",
			].join("\n"),
		);
		pass();
		const got = JSON.parse(stateFile("captured.json"));
		expect(got).toMatchObject({
			state: "running",
			bytesDone: 1509949440,
			bytesTotal: 21441282048,
			rateBps: 30000000,
			etaSeconds: 660,
		});
		expect(typeof got.at).toBe("number");
		expect(Object.keys(got).sort()).toEqual(
			[
				"at",
				"bytesDone",
				"bytesTotal",
				"etaSeconds",
				"rateBps",
				"state",
			].sort(),
		);
		expect(JSON.parse(stateFile("captured-last.json"))).toEqual(got);
	});

	test("the file is written at most every few seconds (the second line of the same second is skipped)", () => {
		setup();
		h.effect(
			"cryptsetup",
			[
				'case "$1" in',
				`reencrypt) /bin/sleep 1; cp "${h.path(PROGRESS)}" "$S/captured.json" ;;`,
				"esac",
			].join("\n"),
		);
		pass({ NEO_PREBOOT_PROGRESS_MIN_S: "100" });
		expect(JSON.parse(stateFile("captured.json"))).toMatchObject({
			bytesDone: 754974720,
		});
	});

	test("a pass that ends with an error leaves `failed`, keeps the bytes and the password, and exits non-zero so that the unit starts it again", () => {
		setup();
		h.rc(
			"cryptsetup",
			`reencrypt --resume-only --key-file ${h.path(KEY)} --progress-json --progress-frequency=5 ${h.path(DEV)}`,
			1,
		);
		const r = pass();
		expect(r.status).toBe(1);
		expect(progress()).toMatchObject({
			state: "failed",
			bytesDone: 1509949440,
		});
		expect(progress(LAST)).toMatchObject({ state: "failed" });
		expect(h.exists(KEY)).toBe(true);
		expect(h.journal()?.step).toBe("encrypt-running");
		expect(
			h.callsOf("cryptsetup").some((c) => c.startsWith("luksAddKey")),
		).toBe(false);
		expect(h.callsOf("shred")).toEqual([]);
		// the restart: the same command, now without the error, finishes
		h.rc(
			"cryptsetup",
			`reencrypt --resume-only --key-file ${h.path(KEY)} --progress-json --progress-frequency=5 ${h.path(DEV)}`,
			0,
		);
		const again = pass();
		expect(again.status, again.stderr).toBe(0);
		expect(h.journal()?.step).toBe("encrypt-finished");
	});

	test("an exit 0 of cryptsetup is not the end: the volume must have lost its re-encryption requirement", () => {
		setup();
		// no effect on the dump: the requirement stays
		h.effect("cryptsetup", "true");
		const r = pass();
		expect(r.status).toBe(1);
		expect(progress().state).toBe("failed");
		expect(
			h.callsOf("cryptsetup").some((c) => c.startsWith("luksAddKey")),
		).toBe(false);
		expect(h.journal()?.step).toBe("encrypt-running");
	});

	test("without resume.key the pass does not start and says how it goes on", () => {
		setup({ withKey: false });
		const r = pass();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("resume.key");
		expect(h.callsOf("cryptsetup").some((c) => c.startsWith("reencrypt"))).toBe(
			false,
		);
	});

	test("SIGTERM (a pause) lets cryptsetup finish, leaves `paused`, keeps the password and ends 0", async () => {
		setup();
		h.effect(
			"cryptsetup",
			['case "$1" in', "reencrypt) /bin/sleep 2 ;;", "esac"].join("\n"),
		);
		const child = spawn(TEST_BASH, [REENCRYPT_SH, "run"], {
			env: h.env({ NEO_PREBOOT_PROGRESS_MIN_S: "0" }),
			stdio: "ignore",
		});
		const ended = new Promise<number | null>((res) =>
			child.on("close", (code) => res(code)),
		);
		for (
			let i = 0;
			i < 50 && !h.calls().some((c) => c.startsWith("cryptsetup reencrypt"));
			i++
		)
			await new Promise((r) => setTimeout(r, 100));
		expect(h.calls().some((c) => c.startsWith("cryptsetup reencrypt"))).toBe(
			true,
		);
		child.kill("SIGTERM");
		expect(await ended).toBe(0);
		expect(progress()).toMatchObject({ state: "paused" });
		expect(h.exists(KEY)).toBe(true);
		expect(h.journal()?.step).toBe("encrypt-running");
		expect(
			h.callsOf("cryptsetup").some((c) => c.startsWith("luksAddKey")),
		).toBe(false);
	});

	test.each([
		["a split step", { step: "split-done" }],
		["no encryption request yet", { step: "encrypt-requested" }],
		["a fresh layout", { layout: "fresh" }],
	])("refuses %s", (_n, o) => {
		setup(o);
		const r = pass();
		expect(r.status).not.toBe(0);
		expect(h.callsOf("cryptsetup").some((c) => c.startsWith("reencrypt"))).toBe(
			false,
		);
		expect(h.exists(PROGRESS)).toBe(false);
	});

	test("a finished record does nothing", () => {
		setup({ step: "encrypt-finished", reencrypt: false });
		const r = pass();
		expect(r.status).toBe(0);
		expect(h.callsOf("cryptsetup")).toEqual([]);
	});
});

// ------------------------------------------------------------------------------------------------------------------ the finish

describe("reencrypt-run.sh: the finish", () => {
	test("order: recovery key into keyslot 1 and proven, files, shred, step record, refresh, done", () => {
		setup();
		const r = pass();
		expect(r.status, r.stderr).toBe(0);
		const add = index(/^cryptsetup luksAddKey /);
		const test = index(/^cryptsetup open --test-passphrase /);
		const shred = index(/^shred /);
		const refresh = index(/^neo-preboot refresh --now/);
		expect(add).toBeGreaterThan(index(/^cryptsetup reencrypt /));
		expect(test).toBeGreaterThan(add);
		expect(shred).toBeGreaterThan(test);
		expect(refresh).toBeGreaterThan(shred);
		// at the time of the shred the key and the markers were there, and the step record was not yet finished
		expect(
			stateFile("recovery-at-shred").split("\n").filter(Boolean).sort(),
		).toEqual(["recovery-key", "recovery-key.unseen"]);
		expect(stateFile("journal-at-shred")).toContain('"encrypt-running"');
		// at the time of the refresh the step record said finished, and the password was gone
		expect(stateFile("journal-at-refresh")).toContain('"encrypt-finished"');
		expect(existsSync(join(h.state, "key-at-refresh"))).toBe(false);
		expect(h.exists(KEY)).toBe(false);
		expect(progress()).toMatchObject({ state: "done", etaSeconds: 0 });
		expect(h.journal()?.step).toBe("encrypt-finished");
	});

	test("the keyslot is added with --key-slot 1 and the password on stdin only; the recovery key is in no argv, log or output", () => {
		setup();
		const r = pass();
		expect(r.status, r.stderr).toBe(0);
		const n = h
			.callsOf("cryptsetup")
			.findIndex((c) => c.startsWith("luksAddKey"));
		expect(h.callsOf("cryptsetup")[n]).toContain("--key-slot 1");
		expect(h.stdin("cryptsetup", n + 1)).toBe(PASSWORD);
		const key = h.read(`${RECOVERY}/recovery-key`).trim();
		expect(key).toMatch(/^([A-Z2-7]{7}-){7}[A-Z2-7]{7}$/);
		const plain = key.replace(/-/g, "");
		for (const text of [h.calls().join("\n"), r.stdout, r.stderr]) {
			expect(text).not.toContain(plain);
			expect(text).not.toContain(key);
			expect(text).not.toContain(PASSWORD);
		}
		// the proof opens with the very key that was stored
		const t = h
			.callsOf("cryptsetup")
			.findIndex((c) => c.startsWith("open --test-passphrase"));
		expect(h.stdin("cryptsetup", t + 1)).toBe(plain);
	});

	test("the recovery files and markers: 0600, dir 0700, unseen, header-backup.pending next to neo.db", () => {
		setup();
		expect(pass().status).toBe(0);
		expect(statSync(h.path(`${RECOVERY}/recovery-key`)).mode & 0o777).toBe(
			0o600,
		);
		expect(statSync(h.path(RECOVERY)).mode & 0o777).toBe(0o700);
		expect(statSync(h.path("etc/neo/preboot")).mode & 0o777).toBe(0o700);
		expect(h.exists(`${RECOVERY}/recovery-key.unseen`)).toBe(true);
		expect(h.exists(`${RECOVERY}/recovery-key.new`)).toBe(false);
		expect(h.read("var/lib/neo/header-backup.pending")).toMatch(
			/^20\d\d-\d\d-\d\dT/,
		);
	});

	test("while the pass runs there is no recovery key, no marker and no shred", () => {
		setup();
		h.effect("cryptsetup", "true");
		pass();
		expect(h.exists(`${RECOVERY}/recovery-key`)).toBe(false);
		expect(h.exists(`${RECOVERY}/recovery-key.unseen`)).toBe(false);
		expect(h.exists("var/lib/neo/header-backup.pending")).toBe(false);
		expect(h.exists(KEY)).toBe(true);
	});

	test("a cut before the shred: the next run finds keyslot 1 in use and adds no second key", () => {
		setup();
		h.cut("before", "shred");
		const first = pass();
		expect(first.status).not.toBe(0);
		expect(
			h.callsOf("cryptsetup").filter((c) => c.startsWith("luksAddKey")),
		).toHaveLength(1);
		const key = h.read(`${RECOVERY}/recovery-key`);
		expect(h.journal()?.step).toBe("encrypt-running");
		h.clearCuts();
		h.resetCalls();
		const again = pass();
		expect(again.status, again.stderr).toBe(0);
		expect(
			h.callsOf("cryptsetup").filter((c) => c.startsWith("luksAddKey")),
		).toEqual([]);
		expect(
			h.callsOf("cryptsetup").filter((c) => c.startsWith("reencrypt")),
		).toEqual([]);
		expect(h.read(`${RECOVERY}/recovery-key`)).toBe(key);
		expect(h.journal()?.step).toBe("encrypt-finished");
		expect(h.exists(KEY)).toBe(false);
	});

	test("a cut between the keyslot and the rename of recovery-key.new: the stored key is proven against keyslot 1 and no second one is added", () => {
		setup({ reencrypt: false, slot1: true });
		h.put(`${RECOVERY}/recovery-key.new`, `${STORED_KEY}\n`, 0o600);
		const r = pass();
		expect(r.status, r.stderr).toBe(0);
		expect(
			h.callsOf("cryptsetup").filter((c) => c.startsWith("luksAddKey")),
		).toEqual([]);
		const t = h
			.callsOf("cryptsetup")
			.findIndex((c) => c.startsWith("open --test-passphrase"));
		expect(h.stdin("cryptsetup", t + 1)).toBe(PASS56);
		expect(h.read(`${RECOVERY}/recovery-key`).trim()).toBe(STORED_KEY);
		expect(h.exists(`${RECOVERY}/recovery-key.new`)).toBe(false);
		expect(h.journal()?.step).toBe("encrypt-finished");
	});

	test("keyslot 1 is seen in a long dump too (pipefail): no second key is added", () => {
		setup({ reencrypt: false, slot1: true });
		h.out(
			"cryptsetup",
			`luksDump ${h.path(DEV)}`,
			`${dump({ reencrypt: false, slot1: true })}${"  filler\n".repeat(100_000)}`,
		);
		h.put(`${RECOVERY}/recovery-key.new`, `${STORED_KEY}\n`, 0o600);
		const r = pass();
		expect(r.status, r.stderr).toBe(0);
		expect(
			h.callsOf("cryptsetup").filter((c) => c.startsWith("luksAddKey")),
		).toEqual([]);
	});

	test("keyslot 1 in use and the stored key does not open it: nothing is removed, the password stays, the record stays", () => {
		setup({ reencrypt: false, slot1: true });
		h.rc(
			"cryptsetup",
			`open --test-passphrase --key-file=- -- ${h.path(DEV)}`,
			2,
		);
		const r = pass();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("keyslot 1");
		expect(h.exists(KEY)).toBe(true);
		expect(h.exists(`${RECOVERY}/recovery-key`)).toBe(false);
		expect(
			h.callsOf("cryptsetup").some((c) => /^luks(Kill|Add|Erase)/.test(c)),
		).toBe(false);
		expect(h.journal()?.step).toBe("encrypt-running");
		expect(progress().state).toBe("failed");
	});

	test("luksAddKey that fails keeps the password and the record, and the key stays in recovery-key.new for the next try", () => {
		setup();
		h.rc(
			"cryptsetup",
			`luksAddKey --key-file=- --key-slot 1 --pbkdf argon2id --pbkdf-memory 524288 --iter-time 2000 -- ${h.path(DEV)}`,
			1,
		);
		const r = pass();
		expect(r.status).not.toBe(0);
		expect(
			h.callsOf("cryptsetup").some((c) => c.startsWith("luksAddKey")),
		).toBe(true);
		expect(h.exists(KEY)).toBe(true);
		expect(h.exists(`${RECOVERY}/recovery-key.new`)).toBe(true);
		expect(h.exists(`${RECOVERY}/recovery-key`)).toBe(false);
		expect(h.callsOf("shred")).toEqual([]);
		expect(h.journal()?.step).toBe("encrypt-running");
		expect(progress().state).toBe("failed");
	});

	test("a failing refresh is a warning: the disk is encrypted and the record says so", () => {
		setup();
		h.rc("neo-preboot", "default", 1);
		const r = pass();
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).toContain("refresh");
		expect(h.journal()?.step).toBe("encrypt-finished");
		expect(progress().state).toBe("done");
	});
});

// ------------------------------------------------------------------------------------------------------------------ the CLI

describe("neo-preboot inplace status | pause | resume | finish", () => {
	const cli = (args: string[], env: Record<string, string> = {}) =>
		h.run(["inplace", ...args], {
			env: { NEO_PREBOOT_FILE_AS_DEVICE: "1", ...env },
		});

	test("status --json prints the progress file, and `null` when there is none", () => {
		setup();
		expect(cli(["status", "--json"]).stdout.trim()).toBe("null");
		h.put(
			PROGRESS,
			'{"state":"running","bytesDone":1073741824,"bytesTotal":4294967296,"rateBps":50000000,"etaSeconds":120,"at":1766300000000}\n',
		);
		const r = cli(["status", "--json"]);
		expect(JSON.parse(r.stdout)).toMatchObject({
			state: "running",
			bytesDone: 1073741824,
		});
	});

	test("status says the step, the percentage, the speed and the time left; after a restart it uses the last copy and says so", () => {
		setup();
		h.put(
			LAST,
			'{"state":"running","bytesDone":1073741824,"bytesTotal":4294967296,"rateBps":50000000,"etaSeconds":120,"at":1766300000000}\n',
		);
		const r = cli(["status"]);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("step: encrypt-running");
		expect(r.stdout).toContain("pass: running, 25 %");
		expect(r.stdout).toContain("50 MB/s");
		expect(r.stdout).toContain("2 minutes");
		expect(r.stdout).toContain("before the restart");
	});

	test("status prints the reason of a refusal, so nobody needs to cat or paste the record (it holds the hash of the one-time code)", () => {
		setup();
		h.putJournal({
			version: 1,
			step: "encrypt-refused",
			reason: "resize2fs failed: nothing was encrypted",
			codeHash: `sha256:${"ab".repeat(32)}`,
		});
		const r = cli(["status"]);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("step: encrypt-refused");
		expect(r.stdout).toContain(
			"reason: resize2fs failed: nothing was encrypted",
		);
		expect(r.stdout).not.toContain("sha256");
		expect(r.stdout).not.toContain("abab");
		expect(cli(["status", "--json"]).stdout).not.toContain("abab");
	});

	test("pause stops the unit, resume starts it, and resume without the password in memory says to restart and unlock", () => {
		setup();
		expect(cli(["pause"]).status).toBe(0);
		expect(h.callsOf("systemctl")).toContain(
			"stop neo-preboot-reencrypt.service",
		);
		expect(cli(["resume"]).status).toBe(0);
		expect(h.callsOf("systemctl")).toContain(
			"start neo-preboot-reencrypt.service",
		);
		h.remove(KEY);
		h.resetCalls();
		const r = cli(["resume"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("unlock");
		expect(h.callsOf("systemctl")).toEqual([]);
	});

	test("pause and resume only exist while the pass runs", () => {
		setup({ step: "split-finished" });
		expect(cli(["pause"]).status).toBe(1);
		expect(cli(["resume"]).status).toBe(1);
		expect(h.callsOf("systemctl")).toEqual([]);
	});

	test("finish after a restart: the pass is done, the recovery key is there, the password is gone: only the tail runs (no key added, no pass)", () => {
		setup({ withKey: false, reencrypt: false, slot1: true });
		h.put(`${RECOVERY}/recovery-key`, `${STORED_KEY}\n`, 0o600);
		const r = cli(["finish"]);
		expect(r.status, r.stderr).toBe(0);
		expect(h.journal()?.step).toBe("encrypt-finished");
		expect(
			h.callsOf("cryptsetup").filter((c) => !c.startsWith("luksDump")),
		).toEqual([]);
		expect(h.callsOf("neo-preboot")).toContain("refresh --now");
		expect(h.exists(`${RECOVERY}/recovery-key.unseen`)).toBe(true);
		expect(h.exists("var/lib/neo/header-backup.pending")).toBe(true);
		expect(progress().state).toBe("done");
	});

	test("finish after a restart without a recovery key: it says what to run, changes nothing and does not fail the boot", () => {
		setup({ withKey: false, reencrypt: false });
		const r = cli(["finish"]);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).toContain("neo-unlock passwd --recovery-key");
		expect(h.journal()?.step).toBe("encrypt-running");
		expect(
			h.callsOf("cryptsetup").filter((c) => !c.startsWith("luksDump")),
		).toEqual([]);
	});

	test("finish does nothing while the password is in memory (the unit finishes)", () => {
		setup({ reencrypt: false });
		expect(cli(["finish"]).status).toBe(0);
		expect(h.callsOf("cryptsetup")).toEqual([]);
		expect(h.journal()?.step).toBe("encrypt-running");
	});

	test("finish does nothing while the pass is unfinished", () => {
		setup({ withKey: false, reencrypt: true });
		expect(cli(["finish"]).status).toBe(0);
		expect(
			h.callsOf("cryptsetup").filter((c) => !c.startsWith("luksDump")),
		).toEqual([]);
		expect(h.journal()?.step).toBe("encrypt-running");
	});
});

// ------------------------------------------------------------------------------------------------------------------ the unit

describe("neo-preboot-reencrypt.service", () => {
	const unit = readFileSync(
		join(process.cwd(), "install/preboot/units/neo-preboot-reencrypt.service"),
		"utf8",
	);
	test.each([
		"ConditionPathExists=/run/neo-preboot/resume.key",
		"Nice=10",
		"IOSchedulingClass=idle",
		"Restart=on-failure",
		"RestartSec=30",
		"ExecStart=/usr/local/lib/neo/preboot/reencrypt-run.sh run",
	])("has %s", (line) => {
		expect(unit.split("\n")).toContain(line);
	});
	test("carries no secret: no environment, nothing but `run` in the command line", () => {
		expect(unit).not.toMatch(/^(Environment|EnvironmentFile|LoadCredential)=/m);
		expect(unit).toMatch(/^ExecStart=\S+ run$/m);
	});
});
