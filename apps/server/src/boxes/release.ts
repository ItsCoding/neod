import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	NEO_RELEASE,
	type NeoKeptBuild,
	NeoReleaseManifest,
	NeoRunStatusFile,
	tarballName,
} from "@neo/shared";
import type { UpdateSource } from "./updater.js";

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

/**
 * The signed build of `version` that this host kept after it installed it through the self-update (`neo.update.kept`, the files lie in
 * root's folder `kept/<version>/`): the tarball, the signed manifest and its signature. Box 1 sends exactly these to a box, and the
 * box's own root helper checks the signature. Null when there is no such build: a host installed by hand, or never updated since
 * signed releases, has only the unsigned packed copy, and that one cannot be installed on a box.
 */
export async function signedBuild(o: {
	kept(): Promise<NeoKeptBuild[]>;
	keptDir: string;
	version: string;
	arch?: string;
}): Promise<UpdateSource | null> {
	const arch = releaseArch(o.arch);
	if (!arch) return null;
	let builds: NeoKeptBuild[];
	try {
		builds = await o.kept();
	} catch {
		return null;
	}
	const build = builds.find(
		(b) =>
			b.version === o.version &&
			b.files.tarball === tarballName(o.version, arch),
	);
	if (!build) return null;
	const dir = join(o.keptDir, build.version);
	try {
		const manifestText = await readSmall(
			join(dir, build.files.manifest),
			NEO_RELEASE.MANIFEST_MAX_BYTES,
		);
		const signature = await readSmall(
			join(dir, build.files.signature),
			NEO_RELEASE.SIGNATURE_MAX_BYTES,
		);
		const manifest = NeoReleaseManifest.parse(JSON.parse(manifestText));
		const path = join(dir, build.files.tarball);
		const info = await stat(path);
		// what the root helper checked when it kept the build: a file that no longer fits its manifest is not sent
		if (
			manifest.version !== o.version ||
			manifest.arch !== arch ||
			manifest.file !== build.files.tarball ||
			!info.isFile() ||
			info.size !== manifest.size
		)
			return null;
		return {
			version: manifest.version,
			path,
			sha256: manifest.sha256,
			bytes: manifest.size,
			manifest: manifestText,
			signature,
		};
	} catch {
		return null;
	}
}

async function readSmall(path: string, max: number): Promise<string> {
	const info = await stat(path);
	if (!info.isFile() || info.size < 1 || info.size > max)
		throw new Error("size");
	return await readFile(path, "utf8");
}

/**
 * Whether this host's own update is still going on (root's `status.json` says starting or running). The installer keeps the signed
 * build only after the new release passed its health check, which neod outlives: a box that finds this server on a release a moment
 * after the update waits for the build instead of finding none.
 */
export async function ownUpdateRunning(statusFile: string): Promise<boolean> {
	try {
		const info = await stat(statusFile);
		if (!info.isFile() || info.size > 4096) return false;
		const status = NeoRunStatusFile.parse(
			JSON.parse(await readFile(statusFile, "utf8")),
		);
		return status.state === "starting" || status.state === "running";
	} catch {
		return false;
	}
}
