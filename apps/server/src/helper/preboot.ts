import { createHash } from "node:crypto";
import { lstat, open } from "node:fs/promises";
import {
	CHECK_UNREADABLE,
	EncryptionStatus,
	InitramfsCheck,
	NeoError,
	PartUuid,
	PrebootConfig,
	ReencryptProgress,
	STEP_RECORD_UNREADABLE,
} from "@neo/shared";
import { z } from "zod";
import { redact } from "../jobs/redact.js";
import {
	PB_ATTEMPTS_FILE,
	PB_CONF,
	PB_DIR,
	PB_ESP_JOURNAL,
	PB_REENCRYPT_FILE,
	PB_STATE,
} from "../preboot/paths.js";
import { FIXED, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";

/**
 * The preboot operations (docs/encrypted-state.md): `preboot.status`, `preboot.attempts` and `preboot.refresh`. The status and the
 * attempts are READ-ONLY and take no argument; the refresh runs the one fixed command `neo-preboot refresh --now`.
 *
 * What `preboot.status` reads, and what of it leaves: /etc/neo/preboot.conf (a few settings), `cryptsetup luksDump
 * --dump-json-metadata` of the device named by that file's partition UUID (only the cipher, the key size, the KDF name, the sector size
 * and the numbers of the keyslots are picked out of the answer: salts, digests, areas and everything else stay in the helper), the
 * check results and the pinned kernel under /var/lib/neo-preboot, the progress of the in-place encryption, the saved GRUB entry, how
 * many ssh logins feed the unlock environment (a count), and whether the two recovery key marker files exist. No key, no password, no
 * path of a key and no line of a file leaves. Programs run in transient systemd units outside this helper's sandbox (it has no device
 * nodes), with a fixed path and an argv built here from a validated UUID: nothing of a request reaches a program.
 */

const TEXT_MAX = 256 * 1024;
const DUMP_MAX = 1024 * 1024;
const ATTEMPTS_WINDOW = 1024 * 1024;
const REFRESH_LINES = 50;
const LINE_CHARS = 300;

export interface PrebootDeps {
	/** Starts systemd-run (the only program this module starts itself). */
	run: RunChild;
	systemdRun: string;
	cryptsetup: string;
	grubEditenv: string;
	neoPreboot: string;
	paths: {
		conf: string;
		dir: string;
		state: string;
		attempts: string;
		reencrypt: string;
		/** The copy of the progress that survived a restart. */
		reencryptLast: string;
		/** The step record of an in-place encryption on the ESP. */
		journal: string;
	};
	/** The uid that must own the files read here (0). Tests use their own. */
	rootUid: number;
	now: () => number;
	newId: () => string;
}

export const defaultPrebootDeps = (): PrebootDeps => ({
	run: runChild,
	systemdRun: FIXED.systemdRun,
	cryptsetup: "/usr/sbin/cryptsetup",
	grubEditenv: "/usr/bin/grub-editenv",
	neoPreboot: "/usr/local/sbin/neo-preboot",
	paths: {
		conf: PB_CONF,
		dir: PB_DIR,
		state: PB_STATE,
		attempts: PB_ATTEMPTS_FILE,
		reencrypt: PB_REENCRYPT_FILE,
		reencryptLast: `${PB_STATE}/reencrypt.last.json`,
		journal: `/boot/efi/${PB_ESP_JOURNAL}`,
	},
	rootUid: 0,
	now: Date.now,
	newId: () =>
		createHash("sha256")
			.update(String(Math.random()))
			.digest("hex")
			.slice(0, 8),
});

/**
 * The text of a file root owns: a regular file (not a link), owned by `rootUid`, nobody else may write it, at most `max` bytes (the end
 * of it when `tail`). Absent: null. Anything else throws INVALID: a file someone else could have planted is not read.
 */
export async function readRootFile(
	deps: Pick<PrebootDeps, "rootUid">,
	path: string,
	max: number,
	tail = false,
): Promise<string | null> {
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(path);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new NeoError(
			"INVALID",
			"A file of the unlock environment cannot be read",
		);
	}
	if (!info.isFile() || info.uid !== deps.rootUid || (info.mode & 0o022) !== 0)
		throw new NeoError(
			"INVALID",
			"A file of the unlock environment is not a plain file that only root can write",
		);
	if (info.size > max && !tail)
		throw new NeoError(
			"INVALID",
			"A file of the unlock environment is too large",
		);
	const handle = await open(path, "r");
	try {
		const size = Math.min(info.size, max);
		const buffer = Buffer.alloc(size);
		let read = 0;
		while (read < size) {
			const { bytesRead } = await handle.read(
				buffer,
				read,
				size - read,
				info.size - size + read,
			);
			if (bytesRead === 0) break;
			read += bytesRead;
		}
		return buffer.subarray(0, read).toString("utf8");
	} finally {
		await handle.close().catch(() => {});
	}
}

