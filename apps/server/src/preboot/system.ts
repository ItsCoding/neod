import { spawn } from "node:child_process";
import {
	access,
	appendFile,
	chmod,
	mkdir,
	readFile,
	writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import type { OpenedInfo } from "./opener.js";
import {
	PB_ATTEMPTS_FILE,
	PB_CODE_HASH_FILE,
	PB_INPLACE_SCRIPT,
	PB_MAPPER_DEVICE,
	PB_MODE_FILE,
	PB_OPENED_FILE,
	PB_RESUME_KEY,
} from "./paths.js";

// The system side of the unlock program: cryptsetup and the files under /run/neo-preboot. Thin on purpose (main.ts and ssh-menu-main.ts
// wire these into the tested modules). A secret only ever goes to cryptsetup's stdin. Node built-ins and preboot files only.

/** Runs cryptsetup; the text goes to its stdin, nothing else is passed in. Resolves with the exit code; rejects when it cannot run. */
export function runCryptsetup(
	args: string[],
	stdin: string,
	bin = "cryptsetup",
): Promise<number> {
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, { stdio: ["pipe", "ignore", "ignore"] });
		child.on("error", () => reject(new Error("cryptsetup could not be run")));
		child.on("close", (code) => resolve(code ?? 1));
		child.stdin.on("error", () => {});
		child.stdin.end(stdin);
	});
}

/** Runs cryptsetup without a secret and returns what it printed on stdout. */
export function cryptsetupOutput(
	args: string[],
	bin = "cryptsetup",
): Promise<{ code: number; stdout: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, { stdio: ["ignore", "pipe", "ignore"] });
		let stdout = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (d: string) => {
			if (stdout.length < 1_000_000) stdout += d;
		});
		child.on("error", () => reject(new Error("cryptsetup could not be run")));
		child.on("close", (code) => resolve({ code: code ?? 1, stdout }));
	});
}

/** Whether the device carries an unfinished in-place encryption (its LUKS2 header says `online-reencrypt`). */
export async function isReencrypting(
	device: string,
	bin = "cryptsetup",
): Promise<boolean> {
	try {
		const r = await cryptsetupOutput(["luksDump", device], bin);
		return r.code === 0 && /online-reencrypt/.test(r.stdout);
	} catch {
		return false;
	}
}

async function privateFile(path: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
}

export async function appendAttempt(
	line: string,
	path = PB_ATTEMPTS_FILE,
): Promise<void> {
	await privateFile(path);
	await appendFile(path, `${line}\n`, { mode: 0o600 });
}

/** O9 (in-place only): the password for `cryptsetup reencrypt --resume-only`, in a root-only tmpfs file until the pass ends. */
export async function writeResumeKey(
	secret: string,
	path = PB_RESUME_KEY,
): Promise<void> {
	await privateFile(path);
	await writeFile(path, secret, { mode: 0o600 });
	await chmod(path, 0o600);
}

export async function writeOpened(
	info: OpenedInfo,
	path = PB_OPENED_FILE,
): Promise<void> {
	await privateFile(path);
	await writeFile(path, `${JSON.stringify(info)}\n`, { mode: 0o600 });
	await chmod(path, 0o600);
}

export async function mapperExists(path = PB_MAPPER_DEVICE): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/** `cryptsetup isLuks`: true for a LUKS volume, false for anything else it can read, null when it cannot tell (cannot run, device busy or gone). */
export async function isLuks(
	device: string,
	bin = "cryptsetup",
): Promise<boolean | null> {
	try {
		const code = await runCryptsetup(["isLuks", "--", device], "", bin);
		if (code === 0) return true;
		if (code === 1) return false;
		return null;
	} catch {
		return null;
	}
}

/** What this boot asks for, as the boot script wrote it: only `set-password` is a mode, anything else (or no file) is the unlock. */
export async function readMode(
	path = PB_MODE_FILE,
): Promise<"unlock" | "set-password"> {
	try {
		return (await readFile(path, "utf8")).trim() === "set-password"
			? "set-password"
			: "unlock";
	} catch {
		return "unlock";
	}
}

/** The hash of the request's one-time code as the boot script left it (`sha256:<64 hex>`), or null when there is none or it is malformed. */
export async function readCodeHash(
	path = PB_CODE_HASH_FILE,
): Promise<string | null> {
	try {
		const text = (await readFile(path, "utf8")).trim();
		return /^sha256:[0-9a-f]{64}$/.test(text) ? text : null;
	} catch {
		return null;
	}
}

/**
 * What the first step of the in-place encryption came to:
 * - `ok`: the volume is encrypted and active (exit 0);
 * - `unlock`: the program starts again and decides from what is on the disk: the partition is LUKS already or cryptsetup cannot tell (exit 1), or the
 *   script ended in a way that says nothing (killed by a signal, an exit code it does not use): it may have died after the LUKS header was written or in
 *   the middle of the shrink, and a plain boot of such a disk would not mount. The restarted program unlocks a LUKS partition, asks for the password
 *   again while the boot script's mode file says so (the script's re-entry repairs the file system with -fy), and starts the system as it is when
 *   neither holds. It waits at the prompt: no tight loop;
 * - `refused`: only the script's own refusal (exit 3, written to the step record: the disk is plain, nothing was started), or a script that could not
 *   be started at all. The host starts as it was: asking for the password again would only fail the same way (docs/encrypt-in-place.md).
 */
export type InplaceEncryptOutcome = "ok" | "unlock" | "refused";

/**
 * The first step of the in-place encryption: `sh inplace-boot.sh encrypt-run` with the new password as the only line on its stdin (never argv, never the
 * environment). It checks the record and the partition itself, runs fsck, the shrink and `cryptsetup reencrypt --init-only`, and says in its exit code
 * what came of it (InplaceEncryptOutcome). Its output is text for the console and holds no secret.
 */
export function runInplaceEncrypt(
	password: string,
	script = PB_INPLACE_SCRIPT,
	shell = "/bin/sh",
): Promise<InplaceEncryptOutcome> {
	return new Promise((resolve) => {
		const child = spawn(shell, [script, "encrypt-run"], {
			stdio: ["pipe", "inherit", "inherit"],
		});
		child.on("error", () => resolve("refused"));
		child.on("close", (code) =>
			resolve(code === 0 ? "ok" : code === 3 ? "refused" : "unlock"),
		);
		child.stdin.on("error", () => {});
		child.stdin.end(`${password}\n`);
	});
}
