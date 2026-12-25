import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type CliDeps,
	EXIT_FAILED,
	EXIT_OK,
	EXIT_USAGE,
	EXIT_WRONG,
	newSecretProblem,
	readNewSecret,
	UnsupportedKeyError,
} from "./cli.js";
import {
	decryptHeader,
	HEADER_FILE,
	HEADER_MAX_BYTES,
	type HeaderStore,
	makePrivateDir,
	removeOtherHeaderBackups,
	writeHeaderBackup,
} from "./header-backup.js";
import {
	formatRecoveryKey,
	type KitMaterial,
	looksLikeRecoveryKey,
	luksSecretOf,
	newRecoveryKey,
	parseRecoveryKey,
	renderKitHtml,
	renderKitText,
} from "./recovery.js";

// `sudo neo-unlock recovery-kit | passwd | restore-header <file>` (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 4).
// Every password and key goes to cryptsetup on its standard input, or into a file of a private tmpfs folder that is overwritten and
// removed afterwards; none is ever in an argument list, the environment, a log line or a message.

/** The one fact of the encrypted device these commands read: the bind lock's config and the preboot config both have it. */
export interface EncryptedConfig {
	partUuid: string;
	/** Preboot hosts: how the disk was encrypted (`inplace`: the volume was converted where it stood). */
	layout?: "fresh" | "inplace" | null;
}

/** What these commands need besides the unlock CLI's own parts. */
export interface RecoveryDeps {
	/** The config of the encrypted device (state-lock.conf, or preboot.conf on a preboot host), or null when the host has none. */
	config: () => Promise<EncryptedConfig | null>;
	/** Runs cryptsetup with this argv. `stdin` (a secret) goes to its standard input and nowhere else. Resolves with the exit code. */
	cryptsetup: (args: string[], stdin?: string) => Promise<number>;
	/** The tmpfs folder the private ones are made in (`/run/neo-unlock`). */
	privateRoot: string;
	/** Where the header backups are kept (the backup share), or null when there is none. */
	headerStore: () => Promise<HeaderStore | null>;
	/**
	 * The marker "the keyslots changed and no verified header backup was made since" (a file neo reads, so Home asks for the backup).
	 * Set before a keyslot changes, cleared once a new copy reads back from the share.
	 */
	headerPending?: { set: () => Promise<void>; clear: () => Promise<void> };
	/** What the volume and neo's vault hold: null for what this host does not have. */
	material: () => Promise<{
		recoveryKey: string | null;
		resticPassword: string | null;
		neoRecoveryCode: string | null;
	}>;
	/** Makes a new recovery code for neo's data key, keeps it on the volume and returns it (the old one stops working). */
	rotateNeoRecoveryCode: () => Promise<string>;
	/** One visible line from the terminal (the typed confirmation). */
	readLine: (prompt: string) => Promise<string>;
	readFile: (path: string) => Promise<Buffer>;
	now: () => number;
	/**
	 * Preboot hosts, in place: whether the background encryption pass of the disk is still running or paused. A header copy of an
	 * unfinished pass is unsafe (the header describes a disk that is half converted), so none is made while this is true.
	 */
	reencryptRunning?: () => Promise<boolean>;
	/** Preboot hosts: the owner has been shown the recovery key (the kit was printed); clears the "not written down yet" marker. */
	recoveryKeyShown?: () => Promise<void>;
	/**
	 * Preboot hosts, in place: whether the background pass itself is over (the header shows no `online-reencrypt`, no progress says running
	 * or paused). Unreadable counts as "not over". Only then can the recovery key be made.
	 */
	reencryptEnded?: () => Promise<boolean>;
	/**
	 * Preboot hosts, in place: the recovery key made after the pass. `stage` stores the new key BEFORE it is added to the volume (so no cut
	 * loses it), `staged` gives the one a cut left, `commit` makes it the recovery key and sets the "not written down yet" marker.
	 */
	recoveryKeyFiles?: {
		staged: () => Promise<string | null>;
		stage: (dashed: string) => Promise<void>;
		commit: () => Promise<void>;
	};
	/** Preboot hosts, in place: `neo-preboot inplace finish` (markers, step record, image). Resolves with its exit code. */
	finishInplace?: () => Promise<number>;
}