async function present(deps: PrebootDeps, path: string): Promise<boolean> {
	try {
		const info = await lstat(path);
		return info.isFile() && info.uid === deps.rootUid;
	} catch {
		return false;
	}
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL = /[\u0000-\u001f\u007f]/g;
const oneLine = (s: string, n: number): string =>
	s.replace(CONTROL, " ").trim().slice(0, n);

// ---- the pieces of the status ------------------------------------------------------------------------------------------------

const Segment = z.looseObject({
	type: z.string().optional(),
	encryption: z.string().optional(),
	sector_size: z.number().int().optional(),
});
const Keyslot = z.looseObject({
	key_size: z.number().int().optional(),
	kdf: z.looseObject({ type: z.string().optional() }).optional(),
});
const Dump = z.looseObject({
	keyslots: z.record(z.string(), Keyslot).optional(),
	segments: z.record(z.string(), Segment).optional(),
});

type Device = NonNullable<EncryptionStatus["device"]>;

/** The few numbers of a `luksDump --dump-json-metadata` that the card shows. Everything else of the dump is dropped here. */
export function deviceOf(partUuid: string, dump: string): Device | null {
	let json: unknown;
	try {
		json = JSON.parse(dump);
	} catch {
		return null;
	}
	const parsed = Dump.safeParse(json);
	if (!parsed.success) return null;
	const slots = Object.entries(parsed.data.keyslots ?? {})
		.filter(([n]) => /^[0-9]{1,2}$/.test(n))
		.map(([n, s]) => ({ n: Number(n), s }))
		.filter((x) => x.n <= 31)
		.sort((a, b) => a.n - b.n);
	// During an encryption pass the header lists a second, temporary segment: the first one that is a crypt segment is the volume.
	const segment = Object.entries(parsed.data.segments ?? {})
		.sort(([a], [b]) => Number(a) - Number(b))
		.map(([, s]) => s)
		.find((s) => s.type === "crypt");
	const first = slots[0]?.s;
	return {
		partUuid,
		cipher: oneLine(segment?.encryption ?? "unknown", 60),
		keySize: (first?.key_size ?? 0) * 8,
		pbkdf: oneLine(first?.kdf?.type ?? "unknown", 30),
		sectorSize: segment?.sector_size ?? 0,
		keyslots: slots.map((x) => x.n),
	};
}

/** How the step shows in the step record on the ESP (one flat JSON line, as the shell writes it). */
export const STEP_RECORD_PATTERN = /"step":"([a-z-]{1,40})"/;

/** The `step` of the step record on the ESP (one flat JSON line), or null. */
export function stepOf(text: string | null): string | null {
	const step = text === null ? undefined : STEP_RECORD_PATTERN.exec(text)?.[1];
	return step ?? null;
}

/** The `reason` of the step record (why a refusal happened): one line, cut; null when there is none. */
export function reasonOf(text: string | null): string | null {
	if (text === null) return null;
	try {
		const v = (JSON.parse(text) as { reason?: unknown }).reason;
		if (typeof v !== "string") return null;
		const line = oneLine(v, 200);
		return line === "" ? null : line;
	} catch {
		return null;
	}
}

/** The verdicts of `check.json`. A file that does not parse is "no verdict": the pinned kernel then counts as not ok. */
function checksOf(text: string | null): EncryptionStatus["initramfs"] {
	if (text === null) return [];
	try {
		const parsed = z.array(InitramfsCheck).max(20).safeParse(JSON.parse(text));
		return parsed.success ? parsed.data : [];
	} catch {
		return [];
	}
}

/** `checksOf` that tells a file that does not parse (null) from one that holds no verdict (`[]`). */
function parseChecks(text: string): EncryptionStatus["initramfs"] | null {
	try {
		const parsed = z.array(InitramfsCheck).max(20).safeParse(JSON.parse(text));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/** The verdict a host without a preboot.conf gets for a file of the in-place steps that is there but cannot be read: not ok. */
const unreadableCheck = (
	builtAt: number,
	why: string,
): EncryptionStatus["initramfs"][number] => ({
	kernel: "boot-split",
	ok: false,
	missing: [why],
	builtAt,
});

/** `saved_entry=...` of `grub-editenv list`. */
export function savedEntryOf(text: string): string | null {
	for (const line of text.split("\n")) {
		if (line.startsWith("saved_entry=")) {
			const v = oneLine(line.slice("saved_entry=".length), 200);
			return v === "" ? null : v;
		}
	}
	return null;
}

const PUBLIC_KEY =
	/(^|[ \t])(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]{20,}={0,3}([ \t].*)?$/;
/** The number of lines that hold a public key: only the count leaves. */
export function countLogins(text: string): number {
	return text.split("\n").filter((l) => PUBLIC_KEY.test(l.trim())).length;
}

export function createPrebootModule(deps: PrebootDeps): OpsModule & {
	ops: Pick<
		Handlers,
		"preboot.status" | "preboot.attempts" | "preboot.refresh"
	>;
} {
	let refreshing = false;

	/** A program in a transient unit outside this helper's sandbox; its standard output comes back. */
	async function unit(
		label: string,
		file: string,
		args: string[],
		o: {
			timeoutMs: number;
			maxOutputBytes: number;
			network?: boolean;
			merge?: boolean;
		},
	): Promise<{ code: number | null; stdout: string }> {
		const props = [
			"NoNewPrivileges=yes",
			...(o.network === true ? [] : ["PrivateNetwork=yes"]),
			"PrivateTmp=yes",
			`RuntimeMaxSec=${Math.ceil(o.timeoutMs / 1000)}`,
			// stderr into the same pipe (the lines of the refresh come on both)
			...(o.merge === true ? ["StandardError=inherit"] : []),
		];
		return deps.run({
			file: deps.systemdRun,
			args: [
				"--no-ask-password",
				"--quiet",
				"--pipe",
				"--collect",
				`--unit=neo-preboot-${label}-${deps.newId()}`,
				"--description=neod preboot operation",
				...props.map((p) => `--property=${p}`),
				"--",
				file,
				...args,
			],
			timeoutMs: o.timeoutMs + 10_000,
			maxOutputBytes: o.maxOutputBytes,
			label,
		});
	}

	async function status(): Promise<EncryptionStatus> {
		const empty: EncryptionStatus = {
			configured: false,
			broken: null,
			layout: null,
			device: null,
			reencrypt: null,
			initramfs: [],
			pinnedKernel: null,
			recoveryKeyPresent: false,
			recoveryKeyUnseen: false,
			reencryptOnline: false,
			inplaceStep: null,
			inplaceReason: null,
			grubSavedEntry: null,
			sshLogins: 0,
			sshPort: 2222,
			tailscale: "off",
		};
		let confText: string | null;
		try {
			confText = await readRootFile(deps, deps.paths.conf, 4096);
		} catch (e) {
			return EncryptionStatus.parse({
				...empty,
				configured: true,
				broken: oneLine((e as Error).message, 200),
			});
		}
		const soft = async (path: string, max: number): Promise<string | null> =>
			readRootFile(deps, path, max).catch(() => null);
		/** Absent, readable, or present but not readable (told apart: only an absent file is "nothing"). */
		const strict = async (
			path: string,
			max: number,
		): Promise<
			{ kind: "absent" } | { kind: "bad" } | { kind: "ok"; text: string }
		> => {
			try {
				const text = await readRootFile(deps, path, max);
				return text === null ? { kind: "absent" } : { kind: "ok", text };
			} catch {
				return { kind: "bad" };
			}
		};
		if (confText === null) {
			// No preboot.conf: the host is not encrypted (`configured` stays false), but an in-place encryption starts with steps that
			// come BEFORE the conf exists (the split of /boot, an armed request, a refusal): they are told here, and only these. A plain
			// host has neither file, so this is two `lstat` calls that find nothing.
			//
			// Fail closed (M-d): a file that IS there but cannot be read or understood (not root's, writable by others, too large, no
			// step, no JSON) is not "nothing to report": it is told as an unfinished split, which blocks the reboot and shows on Home.
			// Only an absent file is nothing.
			const [journal, check] = await Promise.all([
				strict(deps.paths.journal, 4096),
				strict(`${deps.paths.state}/check.json`, TEXT_MAX),
			]);
			const unreadable: EncryptionStatus["initramfs"] = [];
			const journalText = journal.kind === "ok" ? journal.text : null;
			if (
				journal.kind === "bad" ||
				(journalText !== null && stepOf(journalText) === null)
			)
				unreadable.push(unreadableCheck(deps.now(), STEP_RECORD_UNREADABLE));
			let checks: EncryptionStatus["initramfs"] = [];
			if (check.kind === "ok") {
				const parsed = parseChecks(check.text);
				if (parsed === null)
					unreadable.push(unreadableCheck(deps.now(), CHECK_UNREADABLE));
				else checks = parsed;
			} else if (check.kind === "bad") {
				unreadable.push(unreadableCheck(deps.now(), CHECK_UNREADABLE));
			}
			return EncryptionStatus.parse({
				...empty,
				inplaceStep: stepOf(journalText),
				inplaceReason: reasonOf(journalText),
				initramfs: [
					...checks.filter((c) => c.kernel === "boot-split"),
					...unreadable,
				].slice(0, 20),
			});
		}
		let conf: PrebootConfig;
		try {
			conf = PrebootConfig.parse(JSON.parse(confText));
		} catch {
			// Present but invalid: still an encrypted host (fail closed), with the reason in words and no content of the file.
			return EncryptionStatus.parse({
				...empty,
				configured: true,
				broken: "preboot.conf is not valid",
			});
		}

		const state = (name: string) => `${deps.paths.state}/${name}`;
		const recovery = (name: string) => `${deps.paths.dir}/recovery/${name}`;

		const [
			checkText,
			pinnedText,
			reText,
			lastText,
			journalText,
			keysText,
			dump,
			grub,
		] = await Promise.all([
			soft(state("check.json"), TEXT_MAX),
			soft(state("pinned"), 256),
			soft(deps.paths.reencrypt, 4096),
			soft(deps.paths.reencryptLast, 4096),
			conf.layout === "inplace" ? soft(deps.paths.journal, 4096) : null,
			soft(`${deps.paths.dir}/authorized_keys`, TEXT_MAX),
			unit(
				"luksdump",
				deps.cryptsetup,
				[
					"luksDump",
					"--dump-json-metadata",
					`/dev/disk/by-partuuid/${PartUuid.parse(conf.partUuid)}`,
				],
				{ timeoutMs: 20_000, maxOutputBytes: DUMP_MAX },
			).catch(() => null),
			unit("grubenv", deps.grubEditenv, ["list"], {
				timeoutMs: 10_000,
				maxOutputBytes: 64 * 1024,
			}).catch(() => null),
		]);

		const initramfs = checksOf(checkText);
		// The progress of this boot, else the copy that survived the restart (the unit has not started yet after a reboot).
		let reencrypt: EncryptionStatus["reencrypt"] = null;
		for (const text of [reText, lastText]) {
			if (text === null || reencrypt !== null) continue;
			try {
				const parsed = ReencryptProgress.safeParse(JSON.parse(text));
				if (parsed.success) reencrypt = parsed.data;
			} catch {
				// not progress
			}
		}
		const pinned = pinnedText?.trim() ?? "";
		return EncryptionStatus.parse({
			configured: true,
			broken: null,
			layout: conf.layout,
			device:
				dump !== null && dump.code === 0
					? deviceOf(conf.partUuid, dump.stdout)
					: null,
			reencrypt,
			initramfs,
			pinnedKernel: pinned === "" ? null : oneLine(pinned, 120),
			recoveryKeyPresent: await present(deps, recovery("recovery-key")),
			recoveryKeyUnseen: await present(deps, recovery("recovery-key.unseen")),
			reencryptOnline:
				dump !== null &&
				dump.code === 0 &&
				/online-reencrypt/.test(dump.stdout),
			inplaceStep: stepOf(journalText),
			inplaceReason: reasonOf(journalText),
			grubSavedEntry:
				grub !== null && grub.code === 0 ? savedEntryOf(grub.stdout) : null,
			sshLogins: keysText === null ? 0 : countLogins(keysText),
			sshPort: conf.sshPort,
			tailscale: conf.tailscale,
		});
	}

	return {
		unitNames: [],
		ops: {
			"preboot.status": status,

			async "preboot.attempts"() {
				const text = await readRootFile(
					deps,
					deps.paths.attempts,
					ATTEMPTS_WINDOW,
					true,
				);
				// A file longer than the window is cut at the front, so the text may start in the middle of a line: the reader skips lines that do not parse.
				return { text };
			},

			async "preboot.refresh"() {
				// The flag is taken before the first await: two calls that arrive together cannot both pass the check.
				if (refreshing)
					throw new NeoError(
						"CONFLICT",
						"The unlock environment is being rebuilt already",
					);
				refreshing = true;
				try {
					if (!(await present(deps, deps.paths.conf)))
						throw new NeoError(
							"CONFLICT",
							"This host has no preboot encryption",
						);
					const out = await unit(
						"refresh",
						deps.neoPreboot,
						["refresh", "--now"],
						{
							// The wait for a refresh that runs already (the path unit fires for the same change) counts too, and there is one build per kernel: on a slow
							// server that is far more than one build. A run that is killed leaves the old image and the reboot held back.
							timeoutMs: 45 * 60_000,
							maxOutputBytes: 256 * 1024,
							network: true,
							merge: true,
						},
					);
					const lines = out.stdout
						.split("\n")
						.map((l) => oneLine(redact(l), LINE_CHARS))
						.filter((l) => l !== "")
						.slice(-REFRESH_LINES);
					return { ok: out.code === 0, lines };
				} finally {
					refreshing = false;
				}
			},
		},
	};
}
