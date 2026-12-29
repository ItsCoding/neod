import { readFile } from "node:fs/promises";
import {
	type EncryptionStatus,
	InitramfsCheck,
	inplacePending,
	isUnreadableSplitCheck,
	pinnedImageOk,
	UNREADABLE_FILE_REMEDY,
	unlockBuildFailure,
} from "@neo/shared";
import { z } from "zod";
import { PB_CONF, PB_STATE } from "../preboot/paths.js";

// The reboot guard of a preboot host. A reboot makes the machine wait for the password in the unlock environment (initramfs: lock page,
// ssh on port 2222, console). When the image of the kernel that boots next is incomplete, that environment may not come up, and nobody
// at a keyboard means a box that never comes back. `neo-preboot check` writes `check.json` (one verdict per kernel) and `neo-preboot pin`
// writes the kernel GRUB boots next into `pinned`; both are world-readable files of the running system, so neod reads them itself.

export const REBOOT_INCOMPLETE =
	"The unlock environment is incomplete: rebooting now would need a keyboard at the box. Run sudo neo-preboot refresh --now";
/** A build failed, or has to happen (a rollback): the kept image would still unlock, but it may not match this system. */
const rebootBuildFailed = (why: string) =>
	`The unlock environment is not rebuilt (${why}), so a reboot is held back. If something failed, repair it, then run sudo neo-preboot refresh --now`;
/** Said with a failed build when the image of the next boot is outdated too: a power cut boots it, and no guard stops that. */
export const OUTDATED_IMAGE_WARNING =
	"The image that boots next is outdated and may still hold what was taken away (such as a removed ssh key)";
export const REBOOT_OUTDATED =
	"The unlock environment is outdated: it was not rebuilt after its inputs changed and may still hold what was taken away (such as a removed ssh key), so a reboot is held back. Run sudo neo-preboot refresh --now";
/** How `neo-preboot check` begins its reason for an image that a refresh could not replace (`stale_problem` in install/preboot/neo-preboot). */
export const OUTDATED_IMAGE_REASON = "not rebuilt since its inputs changed";
/** Whether the image of the kernel that boots next is held back for no other reason than being outdated: nothing is missing from it. */
export function pinnedImageOnlyOutdated(
	pinned: string | null,
	checks: EncryptionStatus["initramfs"],
): boolean {
	const mine = checks.find((c) => c.kernel === pinned);
	if (!mine || mine.ok || mine.missing.length === 0) return false;
	return mine.missing.every((m) => m.startsWith(OUTDATED_IMAGE_REASON));
}
/**
 * An image of the kernel that boots next with a part missing first (the worse news), then a failed build (the cause of an image that is only
 * outdated), then the outdated image on its own.
 */
function unlockBlocker(
	pinned: string | null,
	checks: EncryptionStatus["initramfs"],
): string | null {
	const outdated = pinnedImageOnlyOutdated(pinned, checks);
	if (!outdated && !pinnedImageOk(pinned, checks)) return REBOOT_INCOMPLETE;
	const failed = unlockBuildFailure(checks);
	if (failed === null) return outdated ? REBOOT_OUTDATED : null;
	const why = rebootBuildFailed(failed);
	return outdated ? `${why}. ${OUTDATED_IMAGE_WARNING}` : why;
}
export const REBOOT_SPLIT =
	"The split of the boot partition is not finished: rebooting now could leave the host unable to start. Finish it with sudo neo-preboot inplace finish, then try again.";
/**
 * Why a reboot is held back while the boot split is "not ok": an unfinished split (`sudo neo-preboot inplace finish` finishes it), or a file of the
 * in-place steps that cannot be read (that file is the thing to look at: the running system does not repair a record, so the split remedy would
 * be a dead end), or null when the split is fine.
 */
export function splitBlocker(
	s: Pick<EncryptionStatus, "initramfs" | "inplaceStep">,
): string | null {
	if (!inplacePending(s).splitUnfinished) return null;
	const bad = s.initramfs.find((c) => c.kernel === "boot-split" && !c.ok);
	if (bad && isUnreadableSplitCheck(bad)) {
		const why = bad.missing[0] ?? "a file of the in-place steps cannot be read";
		return `${why.charAt(0).toUpperCase()}${why.slice(1)}, so a reboot is held back. ${UNREADABLE_FILE_REMEDY}`;
	}
	return REBOOT_SPLIT;
}
export const REBOOT_ARMED_NOTE =
	"An encryption of the system disk is armed: after the reboot the host stops at the unlock page and waits for a new password";