const REENCRYPT_NOTE =
	"The disk is still being encrypted in the background. A header backup of an unfinished encryption would be unsafe to restore, so none is made now. Run `sudo neo-unlock header-backup` when the encryption has finished.";

const PBKDF = [
	"--pbkdf",
	"argon2id",
	"--pbkdf-memory",
	"524288",
	"--iter-time",
	"2000",
] as const;

const deviceOf = (config: EncryptedConfig): string =>
	`/dev/disk/by-partuuid/${config.partUuid.toLowerCase()}`;

type Ctx = { deps: CliDeps; r: RecoveryDeps; config: EncryptedConfig };

async function context(deps: CliDeps): Promise<Ctx | number> {
	const r = deps.recovery;
	if (!r) {
		deps.err("this build of neo-unlock has no recovery commands");
		return EXIT_FAILED;
	}
	let config: EncryptedConfig | null;
	try {
		config = await r.config();
	} catch {
		deps.err("the state lock config is invalid");
		return EXIT_FAILED;
	}
	if (!config) {
		deps.err("This host has no encrypted state (no /etc/neo/state-lock.conf).");
		return EXIT_FAILED;
	}
	return { deps, r, config };
}

/**
 * Notes that a header backup is owed, before the keyslots change. When the note cannot be written nothing has changed yet, so the
 * command stops: a keyslot change whose backup then fails would otherwise leave no Home item behind. The text, or null when set.
 */
async function markHeaderOwed(r: RecoveryDeps): Promise<string | null> {
	try {
		await r.headerPending?.set();
		return null;
	} catch (error) {
		return `The note that a header backup is owed could not be written (${(error as Error).message}). Nothing was changed: the passwords work as before.`;
	}
}

/**
 * Why the volume cannot be used by a command that reads the recovery files, or null. Locked: unlock first. Open but not mounted or
 * bound (the binds failed): say that, not "this volume holds no recovery key".
 */
async function volumeProblem(
	deps: CliDeps,
	whenLocked: string,
): Promise<string | null> {
	if (!(await deps.deviceOpen())) return `The state is locked. ${whenLocked}`;
	if (deps.stateBound && !(await deps.stateBound()))
		return "The state is open but not bound: the volume is unlocked, its folders are not mounted (see `systemctl status neo-unlocked.target` and the lock page's message). Nothing was changed.";
	return null;
}

/**
 * `cryptsetup open --test-passphrase`: true for a password that opens a keyslot (`slot`: that one only), false for one that does
 * not. Nothing is opened. A recovery key as the kit prints it is turned into the 56 characters of keyslot 1 first.
 */
async function passwordOpens(
	c: Ctx,
	secret: string,
	slot?: number,
): Promise<boolean> {
	const code = await c.r.cryptsetup(
		[
			"open",
			"--test-passphrase",
			"--type",
			"luks2",
			...(slot === undefined ? [] : ["--key-slot", String(slot)]),
			"--key-file=-",
			deviceOf(c.config),
		],
		luksSecretOf(secret),
	);
	if (code === 0) return true;
	// cryptsetup: 2 is "no key available with this passphrase"
	if (code === 2) return false;
	throw new Error(
		`cryptsetup could not check the password (exit code ${code})`,
	);
}

async function askSecret(
	deps: CliDeps,
	prompt: string,
	fromLine: string | undefined,
): Promise<string> {
	if (fromLine !== undefined) return fromLine;
	return deps.readSecretTty(prompt);
}

