import { gzipSync } from "node:zlib";

/**
 * Builders of tar archives for tests: ordinary ones, and hostile ones with every field under the test's control (a name
 * with `..`, a link out of the tree, a size that lies, a wrong checksum). Not used by production code.
 */

export interface FixtureEntry {
	name: string;
	/** `0` file, `5` folder, `2` symbolic link, `1` hard link; anything else is written as given (`3` device ...). */
	type?: string;
	content?: Buffer | string;
	linkname?: string;
	mode?: number;
	/** Written into the size field instead of the content's length (a lie). */
	sizeField?: number;
	/** A byte string written as the name field, instead of `name` (invalid UTF-8, control characters). */
	rawName?: Buffer;
	/** Corrupts the checksum field. */
	badChecksum?: boolean;
	/** ustar prefix field. */
	prefix?: string;
}

const octal = (value: number, width: number): Buffer =>
	Buffer.from(`${value.toString(8).padStart(width - 1, "0")}\0`, "latin1");

export function header(entry: FixtureEntry): Buffer {
	const block = Buffer.alloc(512);
	const content =
		entry.content === undefined ? Buffer.alloc(0) : Buffer.from(entry.content);
	const type = entry.type ?? "0";
	(entry.rawName ?? Buffer.from(entry.name)).copy(block, 0, 0, 100);
	octal(entry.mode ?? (type === "5" ? 0o755 : 0o644), 8).copy(block, 100);
	octal(0, 8).copy(block, 108);
	octal(0, 8).copy(block, 116);
	const size =
		type === "0" ? (entry.sizeField ?? content.length) : (entry.sizeField ?? 0);
	octal(size, 12).copy(block, 124);
	octal(0, 12).copy(block, 136);
	block.fill(0x20, 148, 156);
	block.write(type, 156, "latin1");
	if (entry.linkname) Buffer.from(entry.linkname).copy(block, 157, 0, 100);
	block.write("ustar\0", 257, "latin1");
	block.write("00", 263, "latin1");
	block.write("root", 265, "latin1");
	block.write("root", 297, "latin1");
	if (entry.prefix) Buffer.from(entry.prefix).copy(block, 345, 0, 155);
	let sum = 0;
	for (const byte of block) sum += byte;
	if (entry.badChecksum) sum += 7;
	Buffer.from(`${sum.toString(8).padStart(6, "0")}\0 `, "latin1").copy(
		block,
		148,
	);
	return block;
}

const pad = (data: Buffer): Buffer =>
	Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);

/** A GNU long-name record (`L`) for `name`, followed by nothing; put it before the entry it names. */
export function longNameRecord(name: string, type: "L" | "K" = "L"): Buffer {
	const data = Buffer.from(`${name}\0`);
	return Buffer.concat([
		header({ name: "././@LongLink", type, sizeField: data.length }),
		pad(data),
	]);
}

/** A pax extended header (`x`) with the given records. */
export function paxRecord(records: Record<string, string>): Buffer {
	let text = "";
	for (const [key, value] of Object.entries(records)) {
		const body = ` ${key}=${value}\n`;
		let length = body.length + 1;
		while (String(length).length + body.length !== length)
			length = String(length).length + body.length;
		text += `${length}${body}`;
	}
	const data = Buffer.from(text);
	return Buffer.concat([
		header({ name: "PaxHeader", type: "x", sizeField: data.length }),
		pad(data),
	]);
}

export function tarBytes(
	entries: FixtureEntry[],
	options: { endMarker?: boolean; extra?: Buffer[] } = {},
): Buffer {
	const parts: Buffer[] = [];
	for (const entry of entries) {
		parts.push(header(entry));
		const type = entry.type ?? "0";
		if (type === "0" && entry.content !== undefined) {
			const content = Buffer.from(entry.content);
			// A lying size field is the point of some tests: the data still follows with its real length.
			parts.push(pad(content));
		}
	}
	if (options.extra) parts.push(...options.extra);
	if (options.endMarker !== false) parts.push(Buffer.alloc(1024));
	return Buffer.concat(parts);
}

export const gz = (buffer: Buffer): Buffer => gzipSync(buffer);

export interface ReleaseFixtureOptions {
	version?: string;
	arch?: "amd64" | "arm64";
	migrations?: number;
	/** Required paths (relative to neo/) to leave out. */
	omit?: string[];
	/** Entries added to the archive after the release files. */
	extra?: FixtureEntry[];
	/** A second Node tarball (an ambiguous architecture). */
	secondNode?: boolean;
}

/** The entries of a minimal but complete release (the layout `scanRelease` requires). */
export function releaseEntries(
	options: ReleaseFixtureOptions = {},
): FixtureEntry[] {
	const version = options.version ?? "0.0.0-abc1234";
	const arch = options.arch ?? "amd64";
	const nodeArch = arch === "amd64" ? "x64" : "arm64";
	const journal = JSON.stringify({
		version: "7",
		dialect: "sqlite",
		entries: Array.from({ length: options.migrations ?? 28 }, (_, idx) => ({
			idx,
		})),
	});
	const files: Record<string, string> = {
		VERSION: `${version}\n`,
		"app/dist/main.js": "// main\n",
		"app/dist/helper/main.js": "// helper\n",
		"app/dist/cli/neo.js": "// cli\n",
		"app/drizzle/meta/_journal.json": journal,
		"app/templates/blank/package.json": "{}\n",
		"web/index.html": "<html></html>\n",
		"install/install.sh": "#!/usr/bin/env bash\nexit 0\n",
		"install/lib.sh": "# lib\n",
		"install/stages/40-app.sh": "# 40\n",
		"install/stages/90-first-run.sh": "# 90\n",
		"node/SHA256SUMS": "",
		[`node/node-v26.15.0-linux-${nodeArch}.tar.xz`]: "xz",
	};
	if (options.secondNode)
		files[
			`node/node-v26.15.0-linux-${nodeArch === "x64" ? "arm64" : "x64"}.tar.xz`
		] = "xz";
	for (const path of options.omit ?? []) delete files[path];
	const dirs = new Set<string>(["neo"]);
	for (const path of Object.keys(files)) {
		const parts = path.split("/");
		for (let i = 1; i < parts.length; i += 1)
			dirs.add(`neo/${parts.slice(0, i).join("/")}`);
	}
	return [
		...[...dirs].sort().map((name) => ({ name: `${name}/`, type: "5" })),
		...Object.entries(files).map(([path, content]) => ({
			name: `neo/${path}`,
			content,
			mode: path.endsWith(".sh") ? 0o755 : 0o644,
		})),
		...(options.extra ?? []),
	];
}

export const releaseTarGz = (options: ReleaseFixtureOptions = {}): Buffer =>
	gz(tarBytes(releaseEntries(options)));
