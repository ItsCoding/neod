import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BACKUP_FILE_PATTERN, BackupManifest, NeoError } from "@neo/shared";

// The files of one backup folder and their integrity: `SHA256SUMS` lists every file (the manifest included), the
// manifest names the files a restore needs and repeats their hashes. Verifying recomputes every hash. Only regular
// files are read, never a symlink.

export const MANIFEST_FILE = "manifest.json";
export const SUMS_FILE = "SHA256SUMS";
const SUM_LINE = new RegExp(`^([0-9a-f]{64}) {2}(${BACKUP_FILE_PATTERN})$`);

export const renderSums = (
	entries: { sha256: string; file: string }[],
): string =>
	`${[...entries]
		.sort((a, b) => a.file.localeCompare(b.file))
		.map((e) => `${e.sha256}  ${e.file}`)
		.join("\n")}\n`;

/** `sha256  file` lines; anything else in the file is a refusal (a half-written or edited file). */
export function parseSums(text: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const line of text.split("\n")) {
		if (line === "") continue;
		const match = SUM_LINE.exec(line);
		if (!match)
			throw new NeoError(
				"INVALID",
				"SHA256SUMS has a line that is not a checksum",
			);
		if (out.has(match[2] as string))
			throw new NeoError("INVALID", "SHA256SUMS lists a file twice");
		out.set(match[2] as string, match[1] as string);
	}
	return out;
}

/** SHA-256 of a file, streamed; the path is opened without following a symlink. */
export async function sha256File(
	path: string,
	signal?: AbortSignal,
): Promise<string> {
	const handle = await open(path, OPEN_PLAIN);
	try {
		if (!(await handle.stat()).isFile())
			throw new NeoError(
				"INVALID",
				"A file of this backup is not a plain file",
			);
		const hash = createHash("sha256");
		for await (const chunk of createReadStream(path, {
			fd: handle.fd,
			autoClose: false,
			signal,
		}))
			hash.update(chunk as Buffer);
		return hash.digest("hex");
	} finally {
		await handle.close().catch(() => {});
	}
}

/** `O_NONBLOCK`: a FIFO planted in place of a file is then opened at once, found not to be a regular file and refused. */
const OPEN_PLAIN =
	constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Opens a file of a backup for reading; a symlink in its place is a refusal with a clear message, not an errno. */
async function openPlain(path: string) {
	try {
		return await open(path, OPEN_PLAIN);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOOP")
			throw new NeoError(
				"INVALID",
				"A file of this backup is not a plain file",
			);
		throw error;
	}
}

/**
 * Reads one file of a backup into memory once, refusing a symlink or anything but a regular file, and checks it against
 * the hash the verified manifest records. The folder was verified earlier and may have changed since (it is a share
 * other machines write): what is used is what was read here, never a second walk of the path.
 * `O_NOFOLLOW` covers the last path component only (a swapped parent folder is followed): it is the hash compare that
 * makes that harmless, so keep it in every caller (`copyHashed` below too).
 */
export async function readChecked(
	path: string,
	sha256: string,
	maxBytes = 64 * 1024 * 1024,
): Promise<Buffer> {
	const handle = await openPlain(path);
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.size > maxBytes)
			throw new NeoError(
				"INVALID",
				"A file of this backup is not a plain file",
			);
		const data = await handle.readFile();
		if (createHash("sha256").update(data).digest("hex") !== sha256)
			throw new NeoError(
				"INVALID",
				"The backup changed after it was checked; nothing was restored",
			);
		return data;
	} finally {
		await handle.close().catch(() => {});
	}
}

/**
 * Copies one file of a backup (a disk image) into a new file of this job, reading it once: never through a symlink,
 * only a regular file, hashed while it is copied. The caller compares the hash with the verified manifest and uses the
 * copy, which nobody else can change, for the image check and the upload.
 */
export async function copyHashed(
	from: string,
	to: string,
	signal?: AbortSignal,
): Promise<{ sha256: string; bytes: number }> {
	const source = await openPlain(from);
	try {
		if (!(await source.stat()).isFile())
			throw new NeoError(
				"INVALID",
				"A file of this backup is not a plain file",
			);
		const target = await open(
			to,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW,
			0o600,
		);
		try {
			const hash = createHash("sha256");
			let bytes = 0;
			await pipeline(
				createReadStream(from, { fd: source.fd, autoClose: false }),
				new Transform({
					transform(chunk: Buffer, _encoding, done) {
						hash.update(chunk);
						bytes += chunk.length;
						done(null, chunk);
					},
				}),
				createWriteStream(to, { fd: target.fd, autoClose: false }),
				{ signal },
			);
			return { sha256: hash.digest("hex"), bytes };
		} finally {
			await target.close().catch(() => {});
		}
	} finally {
		await source.close().catch(() => {});
	}
}

/**
 * Every file of the backup folder that the manifest names (`manifest.json` and `SHA256SUMS` are not among them), with the hash
 * it records. A streamed disk (a part of its own in the repository) is no file of the folder and is not listed.
 */
export function manifestEntries(
	m: BackupManifest,
): { file: string; sha256: string }[] {
	return [
		...m.disks
			.filter((d) => d.snapshot === undefined)
			.map((d) => ({ file: d.file, sha256: d.sha256 })),
		{ file: m.domainXml.file, sha256: m.domainXml.sha256 },
		...(m.nvram ? [{ file: m.nvram.file, sha256: m.nvram.sha256 }] : []),
		...(m.tpm?.files.map((f) => ({ file: f.file, sha256: f.sha256 })) ?? []),
	];
}