export const REBOOT_SPLIT_ARMED_NOTE =
	"The split of the boot partition is armed: the next reboot makes the root file system smaller and splits /boot. It needs no password, takes a few minutes and must not be interrupted";
export const REBOOT_NOTE =
	"After the reboot the system waits for the password (lock page, ssh port 2222, console)";

export interface GuardPaths {
	conf: string;
	check: string;
	pinned: string;
}

const DEFAULT_PATHS: GuardPaths = {
	conf: PB_CONF,
	check: `${PB_STATE}/check.json`,
	pinned: `${PB_STATE}/pinned`,
};

async function readOrNull(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw e;
	}
}

/** Whether this host has a preboot.conf at all (valid or not: an invalid one is still an encrypted host). */
export async function isPrebootHost(
	paths: Partial<GuardPaths> = {},
): Promise<boolean> {
	try {
		return (await readOrNull(paths.conf ?? DEFAULT_PATHS.conf)) !== null;
	} catch {
		// a file that is there but cannot be read: still an encrypted host (fail closed)
		return true;
	}
}

/**
 * Why a reboot must not happen now, or null. A plain host (no preboot.conf) is never blocked. A preboot host is blocked unless the
 * kernel that boots next has a verdict `ok` in check.json: no pinned kernel, no check.json, no verdict for the pinned kernel, an
 * unreadable file, or `ok: false` all block (nothing is assumed good).
 */
export async function rebootBlocker(
	paths: Partial<GuardPaths> = {},
): Promise<string | null> {
	const p = { ...DEFAULT_PATHS, ...paths };
	if (!(await isPrebootHost(p))) return null;
	try {
		const pinned = (await readOrNull(p.pinned))?.trim() ?? "";
		const text = await readOrNull(p.check);
		if (pinned === "" || text === null) return REBOOT_INCOMPLETE;
		const checks = z.array(InitramfsCheck).safeParse(JSON.parse(text));
		if (!checks.success) return REBOOT_INCOMPLETE;
		return unlockBlocker(pinned, checks.data);
	} catch {
		return REBOOT_INCOMPLETE;
	}
}

/** What the reboot dialog adds on a preboot host. */
export async function rebootNotes(
	paths: Partial<GuardPaths> = {},
): Promise<string[]> {
	return (await isPrebootHost(paths)) ? [REBOOT_NOTE] : [];
}

/**
 * The same guard from the helper's status instead of the files: used where the status service is the source of truth (the mock host has
 * no files, and the real host asks for the states that exist before a preboot.conf does).
 *
 * - An unfinished split of /boot blocks every reboot, encrypted host or not (it exists before the host is encrypted).
 * - A host without a preboot.conf is otherwise never blocked. A status that cannot be read does not block it either (a plain host is
 *   not held back by a helper that is busy); the last answer, when there is one, still decides.
 * - An encrypted host: a status that cannot be read blocks, nothing is assumed good.
 */
export async function rebootBlockerFromStatus(host: {
	status: (o?: { fresh?: boolean }) => Promise<EncryptionStatus>;
	cached?: () => EncryptionStatus | null;
	/** Whether a preboot.conf is there now (the status of a host that has none can be unreadable without that being a block). */
	enabled?: boolean;
}): Promise<string | null> {
	let s: EncryptionStatus;
	try {
		s = await host.status({ fresh: true });
	} catch {
		const last = host.cached?.() ?? null;
		const lastBlock = last === null ? null : splitBlocker(last);
		if (lastBlock !== null) return lastBlock;
		if (host.enabled === false) return null;
		return "The unlock environment could not be checked, so a reboot is not safe now. Try again in a minute, or run sudo neo-preboot check";
	}
	const splitBlock = splitBlocker(s);
	if (splitBlock !== null) return splitBlock;
	if (!s.configured) return null;
	if (s.broken !== null) return REBOOT_INCOMPLETE;
	return unlockBlocker(s.pinnedKernel, s.initramfs);
}

/** What the reboot dialog adds, from the status: encrypted hosts wait for the password, an armed request says so. */
export function rebootNotesFromStatus(host: {
	cached: () => EncryptionStatus | null;
	enabled: boolean;
}): string[] {
	const s = host.cached();
	const notes: string[] = [];
	if (host.enabled || s?.configured) notes.push(REBOOT_NOTE);
	if (s && !s.configured) {
		const pending = inplacePending(s);
		if (pending.encryptArmed) notes.push(REBOOT_ARMED_NOTE);
		if (pending.splitArmed) notes.push(REBOOT_SPLIT_ARMED_NOTE);
	}
	return notes;
}
