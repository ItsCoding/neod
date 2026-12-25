import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	decryptHeader,
	HEADER_MAX_BYTES,
	type PrivateDir,
} from "../statelock/header-backup.js";
import { parseRecoveryKey } from "../statelock/recovery.js";

// `restore-header` of the ssh menu: puts an encrypted header backup (neo-luks-header-<date>.bin.enc, made by `neo-unlock header-backup` on the
// running system) back on the LUKS partition, from the unlock environment (the volume is closed there, so no running system is affected).
// The copy is decrypted with the recovery key (its checksum is checked first), the plain header lives only in a root-only tmpfs folder and
// is overwritten and removed in every case, and nothing happens before the typed phrase. Node built-ins and preboot files only.

export const RESTORE_PHRASE = "restore the header";

export interface RestoreDeps {
	/** /dev/disk/by-partuuid/<uuid> of the LUKS partition. */
	device: string;
	/** The encrypted copy. */
	file: Buffer;
	/** Asks one line on the terminal; null when nobody answers (end of input, ^C). */
	ask(prompt: string, opts: { echo: boolean }): Promise<string | null>;
	say(text: string): void;
	/** Runs cryptsetup with these arguments (no secret is ever among them) and resolves with the exit code. */
	cryptsetup(args: string[]): Promise<number>;
	/** A folder only root can enter, on tmpfs (statelock/header-backup.ts makePrivateDir(/run/neo-preboot)). */
	makeDir(): Promise<PrivateDir>;
	/** Whether /dev/mapper/neo-root exists: a header is never replaced under an open volume. */
	mapperExists(): Promise<boolean>;
}

export const EXIT_RESTORED = 0;
export const EXIT_FAILED = 1;
export const EXIT_DECLINED = 2;
export const EXIT_WRONG_KEY = 3;

export async function restoreHeader(deps: RestoreDeps): Promise<number> {
	const { say } = deps;
	if (deps.file.length === 0 || deps.file.length > HEADER_MAX_BYTES) {
		say("That file cannot be an encrypted header backup (empty or too large).");
		return EXIT_FAILED;
	}
	if (await deps.mapperExists()) {
		say(
			"The volume is open. Restore a header only while it is locked: restart and do not unlock.",
		);
		return EXIT_FAILED;
	}
	const typed = await deps.ask("Recovery key: ", { echo: false });
	if (typed === null) return EXIT_DECLINED;
	const key = parseRecoveryKey(typed);
	if (!key) {
		say("That is not a valid recovery key (8 groups of 7 letters and digits).");
		return EXIT_WRONG_KEY;
	}
	let header: Buffer;
	try {
		header = decryptHeader(deps.file, key);
	} catch (e) {
		key.fill(0);
		say((e as Error).message);
		return EXIT_WRONG_KEY;
	}
	key.fill(0);
	say(
		"This replaces the LUKS header of the encrypted partition with the one in the file. After it, only the passwords and the recovery key that were valid when the backup was made open the disk.",
	);
	const phrase = await deps.ask(`Type "${RESTORE_PHRASE}" to go on: `, {
		echo: true,
	});
	if (phrase === null || phrase.trim() !== RESTORE_PHRASE) {
		header.fill(0);
		say("Not restored.");
		return EXIT_DECLINED;
	}
	const dir = await deps.makeDir();
	try {
		const plain = join(dir.path, "header");
		await writeFile(plain, header, { mode: 0o600 });
		const code = await deps.cryptsetup([
			"luksHeaderRestore",
			"--batch-mode",
			"--header-backup-file",
			plain,
			deps.device,
		]);
		if (code !== 0) {
			say(
				`cryptsetup could not restore the header (exit code ${code}). Nothing was changed if cryptsetup refused the file.`,
			);
			return EXIT_FAILED;
		}
	} finally {
		header.fill(0);
		await dir.remove().catch(() => {});
	}
	say("The LUKS header is restored. Now unlock the disk.");
	return EXIT_RESTORED;
}