/** The lines of a `--stdin` run: one line per answer, without the line ends. */
async function stdinLines(deps: CliDeps): Promise<string[]> {
	const text = await deps.readStdin();
	const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

function checkFlags(
	deps: CliDeps,
	args: string[],
	allowed: string[],
	usage: string,
): boolean {
	for (const a of args)
		if (!allowed.includes(a)) {
			deps.err(`unknown argument: ${a}\n${usage}`);
			return false;
		}
	return true;
}

// ---- recovery-kit ----

const KIT_USAGE =
	"usage: sudo neo-unlock recovery-kit [--html] [--new-neo-code] [--stdin]";

export async function runRecoveryKit(
	args: string[],
	deps: CliDeps,
): Promise<number> {
	if (
		!checkFlags(deps, args, ["--html", "--new-neo-code", "--stdin"], KIT_USAGE)
	)
		return EXIT_USAGE;
	const c = await context(deps);
	if (typeof c === "number") return c;
	const useStdin = args.includes("--stdin");
	if (!deps.stdinIsTty && !useStdin) {
		deps.err(
			"neo-unlock needs a terminal to ask for the password (use ssh -t, or --stdin)",
		);
		return EXIT_USAGE;
	}
	// The recovery key lives on the encrypted volume: the kit can only be made while it is open.
	const problem = await volumeProblem(
		deps,
		"Unlock it first (sudo neo-unlock), then run this again.",
	);
	if (problem) {
		deps.err(problem);
		return EXIT_FAILED;
	}
	let secret: string;
	try {
		secret = useStdin
			? ((await stdinLines(deps))[0] ?? "")
			: await deps.readSecretTty("Password: ");
		deps.echoOn?.();
	} catch (e) {
		deps.err(
			e instanceof UnsupportedKeyError
				? e.message
				: "could not read the password",
		);
		return EXIT_USAGE;
	}
	if (secret === "") {
		deps.err("no password given");
		return EXIT_USAGE;
	}
	try {
		if (!(await passwordOpens(c, secret))) {
			deps.err("Wrong password.");
			return EXIT_WRONG;
		}
	} catch (e) {
		deps.err((e as Error).message);
		return EXIT_FAILED;
	} finally {
		secret = "";
	}
	let have: Awaited<ReturnType<RecoveryDeps["material"]>>;
	try {
		have = await c.r.material();
	} catch (e) {
		deps.err((e as Error).message);
		return EXIT_FAILED;
	}
	if (have.recoveryKey === null) {
		deps.err(
			"This volume holds no recovery key (it is made when the state is converted). The kit cannot be made.",
		);
		return EXIT_FAILED;
	}
	let neoRecoveryCode = have.neoRecoveryCode;
	if (args.includes("--new-neo-code")) {
		try {
			neoRecoveryCode = await c.r.rotateNeoRecoveryCode();
			deps.err(
				"neod has a new recovery code. The earlier one does not work any more: replace it in every copy of the kit.",
			);
		} catch (e) {
			deps.err(
				`could not make a new neod recovery code: ${(e as Error).message}`,
			);
			return EXIT_FAILED;
		}
	}
	const kit: KitMaterial = {
		recoveryKey: have.recoveryKey,
		resticPassword: have.resticPassword,
		neoRecoveryCode,
		partUuid: c.config.partUuid.toLowerCase(),
		madeAt: c.r.now(),
	};
	deps.out(
		(args.includes("--html") ? renderKitHtml(kit) : renderKitText(kit)).replace(
			/\n$/,
			"",
		),
	);
	// Preboot hosts: the key was shown, so Home stops asking to write it down. A failure here is only told: the key was shown.
	try {
		await c.r.recoveryKeyShown?.();
	} catch (e) {
		deps.err(
			`The note "recovery key not written down yet" could not be cleared (${(e as Error).message}).`,
		);
	}
	return EXIT_OK;
}

// ---- passwd ----

const PASSWD_USAGE =
	"usage: sudo neo-unlock passwd [--recovery-key] [--stdin]   (--stdin: line 1 old password, or the recovery key with --recovery-key; line 2 new password)";

export async function runPasswd(
	args: string[],
	deps: CliDeps,
): Promise<number> {
	if (!checkFlags(deps, args, ["--stdin", "--recovery-key"], PASSWD_USAGE))
		return EXIT_USAGE;
	if (args.includes("--recovery-key")) return runPasswdByKey(args, deps);
	const c = await context(deps);
	if (typeof c === "number") return c;
	const useStdin = args.includes("--stdin");
	if (!deps.stdinIsTty && !useStdin) {
		deps.err(
			"neo-unlock needs a terminal to ask for the passwords (use ssh -t, or --stdin)",
		);
		return EXIT_USAGE;
	}
	// The new header backup is made from the recovery key on the volume: the volume must be open.
	const volume = await volumeProblem(
		deps,
		"Unlock it first (sudo neo-unlock), then change the password.",
	);
	if (volume) {
		deps.err(volume);
		return EXIT_FAILED;
	}
	let oldSecret = "";
	let newSecret = "";
	try {
		const lines = useStdin ? await stdinLines(deps) : [];
		oldSecret = await askSecret(
			deps,
			"Current password: ",
			useStdin ? (lines[0] ?? "") : undefined,
		);
		if (oldSecret === "") {
			deps.err("no password given");
			return EXIT_USAGE;
		}
		if (looksLikeRecoveryKey(oldSecret)) {
			// keyslot 0 cannot be changed with the key of keyslot 1: say which command can, before cryptsetup is asked anything
			deps.err(
				"That is the recovery key, not the password. To set a new password with it, run: sudo neo-unlock passwd --recovery-key",
			);
			return EXIT_USAGE;
		}
		try {
			if (!(await passwordOpens(c, oldSecret))) {
				deps.err("Wrong password.");
				return EXIT_WRONG;
			}
		} catch (e) {
			deps.err((e as Error).message);
			return EXIT_FAILED;
		}
		if (useStdin) {
			newSecret = lines[1] ?? "";
			const problem = newSecretProblem(newSecret);
			if (problem) {
				deps.err(problem);
				return EXIT_USAGE;
			}
		} else {
			newSecret = await readNewSecret(
				(p) => deps.readSecretTty(p),
				(t) => deps.err(t.replace(/\n$/, "")),
			);
		}
		deps.echoOn?.();
		if (newSecret === oldSecret) {
			deps.err("The new password is the same as the current one.");
			return EXIT_USAGE;
		}
		// Keyslot 0 only: the recovery key (keyslot 1) stays. The old password goes to cryptsetup on stdin; the new one is read from a
		// file in a private tmpfs folder, which is overwritten and removed afterwards (cryptsetup takes the second key from a file).
		// From here the keyslots change: a header backup is owed until a new one reads back from the share (Home asks for it).
		const owed = await markHeaderOwed(c.r);
		if (owed) {
			deps.err(owed);
			return EXIT_FAILED;
		}
		const dir = await makePrivateDir(c.r.privateRoot);
		try {
			const newFile = join(dir.path, "new");
			await writeFile(newFile, newSecret, { mode: 0o600 });
			const code = await c.r.cryptsetup(
				[
					"luksChangeKey",
					deviceOf(c.config),
					newFile,
					"--key-slot",
					"0",
					"--key-file=-",
					...PBKDF,
				],
				oldSecret,
			);
			if (code !== 0) {
				deps.err(
					`cryptsetup could not change the password (exit code ${code}). The old password still works.`,
				);
				return EXIT_FAILED;
			}
		} finally {
			await dir.remove();
		}
		// What was typed must now open the disk; if it does not, say so while the old headers are still there.
		if (!(await passwordOpens(c, newSecret))) {
			deps.err(
				"The password was changed, but the new one does not open the disk when tried. Do not reboot: run sudo neo-unlock passwd again, and keep the recovery key at hand.",
			);
			return EXIT_FAILED;
		}
	} catch (e) {
		deps.err(
			e instanceof UnsupportedKeyError || e instanceof Error
				? e.message
				: "could not read the password",
		);
		return EXIT_USAGE;
	} finally {
		oldSecret = "";
		newSecret = "";
	}
	deps.out("The password is changed.");
	return headerBackupAfterChange(c);
}

const SPARE_SLOT = "2";

/**
 * `passwd --recovery-key`: a new password for keyslot 0 when the old one is lost. The recovery key (keyslot 1) authorises every step;
 * keyslot 0 cannot be changed in place with it, so the new password goes into a spare slot first, slot 0 is killed, the new
 * password is added to slot 0 and the spare slot goes. At every point at least two keyslots open the disk, and the recovery key never
 * stops working.
 */
async function runPasswdByKey(args: string[], deps: CliDeps): Promise<number> {
	const c = await context(deps);
	if (typeof c === "number") return c;
	const useStdin = args.includes("--stdin");
	if (!deps.stdinIsTty && !useStdin) {
		deps.err(
			"neo-unlock needs a terminal to ask for the recovery key and the new password (use ssh -t, or --stdin)",
		);
		return EXIT_USAGE;
	}
	const volume = await volumeProblem(
		deps,
		"Unlock it first (sudo neo-unlock, with the recovery key), then run this again.",
	);
	if (volume) {
		deps.err(volume);
		return EXIT_FAILED;
	}
	// In place, pass over, no recovery key: this command makes it (the password is asked, not a key).
	if (c.config.layout === "inplace" && c.r.recoveryKeyFiles) {
		const have = await c.r.material().catch(() => null);
		if (have !== null && have.recoveryKey === null)
			return runMakeRecoveryKey(args, deps, c, c.r.recoveryKeyFiles);
	}
	let keyText = "";
	let newSecret = "";
	let passphrase = "";
	try {
		const lines = useStdin ? await stdinLines(deps) : [];
		keyText = await askSecret(
			deps,
			"Recovery key: ",
			useStdin ? (lines[0] ?? "") : undefined,
		);
		const key = parseRecoveryKey(keyText);
		if (!key) {
			deps.err(
				"That is not a valid recovery key (8 groups of 7 letters and digits).",
			);
			return EXIT_WRONG;
		}
		passphrase = luksSecretOf(keyText);
		try {
			if (!(await passwordOpens(c, passphrase, 1))) {
				deps.err("That recovery key does not open this disk.");
				return EXIT_WRONG;
			}
		} catch (e) {
			deps.err((e as Error).message);
			return EXIT_FAILED;
		}
		if (useStdin) {
			newSecret = lines[1] ?? "";
			const problem = newSecretProblem(newSecret);
			if (problem) {
				deps.err(problem);
				return EXIT_USAGE;
			}
		} else {
			newSecret = await readNewSecret(
				(p) => deps.readSecretTty(p),
				(t) => deps.err(t.replace(/\n$/, "")),
			);
		}
		deps.echoOn?.();
		const device = deviceOf(c.config);
		const step = (verb: string, ...rest: string[]) =>
			c.r.cryptsetup(
				[verb, device, ...rest, "--key-file=-", "--batch-mode"],
				passphrase,
			);
		const owed = await markHeaderOwed(c.r);
		if (owed) {
			deps.err(owed);
			return EXIT_FAILED;
		}
		const dir = await makePrivateDir(c.r.privateRoot);
		try {
			const newFile = join(dir.path, "new");
			await writeFile(newFile, newSecret, { mode: 0o600 });
			const addSpare = () =>
				step("luksAddKey", newFile, "--key-slot", SPARE_SLOT, ...PBKDF);
			let code = await addSpare();
			if (code !== 0) {
				// a spare slot an earlier attempt left behind: clear it and try once more
				await step("luksKillSlot", SPARE_SLOT);
				code = await addSpare();
			}
			if (code !== 0) {
				deps.err(
					`cryptsetup could not add the new password (exit code ${code}). Nothing was changed: the old password and the recovery key work as before.`,
				);
				return EXIT_FAILED;
			}
			code = await step("luksKillSlot", "0");
			if (code !== 0) {
				deps.err(
					`cryptsetup could not remove the old password (exit code ${code}). The new password already opens the disk (from a spare keyslot), and so does the old one: run this again to finish.`,
				);
				return EXIT_FAILED;
			}
			code = await step("luksAddKey", newFile, "--key-slot", "0", ...PBKDF);
			if (code !== 0) {
				deps.err(
					`cryptsetup could not put the new password into its keyslot (exit code ${code}). The old password is gone; the new password already opens the disk (from a spare keyslot) and so does the recovery key. Run this again to finish.`,
				);
				return EXIT_FAILED;
			}
			code = await step("luksKillSlot", SPARE_SLOT);
			if (code !== 0)
				deps.err(
					`The new password is set, but the spare keyslot ${SPARE_SLOT} could not be removed (exit code ${code}); it holds the same new password. Run this again to clear it.`,
				);
		} finally {
			await dir.remove();
		}
		if (
			!(await passwordOpens(c, newSecret, 0)) ||
			!(await passwordOpens(c, passphrase, 1))
		) {
			deps.err(
				"The password was changed, but a check afterwards failed. Do not reboot: run sudo neo-unlock passwd --recovery-key again.",
			);
			return EXIT_FAILED;
		}
	} catch (e) {
		deps.err(
			e instanceof UnsupportedKeyError || e instanceof Error
				? e.message
				: "could not read the recovery key",
		);
		return EXIT_USAGE;
	} finally {
		keyText = "";
		newSecret = "";
		passphrase = "";
	}
	deps.out(
		"The password is changed. The old password no longer opens the disk.",
	);
	return headerBackupAfterChange(c);
}

/**
 * `passwd --recovery-key` on a host that was encrypted IN PLACE and has no recovery key (the pass ended, the password was gone from
 * memory before the key could be added): it makes the recovery key. The password (keyslot 0) is asked, the new key is stored BEFORE it
 * goes into keyslot 1 (a cut loses nothing; a second run reuses the stored key), added, checked, made the recovery key, and the "not
 * written down yet" marker is set. `neo-preboot inplace finish` then finishes the step record, and the header backup is made.
 */
async function runMakeRecoveryKey(
	args: string[],
	deps: CliDeps,
	c: Ctx,
	files: NonNullable<RecoveryDeps["recoveryKeyFiles"]>,
): Promise<number> {
	const useStdin = args.includes("--stdin");
	if (!(await c.r.reencryptEnded?.().catch(() => false))) {
		deps.err(
			"The disk is still being encrypted in the background (or the state of the encryption cannot be read), so the recovery key cannot be made yet. Wait until the encryption has finished, then run this again.",
		);
		return EXIT_FAILED;
	}
	deps.err(
		"This volume has no recovery key yet (the encryption was finished before one could be made). It is made now: you need the password.",
	);
	let secret = "";
	let passphrase = "";
	try {
		secret = useStdin
			? ((await stdinLines(deps))[0] ?? "")
			: await deps.readSecretTty("Password: ");
		deps.echoOn?.();
		if (secret === "") {
			deps.err("no password given");
			return EXIT_USAGE;
		}
		try {
			if (!(await passwordOpens(c, secret, 0))) {
				deps.err("Wrong password.");
				return EXIT_WRONG;
			}
		} catch (e) {
			deps.err((e as Error).message);
			return EXIT_FAILED;
		}
		let dashed = await files.staged();
		if (dashed !== null && !parseRecoveryKey(dashed)) {
			deps.err(
				"The recovery key a cut left in /etc/neo/preboot/recovery/recovery-key.new is not a recovery key. Look at it, remove it, and run this again. Nothing was changed.",
			);
			return EXIT_FAILED;
		}
		if (dashed === null) {
			dashed = formatRecoveryKey(newRecoveryKey());
			await files.stage(dashed);
		}
		passphrase = luksSecretOf(dashed);
		const owed = await markHeaderOwed(c.r);
		if (owed) {
			deps.err(owed);
			return EXIT_FAILED;
		}
		let already = false;
		try {
			already = await passwordOpens(c, passphrase, 1);
		} catch (e) {
			deps.err((e as Error).message);
			return EXIT_FAILED;
		}
		if (!already) {
			const dir = await makePrivateDir(c.r.privateRoot);
			try {
				const newFile = join(dir.path, "new");
				await writeFile(newFile, passphrase, { mode: 0o600 });
				const code = await c.r.cryptsetup(
					[
						"luksAddKey",
						deviceOf(c.config),
						newFile,
						"--key-slot",
						"1",
						"--key-file=-",
						"--batch-mode",
						...PBKDF,
					],
					secret,
				);
				if (code !== 0) {
					deps.err(
						`cryptsetup could not add the recovery key (exit code ${code}). Nothing else was changed; the key is kept in /etc/neo/preboot/recovery/recovery-key.new and the next run uses it.`,
					);
					return EXIT_FAILED;
				}
			} finally {
				await dir.remove();
			}
			let opens = false;
			try {
				opens = await passwordOpens(c, passphrase, 1);
			} catch {
				opens = false;
			}
			if (!opens) {
				deps.err(
					"The recovery key was added but it does not open the disk. Do not reboot: run this again.",
				);
				return EXIT_FAILED;
			}
		}
		await files.commit();
	} catch (e) {
		deps.err(
			e instanceof UnsupportedKeyError || e instanceof Error
				? e.message
				: "could not make the recovery key",
		);
		return EXIT_FAILED;
	} finally {
		secret = "";
		passphrase = "";
	}
	deps.out(
		"The recovery key is made and kept on this host. Show it and write it down: sudo neo-unlock recovery-kit",
	);
	if ((await c.r.finishInplace?.().catch(() => 1)) !== 0)
		deps.err(
			"The finish of the encryption did not complete. Run: sudo neo-preboot inplace finish",
		);
	return headerBackupAfterChange(c);
}

/** What an older header copy is good for after a password change: it takes the old password together with the recovery key (m12). */
const OLD_COPY_NOTE =
	"they would accept the old password together with the recovery key";

/**
 * A new header backup (written, read back from the share and compared), then the marker "a header backup is owed" is cleared, then
 * the older copies go. Nothing is deleted before the new copy reads back. With `changed` the older copies are the ones of the old
 * keyslots; without it (the `header-backup` command) they are only superseded.
 */
async function headerBackupAfterChange(
	c: Ctx,
	changed = true,
): Promise<number> {
	const { deps, r } = c;
	const owed = "Run `sudo neo-unlock header-backup` when the cause is fixed.";
	if (await r.reencryptRunning?.().catch(() => true)) {
		deps.err(`No header backup was made. ${REENCRYPT_NOTE}`);
		return EXIT_FAILED;
	}
	let have: Awaited<ReturnType<RecoveryDeps["material"]>>;
	try {
		have = await r.material();
	} catch (e) {
		deps.err(`No header backup was made: ${(e as Error).message}. ${owed}`);
		return EXIT_FAILED;
	}
	const key = have.recoveryKey ? parseRecoveryKey(have.recoveryKey) : null;
	const store = await r.headerStore();
	const older = changed
		? ` Older header backups, if any, were left in place; ${OLD_COPY_NOTE}.`
		: " Older header backups, if any, were left in place.";
	if (!key || !store) {
		deps.err(
			`${
				!key
					? "No header backup was made: this volume holds no recovery key."
					: "No header backup was made: there is no backup share set up (Backups, Docker)."
			}${older} ${owed}`,
		);
		return EXIT_FAILED;
	}
	let name: string;
	try {
		name = await writeHeaderBackup(
			{
				device: deviceOf(c.config),
				cryptsetup: (a) => r.cryptsetup(a),
				makePrivateDir: () => makePrivateDir(r.privateRoot),
				store,
				now: r.now,
			},
			key,
		);
	} catch (e) {
		deps.err(
			`The new header backup could not be written (${(e as Error).message}).${older} ${owed}`,
		);
		return EXIT_FAILED;
	}
	await r.headerPending?.clear().catch(() => {});
	deps.out(`New header backup: ${name} (${store.where}).`);
	try {
		const removed = await removeOtherHeaderBackups(store, name);
		deps.out(
			removed.length === 0
				? "There were no older header backups."
				: `Deleted ${removed.length} older header backup${removed.length === 1 ? "" : "s"}${changed ? `, which ${OLD_COPY_NOTE}` : ""}. The NAS may keep copies in its snapshots or recycle bin.`,
		);
	} catch (e) {
		deps.err(
			`${(e as Error).message}. Delete ${changed ? `them yourself: ${OLD_COPY_NOTE}` : "them yourself if you like"}.`,
		);
		return EXIT_FAILED;
	}
	return EXIT_OK;
}

// ---- header-backup ----

const HEADER_BACKUP_USAGE = "usage: sudo neo-unlock header-backup [--stdin]";

/**
 * `neo-unlock header-backup`: a fresh encrypted copy of the LUKS header on the NAS, whenever one is wanted (right after the conversion,
 * after a failed copy of `passwd`, after the backup share moved). The password (or the recovery key) is asked for, like any change of
 * what protects the disk.
 */
export async function runHeaderBackup(
	args: string[],
	deps: CliDeps,
): Promise<number> {
	if (!checkFlags(deps, args, ["--stdin"], HEADER_BACKUP_USAGE))
		return EXIT_USAGE;
	const c = await context(deps);
	if (typeof c === "number") return c;
	// Before the password is asked for: the answer would only be "no".
	if (await c.r.reencryptRunning?.().catch(() => true)) {
		deps.err(REENCRYPT_NOTE);
		return EXIT_FAILED;
	}
	const useStdin = args.includes("--stdin");
	if (!deps.stdinIsTty && !useStdin) {
		deps.err(
			"neo-unlock needs a terminal to ask for the password (use ssh -t, or --stdin)",
		);
		return EXIT_USAGE;
	}
	const volume = await volumeProblem(
		deps,
		"Unlock it first (sudo neo-unlock), then run this again.",
	);
	if (volume) {
		deps.err(volume);
		return EXIT_FAILED;
	}
	let secret = "";
	try {
		secret = useStdin
			? ((await stdinLines(deps))[0] ?? "")
			: await deps.readSecretTty("Password: ");
		deps.echoOn?.();
		if (secret === "") {
			deps.err("no password given");
			return EXIT_USAGE;
		}
		if (!(await passwordOpens(c, secret))) {
			deps.err("Wrong password.");
			return EXIT_WRONG;
		}
	} catch (e) {
		deps.err(
			e instanceof UnsupportedKeyError || e instanceof Error
				? e.message
				: "could not read the password",
		);
		return EXIT_FAILED;
	} finally {
		secret = "";
	}
	return headerBackupAfterChange(c, false);
}

// ---- restore-header ----

const RESTORE_USAGE =
	"usage: sudo neo-unlock restore-header <file> [--stdin]   (--stdin: line 1 recovery key, line 2 RESTORE)";

export async function runRestoreHeader(
	args: string[],
	deps: CliDeps,
): Promise<number> {
	const useStdin = args.includes("--stdin");
	const files = args.filter((a) => a !== "--stdin");
	if (files.length !== 1 || files[0]?.startsWith("-")) {
		deps.err(RESTORE_USAGE);
		return EXIT_USAGE;
	}
	const file = files[0] as string;
	const c = await context(deps);
	if (typeof c === "number") return c;
	if (!deps.stdinIsTty && !useStdin) {
		deps.err(
			"neo-unlock needs a terminal to ask for the recovery key (use ssh -t, or --stdin)",
		);
		return EXIT_USAGE;
	}
	// A header written over a volume that is open would be a different disk under a running system.
	if (await deps.deviceOpen()) {
		deps.err(
			"The volume is open. Restore a header only while it is locked: reboot, do not unlock, and run this again.",
		);
		return EXIT_FAILED;
	}
	let encrypted: Buffer;
	try {
		encrypted = await c.r.readFile(file);
	} catch {
		deps.err(`could not read ${file}`);
		return EXIT_FAILED;
	}
	if (encrypted.length > HEADER_MAX_BYTES) {
		deps.err("That file is too large to be a header backup.");
		return EXIT_FAILED;
	}
	const base = file.split("/").at(-1) ?? file;
	if (!HEADER_FILE.test(base))
		deps.err(
			`Note: ${base} is not named like a neod header backup; trying it anyway.`,
		);
	const lines = useStdin ? await stdinLines(deps) : [];
	let keyText = "";
	try {
		keyText = await askSecret(
			deps,
			"Recovery key: ",
			useStdin ? (lines[0] ?? "") : undefined,
		);
	} catch (e) {
		deps.err(
			e instanceof UnsupportedKeyError
				? e.message
				: "could not read the recovery key",
		);
		return EXIT_USAGE;
	}
	deps.echoOn?.();
	const key = parseRecoveryKey(keyText);
	keyText = "";
	if (!key) {
		deps.err(
			"That is not a valid recovery key (8 groups of 7 letters and digits).",
		);
		return EXIT_WRONG;
	}
	let header: Buffer;
	try {
		header = decryptHeader(encrypted, key);
	} catch (e) {
		deps.err((e as Error).message);
		return EXIT_WRONG;
	}
	deps.err(
		`This replaces the LUKS header of the encrypted partition (${c.config.partUuid.toLowerCase()}) with the one in ${base}. After it, only the passwords and the recovery key that were valid when the backup was made open the disk.`,
	);
	const answer = useStdin
		? (lines[1] ?? "")
		: await c.r.readLine("Type RESTORE to go on: ");
	if (answer.trim() !== "RESTORE") {
		deps.err("Not restored.");
		return EXIT_USAGE;
	}
	const dir = await makePrivateDir(c.r.privateRoot);
	try {
		const plain = join(dir.path, "header");
		await writeFile(plain, header, { mode: 0o600 });
		const code = await c.r.cryptsetup([
			"luksHeaderRestore",
			deviceOf(c.config),
			"--header-backup-file",
			plain,
			"--batch-mode",
		]);
		if (code !== 0) {
			deps.err(
				`cryptsetup could not restore the header (exit code ${code}). Nothing was changed if cryptsetup refused the file (it checks the key size and the data offset; the recovery key already ties the file to this host).`,
			);
			return EXIT_FAILED;
		}
	} finally {
		await dir.remove();
	}
	deps.out("The LUKS header is restored. Now unlock with: sudo neo-unlock");
	return EXIT_OK;
}