export async function readManifest(dir: string): Promise<BackupManifest> {
	const info = await lstat(join(dir, MANIFEST_FILE)).catch(() => null);
	if (!info?.isFile() || info.size > 1024 * 1024)
		throw new NeoError("NOT_FOUND", "This backup has no manifest");
	const handle = await open(
		join(dir, MANIFEST_FILE),
		constants.O_RDONLY | constants.O_NOFOLLOW,
	);
	let text: string;
	try {
		text = await handle.readFile("utf8");
	} finally {
		await handle.close().catch(() => {});
	}
	return parseManifestText(text);
}

/** The manifest from its text (a file of a folder backup, or `restic dump` of a snapshot's). */
export function parseManifestText(text: string): BackupManifest {
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw new NeoError(
			"INVALID",
			"The manifest of this backup is not readable",
		);
	}
	const parsed = BackupManifest.safeParse(json);
	if (!parsed.success)
		throw new NeoError("INVALID", "The manifest of this backup is not valid");
	return parsed.data;
}

/** A disk of a v2 backup that is a snapshot of its own in the repository: the caller checks it by streaming it. */
export interface StreamedDisk {
	target: string;
	file: string;
	snapshot: string;
	sha256: string;
	bytes: number;
}

export interface VerifyResult {
	ok: boolean;
	/** One line per problem, naming the file; empty when ok. */
	problems: string[];
	manifest: BackupManifest | null;
	/** The disks that are parts in the repository (not files of the folder): for the caller to check by stream. */
	streamed: StreamedDisk[];
}

/**
 * Recomputes every checksum of a backup folder: `SHA256SUMS` must list exactly the manifest, the files the manifest
 * names and nothing else, the manifest's own hashes must agree with it, no file may be a symlink or an extra, and
 * every file must hash to its entry. A v2 manifest may name disks that are parts of their own in the repository: they are not
 * files of the folder, and are returned in `streamed` for the caller to check by stream. `allowStreamed` says whether the
 * folder may refer to such parts: a snapshot of the repository holds the head, so it does; a plain backup folder (a share
 * anyone can edit) does not, and a manifest there that names a part is a problem.
 */
export async function verifyBackupDir(
	dir: string,
	opts: {
		signal?: AbortSignal;
		onProgress?: (done: number, total: number) => void;
		allowStreamed: boolean;
	},
): Promise<VerifyResult> {
	const problems: string[] = [];
	let manifest: BackupManifest;
	let sums: Map<string, string>;
	try {
		manifest = await readManifest(dir);
		const sumsInfo = await lstat(join(dir, SUMS_FILE)).catch(() => null);
		if (!sumsInfo?.isFile())
			throw new NeoError("NOT_FOUND", "SHA256SUMS is missing");
		const handle = await open(
			join(dir, SUMS_FILE),
			constants.O_RDONLY | constants.O_NOFOLLOW,
		);
		try {
			sums = parseSums(await handle.readFile("utf8"));
		} finally {
			await handle.close().catch(() => {});
		}
	} catch (error) {
		return {
			ok: false,
			problems: [error instanceof Error ? error.message : "unreadable"],
			manifest: null,
			streamed: [],
		};
	}
	const streamed: StreamedDisk[] = [];
	for (const disk of manifest.disks) {
		if (disk.snapshot === undefined) continue;
		if (!opts.allowStreamed)
			problems.push(
				`${disk.file}: a backup folder cannot refer to repository snapshots`,
			);
		// the part's file is named after the disk: the same name restic was given (and nothing else reaches its argument list)
		else if (disk.file !== `${disk.target}.qcow2`)
			problems.push(`${disk.file}: not the file name of disk ${disk.target}`);
		else
			streamed.push({
				target: disk.target,
				file: disk.file,
				snapshot: disk.snapshot,
				sha256: disk.sha256,
				bytes: disk.bytes,
			});
	}
	const expected = new Map<string, string>(
		manifestEntries(manifest).map((e) => [e.file, e.sha256]),
	);
	for (const [file, sha] of expected)
		if (sums.get(file) !== sha)
			problems.push(`${file}: the manifest and SHA256SUMS disagree`);
	for (const file of sums.keys())
		if (file !== MANIFEST_FILE && !expected.has(file))
			problems.push(`${file}: listed in SHA256SUMS but not in the manifest`);
	if (!sums.has(MANIFEST_FILE))
		problems.push("manifest.json: not in SHA256SUMS");

	// Files on disk that nobody lists (a planted file next to the backup).
	const onDisk = new Set<string>();
	const walk = async (rel: string) => {
		for (const entry of await readdir(join(dir, rel), {
			withFileTypes: true,
		})) {
			const name = rel === "" ? entry.name : `${rel}/${entry.name}`;
			if (entry.isDirectory()) await walk(name);
			else onDisk.add(name);
		}
	};
	await walk("");
	for (const file of onDisk)
		if (file !== SUMS_FILE && !sums.has(file))
			problems.push(`${file}: not listed in SHA256SUMS`);

	const files = [...sums.keys()];
	let done = 0;
	for (const file of files) {
		opts.signal?.throwIfAborted();
		const info = await lstat(join(dir, file)).catch(() => null);
		if (!info) problems.push(`${file}: missing`);
		else if (!info.isFile()) problems.push(`${file}: not a regular file`);
		else {
			const actual = await sha256File(join(dir, file), opts.signal).catch(
				() => null,
			);
			if (actual !== sums.get(file)) problems.push(`${file}: checksum differs`);
		}
		opts.onProgress?.(++done, files.length);
	}
	return { ok: problems.length === 0, problems, manifest, streamed };
}
