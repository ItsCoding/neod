import {
	chmodSync,
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { CloudflareToken, NeoError } from "@neo/shared";

/**
 * The Cloudflare DNS token lives in exactly one place (S4): a file that neo writes and Caddy reads through the
 * `{file.<path>}` placeholder. It is written atomically (a temporary file in the same directory, mode 0640 set on the
 * descriptor before the data is written, then renamed over the old one), so Caddy never reads half a token. The directory
 * is setgid `neo:neo-caddy`, so the file belongs to the group `neo-caddy` without a chown.
 * It is never in the database, in the Caddy configuration, in the environment, in a log, an audit row or an answer.
 */
export function writeTokenFile(file: string, token: string): void {
	// Refused again here: whatever ends up in the file is one line of word characters.
	const checked = CloudflareToken.safeParse(token);
	if (!checked.success)
		throw new NeoError("INVALID", "That is not a Cloudflare API token");
	const dir = dirname(file);
	mkdirSync(dir, { recursive: true, mode: 0o750 });
	const tmp = join(dir, `.cf-dns-token.${process.pid}.${Date.now()}.tmp`);
	const fd = openSync(tmp, "wx", 0o640);
	try {
		// The umask of the service (0077) would have cut the mode already; set what is meant.
		chmodSync(tmp, 0o640);
		writeSync(fd, checked.data);
		fsyncSync(fd);
	} catch (error) {
		closeSync(fd);
		rmSync(tmp, { force: true });
		throw error;
	}
	closeSync(fd);
	renameSync(tmp, file);
}

export function removeTokenFile(file: string): void {
	rmSync(file, { force: true });
}

/** The last four characters, the only part of the token any answer or setting holds. */
export const last4 = (token: string): string => token.slice(-4);

/** Reads the token back for a call to Cloudflare (the only reader besides Caddy); null when there is no valid file. */
export function readTokenFile(file: string): string | null {
	try {
		const parsed = CloudflareToken.safeParse(readFileSync(file, "utf8").trim());
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}
