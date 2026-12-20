import { createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import {
	chmod,
	type FileHandle,
	open,
	readdir,
	readFile,
	realpath,
	rename,
	unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import { FIXED } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";
import { openConfined, type ResolveFd } from "./paths.js";

/**
 * `statelock.tls.sync`: gives the lock page its certificate (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 3).
 * The page runs before the encrypted volume is open, so its certificate and key cannot live in the volume; Caddy obtains an
 * extra certificate for the panel's own name (never the wildcard), and this operation copies that one certificate and its key
 * from Caddy's file storage to /etc/neo/unlock-tls (root:neo-unlock 0640).
 *
 * The caller names the host name and nothing else; the paths are built here. What keeps the wildcard key from ever leaving the
 * volume: the name must match the strict host name pattern (no `*`, no `_`: Caddy stores the wildcard as `wildcard_.<zone>`),
 * the files are read from `<storage>/certificates/<issuer>/<name>/<name>.{crt,key}` as plain files without following links,
 * their folder is checked to be that very path (no link anywhere on it), the certificate must name exactly that one DNS name
 * and no other, and the key must belong to it. The answer says only whether files were replaced; no key material leaves.
 */

export interface UnlockTlsDeps {
	storageRoot: string;
	outDir: string;
	groupFile: string;
	now: () => number;
	/** Gives a file to root:<gid>; tests replace it (they do not run as root). */
	chown?: (handle: FileHandle, gid: number) => Promise<void>;
	/** Where an open descriptor really points (default /proc/self/fd); tests have no /proc. */
	resolveFd?: ResolveFd;
}

export const defaultUnlockTlsDeps = (): UnlockTlsDeps => ({
	storageRoot: FIXED.caddyStorage,
	outDir: FIXED.unlockTlsDir,
	groupFile: FIXED.group,
	now: () => Date.now(),
});

const MAX_PEM_BYTES = 64 * 1024;
const GROUP = "neo-unlock";

async function readPlain(
	dir: string,
	name: string,
	suffix: string,
	resolveFd?: ResolveFd,
): Promise<Buffer | null> {
	let file: Awaited<ReturnType<typeof openConfined>>;
	try {
		file = await openConfined(dir, name, suffix, resolveFd);
	} catch {
		return null;
	}
	try {
		if (file.size === 0 || file.size > MAX_PEM_BYTES) return null;
		const buffer = Buffer.alloc(file.size);
		const { bytesRead } = await file.handle.read(buffer, 0, file.size, 0);
		return buffer.subarray(0, bytesRead);
	} finally {
		await file.handle.close().catch(() => {});
	}
}

/** The numeric id of the group neo-unlock in /etc/group text, or null. */
export function groupId(text: string, group: string = GROUP): number | null {
	for (const line of text.split("\n")) {
		const [name, , gid] = line.split(":");
		if (name === group && /^[0-9]{1,9}$/.test(gid ?? "")) return Number(gid);
	}
	return null;
}

/** Whether the certificate names exactly `name` (one DNS name, no wildcard, no other) and the key belongs to it. */
export function certificateFits(
	cert: Buffer,
	key: Buffer,
	name: string,
	now: number,
): boolean {
	try {
		const x = new X509Certificate(cert);
		const alt = (x.subjectAltName ?? "").split(",").map((s) => s.trim());
		if (alt.length !== 1 || alt[0] !== `DNS:${name}`) return false;
		if (Date.parse(x.validTo) <= now) return false;
		return x.checkPrivateKey(createPrivateKey(key));
	} catch {
		return false;
	}
}

async function same(path: string, content: Buffer): Promise<boolean> {
	try {
		return (await readFile(path)).equals(content);
	} catch {
		return false;
	}
}

async function writeAtomic(
	dir: string,
	file: string,
	content: Buffer,
	gid: number | null,
	chown?: UnlockTlsDeps["chown"],
): Promise<void> {
	const temp = join(dir, `.${file}.${randomBytes(6).toString("hex")}.tmp`);
	let handle: FileHandle | undefined;
	try {
		handle = await open(
			temp,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
			0o600,
		);
		await handle.writeFile(content);
		if (gid !== null) {
			await (chown ?? ((h, g) => h.chown(0, g)))(handle, gid);
			await handle.chmod(0o640);
		}
		await handle.sync();
		await handle.close();
		handle = undefined;
		await rename(temp, join(dir, file));
	} catch (error) {
		await handle?.close().catch(() => {});
		await unlink(temp).catch(() => {});
		throw error instanceof NeoError
			? error
			: new NeoError(
					"UNAVAILABLE",
					"The unlock certificate could not be written",
				);
	}
}

export function createUnlockTlsModule(
	deps: UnlockTlsDeps,
): OpsModule & { ops: Pick<Handlers, "statelock.tls.sync"> } {
	return {
		unitNames: [],
		ops: {
			async "statelock.tls.sync"({ name }) {
				const certsRoot = join(deps.storageRoot, "certificates");
				let rootReal: string;
				let issuers: string[];
				try {
					rootReal = await realpath(certsRoot);
					issuers = (await readdir(rootReal)).sort();
				} catch {
					return { changed: false, found: false };
				}
				let found: { cert: Buffer; key: Buffer } | null = null;
				for (const issuer of issuers) {
					if (issuer.includes("/") || issuer.startsWith(".")) continue;
					const dir = join(rootReal, issuer, name);
					// No link anywhere on the way: the folder is exactly this path.
					const real = await realpath(dir).catch(() => null);
					if (real !== dir) continue;
					const cert = await readPlain(dir, name, ".crt", deps.resolveFd);
					const key = await readPlain(dir, name, ".key", deps.resolveFd);
					if (cert && key && certificateFits(cert, key, name, deps.now())) {
						found = { cert, key };
						break;
					}
				}
				if (!found) return { changed: false, found: false };

				try {
					await realpath(deps.outDir);
				} catch {
					throw new NeoError(
						"UNAVAILABLE",
						"The unlock certificate folder does not exist (run the neod installer again)",
					);
				}
				const certPath = join(deps.outDir, "cert.pem");
				const keyPath = join(deps.outDir, "key.pem");
				if (
					(await same(certPath, found.cert)) &&
					(await same(keyPath, found.key))
				)
					return { changed: false, found: true };
				const gid = groupId(
					await readFile(deps.groupFile, "utf8").catch(() => ""),
				);
				await writeAtomic(deps.outDir, "key.pem", found.key, gid, deps.chown);
				await writeAtomic(deps.outDir, "cert.pem", found.cert, gid, deps.chown);
				if (gid === null) {
					// No such group: keep the files root-only rather than world-readable.
					await chmod(keyPath, 0o600).catch(() => {});
					await chmod(certPath, 0o600).catch(() => {});
				}
				return { changed: true, found: true };
			},
		},
	};
}
