import { readFile } from "node:fs/promises";
import { InitramfsCheck } from "@neo/shared";
import { z } from "zod";
import { PB_CONF, PB_STATE } from "../preboot/paths.js";

// The reboot guard of a preboot host. A reboot makes the machine wait for the password in the unlock environment (initramfs: lock page,
// ssh on port 2222, console). When the image of the kernel that boots next is incomplete, that environment may not come up, and nobody
// at a keyboard means a box that never comes back. `neo-preboot check` writes `check.json` (one verdict per kernel) and `neo-preboot pin`
// writes the kernel GRUB boots next into `pinned`; both are world-readable files of the running system, so neod reads them itself.

export const REBOOT_INCOMPLETE =
	"The unlock environment is incomplete: rebooting now would need a keyboard at the box. Run sudo neo-preboot refresh --now";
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
		const mine = checks.data.find((c) => c.kernel === pinned);
		return mine?.ok === true ? null : REBOOT_INCOMPLETE;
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
