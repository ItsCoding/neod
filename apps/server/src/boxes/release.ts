import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";

// The packed copy of the installed release that the installer keeps on every host (`/opt/neo/packages/neo-<version>-linux-<arch>
// .tar.gz`, install stage 40). Box 1 gives it to a new box, which installs the same release.

export const DEFAULT_PACKAGES_DIR = "/opt/neo/packages";

export interface PackedRelease {
	/** `neo-<version>-linux-<arch>.tar.gz`, a name inside the packages folder. */
	file: string;
	path: string;
	sha256: string;
	size: number;
	arch: "amd64" | "arm64";
}

/** The release this server runs: `<release>/VERSION`, three folders above this file in a release; null in a source tree. */
export function runningRelease(): string | null {
	try {
		const text = readFileSync(
			new URL("../../../VERSION", import.meta.url),
			"utf8",
		).trim();
		return /^[A-Za-z0-9][A-Za-z0-9._+~-]{0,63}$/.test(text) ? text : null;
	} catch {
		return null;
	}
}

/** The release's own processor type in the names of its files. */
export function releaseArch(
	arch: string = process.arch,
): "amd64" | "arm64" | null {
	return arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : null;
}

const cache = new Map<string, string>();

async function hashFile(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path))
		hash.update(chunk as Buffer);
	return hash.digest("hex");
}

/**
 * The package of `version` for this machine's processor, with its SHA-256 (hashed once per file, size and time). Null when there is
 * none: an install by hand with an old installer leaves no package behind.
 */
export async function packedRelease(o: {
	dir: string;
	version: string;
	arch?: string;
}): Promise<PackedRelease | null> {
	const arch = releaseArch(o.arch);
	if (!arch || !/^[A-Za-z0-9][A-Za-z0-9._+~-]{0,63}$/.test(o.version))
		return null;
	const file = `neo-${o.version}-linux-${arch}.tar.gz`;
	const path = join(o.dir, file);
	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(path);
	} catch {
		return null;
	}
	if (!info.isFile() || info.size === 0) return null;
	const key = `${path}:${info.size}:${info.mtimeMs}`;
	let sha256 = cache.get(key);
	if (!sha256) {
		sha256 = await hashFile(path);
		cache.clear();
		cache.set(key, sha256);
	}
	return { file, path, sha256, size: info.size, arch };
}
