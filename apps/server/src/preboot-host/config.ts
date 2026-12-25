import { lstatSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { NeoError, PrebootConfig } from "@neo/shared";
import { PB_CONF } from "../preboot/paths.js";
import { isStateLocked, STATE_LOCK_CONFIG_PATH } from "../statelock/config.js";

// The server's view of /etc/neo/preboot.conf (written by install/preboot/lib.sh `pb_conf_write`, see docs/encrypted-state.md). Without the
// file the host is not preboot-encrypted. A file that exists but cannot be parsed is an ERROR here, never "absent": a broken file must not
// make an encrypted host behave like a plain one (`isEncryptedHost` counts it as encrypted, like `isStateLockedOrBroken` does for the lock).

/** The preboot config, or null when the file is absent. Throws `NeoError("INVALID")` on a file that is there but broken. */
export async function readPrebootConfig(
	path: string = PB_CONF,
): Promise<PrebootConfig | null> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new NeoError(
			"INVALID",
			`preboot config ${path} cannot be read: ${(e as Error).message}`,
		);
	}
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw new NeoError("INVALID", `preboot config ${path} is not valid JSON`);
	}
	const parsed = PrebootConfig.safeParse(json);
	if (!parsed.success)
		throw new NeoError(
			"INVALID",
			`preboot config ${path} is invalid: ${parsed.error.issues
				.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`)
				.join("; ")}`,
		);
	return parsed.data;
}

/**
 * Whether a preboot.conf is there right now (valid or not): one `lstat`, so it is cheap enough to ask on every call. Anything but "no
 * such file" counts as there (a file that cannot be looked at is still an encrypted host, fail closed). A host that gets its
 * preboot.conf while neod runs (an in-place encryption is armed) changes its answer without a restart.
 */
export function prebootConfPresent(path: string = PB_CONF): boolean {
	try {
		lstatSync(path);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code !== "ENOENT";
	}
}

export interface EncryptedHostOptions {
	statePath?: string;
	prebootPath?: string;
	/** Hears why a config could not be read (the host still counts as encrypted). */
	onError?: (e: Error) => void;
}

/**
 * True when this host is encrypted: the bind lock is configured, or preboot encryption is configured, or either config file is
 * there but broken (fail closed). neod's start never depends on it throwing.
 */
export async function isEncryptedHost(
	o: EncryptedHostOptions = {},
): Promise<boolean> {
	const onError = o.onError ?? (() => {});
	let encrypted = false;
	try {
		if (await isStateLocked(o.statePath ?? STATE_LOCK_CONFIG_PATH))
			encrypted = true;
	} catch (e) {
		onError(e as Error);
		encrypted = true;
	}
	try {
		if ((await readPrebootConfig(o.prebootPath ?? PB_CONF)) !== null)
			encrypted = true;
	} catch (e) {
		onError(e as Error);
		encrypted = true;
	}
	return encrypted;
}
