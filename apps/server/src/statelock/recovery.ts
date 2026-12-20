import { createHash, randomBytes } from "node:crypto";

// The recovery kit of the encrypted state (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 4): what the owner keeps
// outside the NUC so that a lost password, a lost host or a damaged LUKS header is not the end of the data. The functions here are
// pure; `neo-unlock recovery-kit` (cli.ts) collects the pieces and prints one of the two renderings.
//
// The recovery key is the passphrase of keyslot 1. It is 32 random bytes plus a 3-byte checksum, shown as 8 groups of 7 base32
// characters (56 characters, 280 bits: the checksum is what lets `neo-unlock restore-header` tell a typo from a wrong key). The
// LUKS passphrase is the 56 characters without the dashes, in upper case (`recoveryPassphrase`); the header backups are encrypted
// with the 32 bytes (`header-backup.ts`).

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const KEY_BYTES = 32;
const CHECK_BYTES = 3;
const GROUP = 7;

function base32(bytes: Buffer): string {
	let bits = 0;
	let value = 0;
	let out = "";
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += ALPHABET[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
	return out;
}

function unbase32(text: string): Buffer | null {
	let bits = 0;
	let value = 0;
	const out: number[] = [];
	for (const ch of text) {
		const i = ALPHABET.indexOf(ch);
		if (i < 0) return null;
		value = (value << 5) | i;
		bits += 5;
		if (bits >= 8) {
			out.push((value >>> (bits - 8)) & 255);
			bits -= 8;
		}
	}
	return Buffer.from(out);
}

const checksum = (key: Buffer): Buffer =>
	createHash("sha256")
		.update("neo-recovery-key")
		.update(key)
		.digest()
		.subarray(0, CHECK_BYTES);

/** A new recovery key: 32 random bytes. */
export const newRecoveryKey = (): Buffer => randomBytes(KEY_BYTES);

/** The 56 characters of a recovery key, without separators (what keyslot 1 holds as its passphrase). */
export function recoveryPassphrase(key: Buffer): string {
	if (key.length !== KEY_BYTES) throw new Error("a recovery key is 32 bytes");
	return base32(Buffer.concat([key, checksum(key)]));
}

/** `XXXXXXX-XXXXXXX-...` (8 groups of 7), as the kit shows it. */
export function formatRecoveryKey(key: Buffer): string {
	const text = recoveryPassphrase(key);
	const groups: string[] = [];
	for (let i = 0; i < text.length; i += GROUP)
		groups.push(text.slice(i, i + GROUP));
	return groups.join("-");
}

/**
 * The 32 bytes of a recovery key typed from the kit: spaces and dashes and case do not matter, a wrong character or a wrong
 * checksum is null. Never throws and never says which character was wrong.
 */
export function parseRecoveryKey(text: string): Buffer | null {
	const compact = text.replace(/[\s-]/g, "").toUpperCase();
	if (compact.length !== ((KEY_BYTES + CHECK_BYTES) * 8) / 5) return null;
	const bytes = unbase32(compact);
	if (!bytes || bytes.length < KEY_BYTES + CHECK_BYTES) return null;
	const key = bytes.subarray(0, KEY_BYTES);
	return checksum(key).equals(
		bytes.subarray(KEY_BYTES, KEY_BYTES + CHECK_BYTES),
	)
		? Buffer.from(key)
		: null;
}

/**
 * What goes to cryptsetup for a typed secret: a recovery key as the kit prints it (dashes, spaces, any case) becomes the 56
 * characters keyslot 1 holds; anything else is the text as typed. One answer per input, so one try is one attempt.
 */
export function luksSecretOf(typed: string): string {
	const key = parseRecoveryKey(typed);
	return key ? recoveryPassphrase(key) : typed;
}

/** True when the text is a well-formed recovery key (the checksum holds). */
export const looksLikeRecoveryKey = (typed: string): boolean =>
	parseRecoveryKey(typed) !== null;

export interface KitMaterial {
	/** The 56-character recovery key, as `formatRecoveryKey` makes it. */
	recoveryKey: string;
	/** The repository password of the restic backups, or null when there is no repository. */
	resticPassword: string | null;
	/** neo's own recovery code (the wrap of its data key), or null when this host does not keep it. */
	neoRecoveryCode: string | null;
	/** The partition's UUID (`/dev/disk/by-partuuid/<it>`). */
	partUuid: string;
	/** When the kit was made (epoch ms). */
	madeAt: number;
}

const date = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const HOW_TO = [
	"Unlock after a boot: open the lock page of the NUC in a browser and type the password, or run `sudo neo-unlock` over SSH or at the keyboard. The recovery key works in both, written as above (the dashes and the case do not matter).",
	"Password lost: unlock with the recovery key (lock page or `sudo neo-unlock`), then run `sudo neo-unlock passwd --recovery-key`: it asks for the recovery key and a new password. Only when the NUC does not start at all: boot a Debian live stick, run `cryptsetup open /dev/disk/by-partuuid/<partition UUID above> neo-state` and type the recovery key without dashes when asked.",
	"Damaged LUKS header: `sudo neo-unlock restore-header <file>` decrypts a header backup with the recovery key and restores it. The copies are the files `neo-luks-header-<date>-<time>.bin.enc` in the folder `neo-luks-header` of the backup share. While the NUC is locked the NAS is not mounted: copy the file to the NUC first (for example with `scp` to `/run`). Use the newest one.",
	"Backups of the stacks and VMs (the repository password above opens all of them): `restic -r <backup folder on the NAS> snapshots` lists them with their times and tags. A VM's snapshots carry the tag `vm:<machine uuid>`: `restic -r <backup folder on the NAS> snapshots --tag vm:<machine uuid>` lists one machine's, and `restic -r <backup folder on the NAS> dump <snapshot id> /vm/domain.xml` shows which machine it is. Restore one chosen snapshot by its id: `restic -r <backup folder on the NAS> restore <snapshot id> --target <folder>`. Do not use `latest`: the newest snapshot can be a backup that was cut short. Before you use a restored VM disk, run `sha256sum -c SHA256SUMS` in `<folder>/vm`: every file must say OK, otherwise take an older snapshot.",
	"Keep this kit away from the NUC (a printout in a drawer, a password manager). Whoever has it and the NAS can read your data.",
] as const;

/** The kit as plain text (to read on a terminal, or to paste into a password manager). */
export function renderKitText(k: KitMaterial): string {
	return [
		"neod recovery kit",
		"================",
		`Made on: ${date(k.madeAt)}`,
		`Encrypted partition (UUID): ${k.partUuid}`,
		"",
		"Recovery key (opens the encrypted disk without the password):",
		`  ${k.recoveryKey}`,
		"",
		"Backup repository password (restic; opens the Docker, VM and export backups on the NAS):",
		`  ${k.resticPassword ?? "(none: no backup repository is set up on this host)"}`,
		"",
		"neod recovery code (restores neod's own secret key):",
		`  ${k.neoRecoveryCode ?? "(not kept on this host: it was shown once when neod was installed; `sudo neo-unlock recovery-kit --new-neo-code` makes a new one)"}`,
		"",
		"How to use it",
		...HOW_TO.map((line, i) => `${i + 1}. ${line}`),
		"",
	].join("\n");
}

const escapeHtml = (text: string): string =>
	text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

/** The kit as one printable page (no script, no external file, one A4 page). */
export function renderKitHtml(k: KitMaterial): string {
	const secret = (label: string, value: string | null, none: string) =>
		`<section><h2>${escapeHtml(label)}</h2><p class="secret">${value === null ? `<span class="none">${escapeHtml(none)}</span>` : escapeHtml(value)}</p></section>`;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>neod recovery kit</title>
<style>
@page { size: A4; margin: 18mm; }
body { font: 12pt/1.45 system-ui, sans-serif; color: #000; background: #fff; }
h1 { font-size: 20pt; margin: 0 0 4pt; }
h2 { font-size: 11pt; margin: 14pt 0 3pt; }
.meta { color: #333; margin: 0 0 8pt; }
.secret { font: 13pt/1.35 ui-monospace, Menlo, monospace; word-break: break-all; border: 1px solid #000; padding: 6pt 8pt; margin: 0; }
.none { font: 11pt system-ui, sans-serif; color: #444; }
ol { padding-left: 18pt; }
li { margin: 0 0 5pt; }
</style>
</head>
<body>
<h1>neod recovery kit</h1>
<p class="meta">This page holds every secret of the disk: print it or save it to a USB stick or a password manager on another computer, never to this host's own disk. (<code>sudo neo-unlock recovery-kit --html &gt; /run/neo-kit.html</code> writes to memory only.)</p>
<p class="meta">Made on ${escapeHtml(date(k.madeAt))}. Encrypted partition (UUID): <code>${escapeHtml(k.partUuid)}</code></p>
${secret("Recovery key (opens the encrypted disk without the password)", k.recoveryKey, "")}
${secret("Backup repository password (restic)", k.resticPassword, "none: no backup repository is set up on this host")}
${secret("neod recovery code", k.neoRecoveryCode, "not kept on this host; run: sudo neo-unlock recovery-kit --new-neo-code")}
<h2>How to use it</h2>
<ol>
${HOW_TO.map((line) => `<li>${escapeHtml(line)}</li>`).join("\n")}
</ol>
</body>
</html>
`;
}
