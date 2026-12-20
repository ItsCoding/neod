import {
	NeoError,
	type ReleaseArch,
	type ReleaseScan,
	ReleaseVersion,
} from "@neo/shared";
import {
	RELEASE_LIMITS,
	type TarLimits,
	type TarSink,
	walkTarGz,
} from "./tar.js";

/** Files a release must hold (a subset of install/release/verify-tarball.sh, the ones the update itself depends on). */
export const REQUIRED_RELEASE_FILES = [
	"neo/VERSION",
	"neo/app/dist/main.js",
	"neo/app/dist/helper/main.js",
	"neo/app/dist/cli/neo.js",
	"neo/app/drizzle/meta/_journal.json",
	"neo/app/templates/blank/package.json",
	"neo/web/index.html",
	"neo/install/install.sh",
	"neo/install/lib.sh",
	"neo/install/stages/40-app.sh",
	"neo/install/stages/90-first-run.sh",
	"neo/node/SHA256SUMS",
] as const;

const NODE_TARBALL = /^neo\/node\/node-v[0-9.]+-linux-(x64|arm64)\.tar\.xz$/;
const SMALL_FILE_BYTES = 64 * 1024;

const refuse = (message: string): NeoError =>
	new NeoError("INVALID", `That is not a neod release: ${message}`);

/** The count of migrations a journal (`drizzle/meta/_journal.json`) lists. */
export function journalCount(text: string): number {
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw refuse("its migration journal is not JSON");
	}
	const entries = (json as { entries?: unknown } | null)?.entries;
	if (!Array.isArray(entries))
		throw refuse("its migration journal has no entries");
	return entries.length;
}

/**
 * Reads the whole archive once (checking every header) and tells what the release is: version, architecture (from the
 * bundled Node, the part that cannot be wrong without the release failing on the host), migrations, size. Only `VERSION`
 * and the journal are kept in memory. Throws INVALID with a plain message for anything that is not a complete release.
 */
export async function scanRelease(
	source: NodeJS.ReadableStream,
	limits: TarLimits = RELEASE_LIMITS,
): Promise<ReleaseScan> {
	const files = new Set<string>();
	let nodeArch: ReleaseArch | null = null;
	let nodeTarballs = 0;
	const small = new Map<string, Buffer[]>();
	const wanted = new Set(["neo/VERSION", "neo/app/drizzle/meta/_journal.json"]);

	const walked = await walkTarGz(
		source,
		(entry) => {
			if (entry.kind === "file" || entry.kind === "hardlink")
				files.add(entry.path);
			const match = NODE_TARBALL.exec(entry.path);
			if (match && entry.kind === "file") {
				nodeTarballs += 1;
				nodeArch = match[1] === "x64" ? "amd64" : "arm64";
			}
			if (entry.kind !== "file" || !wanted.has(entry.path)) return null;
			if (entry.size > SMALL_FILE_BYTES)
				throw refuse(`${entry.path} is larger than expected`);
			const chunks: Buffer[] = [];
			small.set(entry.path, chunks);
			const sink: TarSink = {
				write: (chunk) => void chunks.push(Buffer.from(chunk)),
				end: () => {},
			};
			return sink;
		},
		limits,
	);

	for (const path of REQUIRED_RELEASE_FILES)
		if (!files.has(path))
			throw refuse(`${path.replace(/^neo\//, "")} is missing`);
	if (nodeTarballs !== 1 || nodeArch === null)
		throw refuse(
			"it must hold exactly one bundled Node tarball (node/node-v*-linux-x64|arm64.tar.xz)",
		);
	const versionText = Buffer.concat(small.get("neo/VERSION") ?? [])
		.toString("utf8")
		.replace(/\n$/, "");
	const version = ReleaseVersion.safeParse(versionText);
	if (!version.success) throw refuse("its VERSION file has an unexpected form");
	const migrations = journalCount(
		Buffer.concat(
			small.get("neo/app/drizzle/meta/_journal.json") ?? [],
		).toString("utf8"),
	);
	return {
		version: version.data,
		arch: nodeArch,
		migrations,
		entries: walked.entries,
		unpackedBytes: walked.unpackedBytes,
	};
}
