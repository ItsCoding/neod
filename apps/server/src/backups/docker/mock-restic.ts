import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import type { RunOnceSpec, RunOnceStreamSpec } from "@neo/host";
import { FILES_ASIDE_SCRIPT } from "../browse/files-aside.js";
import { zipStream } from "../browse/tar-zip.js";
import { ASIDE_SCRIPT } from "../folders/aside.js";
import { MKDIR_LABEL } from "./restic.js";

/** A pattern of `--include` as the path it names: restic reads `\x` as the character x. */
const unescapePattern = (pattern: string): string =>
	pattern.replace(/\\(.)/g, "$1");

/** One header block and the padded data of a tar entry (what the fake `dump --archive tar` writes). */
function tarBlock(name: string, data: Buffer | null, link?: string): Buffer {
	const h = Buffer.alloc(512);
	h.write(name.slice(0, 100), 0);
	h.write(`${(data ? 0o644 : 0o755).toString(8).padStart(7, "0")}\0`, 100);
	h.write("0000000\0", 108);
	h.write("0000000\0", 116);
	h.write(`${(data?.length ?? 0).toString(8).padStart(11, "0")}\0`, 124);
	h.write(
		`${Math.floor(Date.now() / 1000)
			.toString(8)
			.padStart(11, "0")}\0`,
		136,
	);
	h.write("        ", 148);
	h.write(link !== undefined ? "2" : data ? "0" : "5", 156);
	if (link !== undefined) h.write(link.slice(0, 100), 157);
	h.write("ustar\0", 257);
	h.write("00", 263);
	let sum = 0;
	for (const b of h) sum += b;
	h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
	if (!data) return h;
	return Buffer.concat([
		h,
		data,
		Buffer.alloc((512 - (data.length % 512)) % 512),
	]);
}

/** The files under `dir` as `container path -> content` (a bind mounted folder as restic would read it). */
function readTree(dir: string, at: string, out: Map<string, Buffer>): void {
	for (const name of readdirSync(dir)) {
		const host = join(dir, name);
		if (statSync(host).isDirectory()) readTree(host, `${at}/${name}`, out);
		else out.set(`${at}/${name}`, readFileSync(host));
	}
}

// Restic as a fake behind `DockerDriver.runOnce`: the unit tests use it, and so does the mock host (NEO_HOST=mock), so the
// Docker backups can be tried in the panel and in e2e without a repository on a NAS.

export const IMAGE = `restic/restic@sha256:${"a".repeat(64)}`;

export interface FakeSnapshot {
	id: string;
	time: number;
	tags: string[];
	paths: string[];
	/** The `--exclude` patterns of the backup. */
	excludes?: string[];
	/**
	 * The content of a snapshot, `container path -> bytes`: kept for a `backup` of a bind mounted folder, and written back
	 * below the target of a `restore` (restic restores the original paths below `--target`).
	 */
	files?: Map<string, Buffer>;
	/** Links in the content, `container path -> target text` (restic lists them as symlinks; they have no bytes to dump). */
	links?: Map<string, string>;
}

/**
 * One entry of `restic snapshots --json` as restic 0.18 prints it: with the host, the user, the tree, the parent, the program
 * version and the whole `summary`, about 700 characters and more for one snapshot (the first two snapshots fit a line of 2000
 * characters, the third does not: a reader that cuts the line loses the list).
 */
export function realSnapshotEntry(s: FakeSnapshot): Record<string, unknown> {
	const hex = (seed: string): string =>
		createHash("sha256").update(seed).digest("hex");
	const at = new Date(s.time).toISOString().replace("Z", "123456789Z");
	return {
		time: at,
		parent: hex(`parent:${s.id}`),
		tree: hex(`tree:${s.id}`),
		paths: s.paths,
		hostname: "neo-host",
		username: "root",
		program_version: "restic 0.18.1",
		summary: {
			backup_start: at,
			backup_end: at,
			files_new: 12,
			files_changed: 3,
			files_unmodified: 4096,
			dirs_new: 1,
			dirs_changed: 2,
			dirs_unmodified: 512,
			data_blobs: 14,
			tree_blobs: 3,
			data_added: 1_048_576,
			data_added_packed: 524_288,
			total_files_processed: 4111,
			total_bytes_processed: 734_003_200,
		},
		id: s.id,
		short_id: s.id.slice(0, 8),
		tags: s.tags,
		excludes: s.excludes ?? [],
	};
}

export interface ResticCall {
	command: string;
	args: string[];
	spec: RunOnceSpec;
	/** `RESTIC_PASSWORD` as the container would have read it from the env file. */
	password: string | null;
}

/** A restic that keeps its repository in memory and answers the commands the backup jobs use. */
export class FakeRestic {
	repo: { password: string; snapshots: FakeSnapshot[] } | null = null;
	calls: ResticCall[] = [];
	/** Other containers started through `runOnce` (the `sh` that moves content aside). */
	shells: RunOnceSpec[] = [];
	/** What each `forget` was asked: the tag filters, the grouping, the keep policy and the ids. */
	forgets: {
		tagSets: string[][];
		groupBy: string | null;
		keep: Record<string, number>;
		ids: string[];
	}[] = [];
	/** A dry run of a backup, and a diff, print this many lines about unchanged files and folders first (restic -v is that talkative). */
	noiseLines = 0;
	/** A dry run of a backup prints no summary (an output that was cut). */
	noSummary = false;
	/** `snapshots --json` prints its list cut after this many characters (output that is not a whole list; restic never does). */
	cutList: number | undefined = undefined;
	/** `command -> message`: that command prints `Fatal: <message>` and stops with code 1. */
	fail: Record<string, string> = {};
	/** `forget` of an id that is not in the repository fails (restic's "no matching ID found") and removes nothing. */
	strictForget = false;
	/** The shell commands fail with this code. */
	shellCode = 0;
	/** What the container's mount table lists (container paths like `/host/srv/x/usb`): another file system inside a bound folder. */
	mountPoints: string[] = [];
	/** Added to the environment of the script that moves content aside (a test puts a failing `mv` first on `PATH`). */
	shellEnv: Record<string, string> = {};
	/** The containers that make the repository folder (the only writes to a share; neo itself never makes the folder). */
	folderMakes: RunOnceSpec[] = [];
	/** Those containers fail with this code. */
	folderCode = 0;
	/** False: they succeed without making the folder (a test of "neo does not make it itself"). */
	makeFolders = true;
	/** Called as a `backup` runs, before it finishes (to look at the stack while it is stopped). */
	onBackup: ((spec: RunOnceSpec) => Promise<void> | void) | null = null;
	/** Called as a `forget` runs, before it removes anything (to hold it, or to count the ones that run at once). */
	onForget: (() => Promise<void> | void) | null = null;
	onRestore: (() => Promise<void> | void) | null = null;
	private seq = 0;

	constructor(private readonly now: () => number) {}

	snapshotId(): string {
		this.seq += 1;
		return String(this.seq).padStart(8, "0").padEnd(64, "ab");
	}

	seed(snapshot: Omit<FakeSnapshot, "id"> & { id?: string }): FakeSnapshot {
		const made = { ...snapshot, id: snapshot.id ?? this.snapshotId() };
		this.repo?.snapshots.push(made);
		return made;
	}

	/**
	 * Puts `count` older copies of a snapshot into the repository (same tags, paths and content, one hour apart, oldest
	 * first in the returned list): a repository with a long history, as an installation has after a few weeks.
	 */
	seedHistory(of: FakeSnapshot, count: number): FakeSnapshot[] {
		const made: FakeSnapshot[] = [];
		for (let k = count; k >= 1; k--)
			made.push(
				this.seed({
					time: of.time - k * 3_600_000,
					tags: [...of.tags],
					paths: [...of.paths],
					...(of.excludes ? { excludes: [...of.excludes] } : {}),
					...(of.files ? { files: new Map(of.files) } : {}),
					...(of.links ? { links: new Map(of.links) } : {}),
				}),
			);
		return made;
	}

	calledWith(command: string): ResticCall[] {
		return this.calls.filter((c) => c.command === command);
	}

	private runAside(spec: RunOnceSpec): { code: number } {
		const root = mkdtempSync(join(tmpdir(), "neo-aside-"));
		try {
			for (const m of spec.mounts) {
				if (!m.target.startsWith("/host/")) continue;
				const at = join(root, m.target);
				mkdirSync(dirname(at), { recursive: true });
				symlinkSync(m.source, at);
			}
			const table = join(root, "mountinfo");
			writeFileSync(
				table,
				[...spec.mounts.map((m) => m.target), ...this.mountPoints]
					.map(
						(mp, i) =>
							`${i + 30} 1 8:1 / ${mp.replaceAll(" ", "\\040")} rw - ext4 /dev/x rw`,
					)
					.join("\n")
					.concat("\n"),
			);
			const done = spawnSync(
				"sh",
				["-c", spec.args[1] ?? "", ...spec.args.slice(2)],
				{
					env: {
						PATH: "/usr/bin:/bin",
						TMPDIR: root,
						...this.shellEnv,
						NEO_ROOT: root,
						NEO_MOUNTINFO: table,
					},
					encoding: "utf8",
				},
			);
			for (const line of `${done.stdout}${done.stderr}`.split("\n"))
				if (line !== "") spec.onLine(line);
			return { code: done.status ?? 1 };
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}

	/** The script that moves picked files aside runs for real, on a root where `v` is the bound folder or volume. */
	private runFilesAside(spec: RunOnceSpec): { code: number } {
		const mount = spec.mounts.find((m) => m.target === "/v");
		const source =
			mount?.type === "volume"
				? this.volumeDirs.get(mount.source)
				: mount?.source;
		if (!source) return { code: this.shellCode };
		const root = mkdtempSync(join(tmpdir(), "neo-files-aside-"));
		try {
			symlinkSync(source, join(root, "v"));
			const table = join(root, "mountinfo");
			writeFileSync(
				table,
				[...spec.mounts.map((m) => m.target), ...this.mountPoints]
					.map(
						(mp, i) =>
							`${i + 30} 1 8:1 / ${mp.replaceAll(" ", "\\040")} rw - ext4 /dev/x rw`,
					)
					.join("\n")
					.concat("\n"),
			);
			const done = spawnSync(
				"sh",
				["-c", spec.args[1] ?? "", ...spec.args.slice(2)],
				{
					env: {
						PATH: "/usr/bin:/bin",
						TMPDIR: root,
						...this.shellEnv,
						NEO_ROOT: root,
						NEO_MOUNTINFO: table,
					},
					encoding: "utf8",
				},
			);
			for (const line of `${done.stdout}${done.stderr}`.split("\n"))
				if (line !== "") spec.onLine(line);
			return { code: done.status ?? 1 };
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}

	/** The output lines of `ls` (after the options): the snapshot's line and its nodes, or the failure message as a string. */
	private lsLines(rest: string[]): string[] | string {
		const snap = this.repo?.snapshots.find((s) =>
			s.id.startsWith(rest[0] ?? "-"),
		);
		if (!snap) return `snapshot ${rest[0]} not found`;
		const out = [JSON.stringify({ message_type: "snapshot", id: snap.id })];
		const wanted = rest.find((a, k) => k > 0 && !a.startsWith("--")) ?? "/";
		const tree = this.treeOf(snap);
		const nodeLine = (
			path: string,
			dir: boolean,
			size: number,
			link?: string,
		) =>
			JSON.stringify({
				message_type: "node",
				struct_type: "node",
				name: path.slice(path.lastIndexOf("/") + 1),
				type: link !== undefined ? "symlink" : dir ? "dir" : "file",
				...(link !== undefined ? { linktarget: link } : {}),
				path,
				size,
				mtime: new Date(snap.time).toISOString(),
			});
		// restic prints the folder itself, then what is directly in it (one level, unless `--recursive`)
		const recursive = rest.includes("--recursive");
		const here = tree.get(wanted);
		if (wanted !== "/" && here)
			out.push(nodeLine(wanted, here.dir, here.size, here.link));
		if (wanted === "/" || here?.dir) {
			const prefix = wanted === "/" ? "/" : `${wanted}/`;
			for (const [path, node] of [...tree].sort(([a], [b]) =>
				a < b ? -1 : 1,
			)) {
				if (!path.startsWith(prefix) || path === wanted) continue;
				if (!recursive && path.slice(prefix.length).includes("/")) continue;
				out.push(nodeLine(path, node.dir, node.size, node.link));
			}
		}
		return out;
	}

	/** Every folder on the way to a snapshot's paths and files, and the files: what `ls` shows. */
	private treeOf(
		snap: FakeSnapshot,
	): Map<string, { dir: boolean; size: number; link?: string }> {
		const tree = new Map<
			string,
			{ dir: boolean; size: number; link?: string }
		>();
		const ancestors = (path: string) => {
			for (
				let at = path.lastIndexOf("/");
				at > 0;
				at = path.lastIndexOf("/", at - 1)
			)
				tree.set(path.slice(0, at), { dir: true, size: 0 });
		};
		for (const p of snap.paths) {
			tree.set(p, { dir: true, size: 0 });
			ancestors(p);
		}
		for (const [path, data] of snap.files ?? []) {
			tree.set(path, { dir: false, size: data.length });
			ancestors(path);
		}
		for (const [path, link] of snap.links ?? []) {
			tree.set(path, { dir: false, size: 0, link });
			ancestors(path);
		}
		return tree;
	}

	/** The bytes `restic dump` writes for `path`: a file as itself, a folder as a zip or a tar of its files (named below its own name). */
	private dumpBytes(
		snap: FakeSnapshot,
		path: string,
		archive: string,
	): AsyncIterable<Buffer> | null {
		const tree = this.treeOf(snap);
		const node = tree.get(path);
		if (!node) return null;
		if (!node.dir) {
			const data = snap.files?.get(path);
			if (!data) return null;
			// in pieces, as restic writes it: a client that goes away leaves most of it unread
			const pieces: Buffer[] = [];
			for (let at = 0; at < data.length; at += 65536)
				pieces.push(data.subarray(at, at + 65536));
			return Readable.from(pieces.length > 0 ? pieces : [data]);
		}
		const base = path.slice(path.lastIndexOf("/") + 1);
		const below = [...tree.entries()]
			.filter(([p]) => p === path || p.startsWith(`${path}/`))
			.sort(([a], [b]) => (a < b ? -1 : 1));
		const name = (p: string) => `${base}${p.slice(path.length)}`;
		if (archive === "zip")
			return zipStream(
				(async function* () {
					for (const [p, n] of below)
						yield n.dir
							? { name: name(p), dir: true }
							: {
									name: name(p),
									body: Readable.from([snap.files?.get(p) ?? Buffer.alloc(0)]),
								};
				})(),
			);
		const parts: Buffer[] = [];
		for (const [p, n] of below)
			parts.push(
				tarBlock(
					n.dir ? `${name(p)}/` : name(p),
					n.dir || n.link !== undefined
						? null
						: (snap.files?.get(p) ?? Buffer.alloc(0)),
					n.link,
				),
			);
		parts.push(Buffer.alloc(1024));
		return Readable.from([Buffer.concat(parts)]);
	}

	/** The mock host: a backup of a volume holds one small file, so that there is something to browse. */
	synthVolumes = false;
	/** The streams started so far (`dump` of a file or an archive). */
	streams: RunOnceStreamSpec[] = [];
	/** `restic dump` is slow: a test holds the stream until this resolves. */
	holdStream: Promise<void> | null = null;
	/** An `ls` run as a stream waits for this before it prints (a test holds the build of an index while it browses). */
	holdLs: Promise<void> | null = null;
	/** How many streams were killed before they ended. */
	streamKills = 0;
	/**
	 * The `backup --stdin-from-command` runs so far: what came in on the container's standard input. A run that was killed before
	 * the end of its input (`eof` false) made no snapshot, and neither did one whose input ended with another number of bytes.
	 */
	stdinBackups: {
		filename: string;
		tags: string[];
		bytes: number;
		eof: boolean;
		killed: boolean;
		snapshotId: string | null;
	}[] = [];
	/** The folder behind a Docker volume a test wants the aside script to run on (`volume name -> host folder`). */
	volumeDirs = new Map<string, string>();

	/** A `runOnce` whose stdout is data: only `dump` has any; anything else answers with the line output on stderr. */
	runOnceStream = (spec: RunOnceStreamSpec) => {
		this.streams.push(spec);
		const out = new PassThrough();
		const err = new PassThrough();
		let exit: ((code: number | null) => void)[] = [];
		let ended = false;
		let lastCode: number | null = 0;
		let wasEnded: () => void = () => {};
		const endedPromise = new Promise<void>((resolve) => {
			wasEnded = resolve;
		});
		// the container's standard input (`backup --stdin`): what is written to it, until its end
		const received: Buffer[] = [];
		let eof!: () => void;
		const eofPromise = new Promise<void>((resolve) => {
			eof = resolve;
		});
		const stdin = spec.stdin
			? new Writable({
					write(chunk: Buffer, _encoding, callback) {
						received.push(Buffer.from(chunk));
						callback();
					},
					final(callback) {
						eof();
						callback();
					},
				})
			: null;
		stdin?.on("error", () => {});
		const finish = (code: number | null) => {
			if (ended) return;
			ended = true;
			lastCode = code;
			wasEnded();
			out.end();
			err.end();
			for (const cb of exit) cb(code);
			exit = [];
		};
		// restic started through `sh` (which keeps the input open for `--stdin-from-command`): the arguments behind it are restic's
		const args = spec.entrypoint === "sh" ? spec.args.slice(3) : [...spec.args];
		let i = 0;
		while (i < args.length && args[i]?.startsWith("--")) {
			i += args[i] === "--no-lock" || args[i] === "--json" ? 1 : 2;
		}
		const command = args[i] ?? "";
		const rest = args.slice(i + 1);
		const envText = spec.envFile ? readFileSync(spec.envFile, "utf8") : "";
		const password = /^RESTIC_PASSWORD=(.*)$/m.exec(envText)?.[1] ?? null;
		this.calls.push({
			command,
			args,
			spec: { ...spec, onLine: () => {} } as RunOnceSpec,
			password,
		});
		const fail = (message: string) => {
			err.write(`Fatal: ${message}\n`);
			finish(1);
		};
		queueMicrotask(async () => {
			if (!this.repo) return fail("unable to open config file");
			if (password !== this.repo.password)
				return fail("wrong password or no key found");
			if (command === "backup" && rest.includes("--stdin-from-command")) {
				// `backup --stdin-from-command`: one file made of what the command reads from the container's input. neod's command
				// exits non-zero unless that was exactly its last argument's bytes, and restic then saves nothing.
				if (this.fail.backup) return fail(this.fail.backup);
				const tags: string[] = [];
				let filename = "stdin";
				const expected = Number(rest.at(-1));
				for (let k = 0; k < rest.indexOf("--"); k++) {
					if (rest[k] === "--tag") tags.push(rest[++k] as string);
					else if (rest[k] === "--stdin-filename")
						filename = rest[++k] as string;
					else if (rest[k] === "--host") k += 1;
				}
				const record: (typeof this.stdinBackups)[number] = {
					filename,
					tags,
					bytes: 0,
					eof: false,
					killed: false,
					snapshotId: null,
				};
				this.stdinBackups.push(record);
				await Promise.race([eofPromise, endedPromise]);
				record.bytes = received.reduce((sum, c) => sum + c.length, 0);
				if (ended) {
					record.killed = true;
					return;
				}
				record.eof = true;
				const data = Buffer.concat(received);
				if (data.length !== expected)
					return fail("unable to save snapshot: command failed: exit status 1");
				const snapshot: FakeSnapshot = {
					id: this.snapshotId(),
					time: this.now(),
					tags,
					paths: [`/${filename}`],
					files: new Map([[`/${filename}`, data]]),
				};
				this.repo.snapshots.push(snapshot);
				record.snapshotId = snapshot.id;
				out.write('{"message_type":"status","percent_done":1}\n');
				out.write(
					`${JSON.stringify({
						message_type: "summary",
						snapshot_id: snapshot.id,
						data_added: data.length,
					})}\n`,
				);
				finish(0);
				return;
			}
			if (command === "ls") {
				// `ls` as a stream: its lines are the data (the index of a snapshot is read this way)
				const lines = this.lsLines(rest.filter((a) => a !== "--json"));
				if (typeof lines === "string") return fail(lines);
				try {
					await this.holdLs;
					for (const line of lines) {
						if (ended) return;
						out.write(`${line}\n`);
					}
					finish(0);
				} catch {
					finish(1);
				}
				return;
			}
			if (command !== "dump") return fail(`${command} is not a stream`);
			const options = new Map<string, string>();
			const plain: string[] = [];
			for (let k = 0; k < rest.length; k++)
				if (rest[k] === "--archive") options.set("archive", rest[++k] ?? "");
				else plain.push(rest[k] as string);
			const snap = this.repo.snapshots.find((s) =>
				s.id.startsWith(plain[0] ?? "-"),
			);
			if (!snap) return fail(`snapshot ${plain[0]} not found`);
			const source = this.dumpBytes(
				snap,
				plain[1] ?? "",
				options.get("archive") ?? "",
			);
			if (!source) return fail(`path ${plain[1]} not found in the snapshot`);
			try {
				await this.holdStream;
				for await (const chunk of source) {
					if (ended) return;
					if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
				}
				finish(0);
			} catch {
				finish(1);
			}
		});
		return {
			stdout: out,
			stderr: err,
			...(stdin ? { stdin } : {}),
			kill: () => {
				if (ended) return;
				this.streamKills += 1;
				finish(null);
			},
			onExit: (cb: (code: number | null) => void) => {
				if (ended) queueMicrotask(() => cb(lastCode));
				else exit.push(cb);
			},
		};
	};

	runOnce = async (spec: RunOnceSpec): Promise<{ code: number }> => {
		if (spec.labels[MKDIR_LABEL]) {
			// The container that makes the repository folder: it does the mkdir the way `sh -c 'umask 077 && mkdir -p "$1"'` would.
			this.folderMakes.push(spec);
			if (this.folderCode !== 0) {
				spec.onLine("mkdir: can't create directory: Read-only file system");
				return { code: this.folderCode };
			}
			const share = spec.mounts.find((m) => m.target === "/share");
			const path = spec.args[3] ?? "";
			if (this.makeFolders && share && path.startsWith("/share/"))
				mkdirSync(join(share.source, path.slice("/share/".length)), {
					recursive: true,
					mode: 0o700,
				});
			return { code: 0 };
		}
		if (spec.entrypoint) {
			this.shells.push(spec);
			// the script that moves a folder's content aside runs for real, on a root where `host/<path>` is the bound folder
			if (this.shellCode === 0 && spec.args[1] === ASIDE_SCRIPT)
				return this.runAside(spec);
			// the script that moves picked files aside (restore of single files in place)
			if (this.shellCode === 0 && spec.args[1] === FILES_ASIDE_SCRIPT)
				return this.runFilesAside(spec);
			return { code: this.shellCode };
		}
		const args = [...spec.args];
		const pairs = new Map<string, string>();
		let json = false;
		let i = 0;
		while (i < args.length && args[i]?.startsWith("--")) {
			if (args[i] === "--json" || args[i] === "--no-lock") {
				json ||= args[i] === "--json";
				i += 1;
			} else {
				pairs.set(args[i] as string, args[i + 1] ?? "");
				i += 2;
			}
		}
		const command = args[i] ?? "";
		const rest = args.slice(i + 1);
		const envText = spec.envFile ? readFileSync(spec.envFile, "utf8") : "";
		const password = /^RESTIC_PASSWORD=(.*)$/m.exec(envText)?.[1] ?? null;
		this.calls.push({ command, args, spec, password });
		const say = (text: string) => spec.onLine(text);
		const stop = (message: string) => {
			say(`Fatal: ${message}`);
			return { code: 1 };
		};
		if (this.fail[command]) return stop(this.fail[command] as string);

		if (command === "init") {
			if (this.repo)
				return stop("create key failed: config file already exists");
			this.repo = { password: password ?? "", snapshots: [] };
			say("created restic repository");
			return { code: 0 };
		}
		if (!this.repo)
			return stop(
				"unable to open config file: Stat: stat /repo/config: no such file or directory\nIs there a repository at the following location?",
			);
		if (password !== this.repo.password)
			return stop("wrong password or no key found");
		const repo = this.repo;

		switch (command) {
			case "cat":
				say('{"version":2,"id":"fake","chunker_polynomial":"3da3be13a2a4a9"}');
				return { code: 0 };
			case "backup": {
				await this.onBackup?.(spec);
				const tags: string[] = [];
				const paths: string[] = [];
				const excludes: string[] = [];
				let parent: string | null = null;
				let dryRun = false;
				for (let k = 0; k < rest.length; k++) {
					const arg = rest[k] as string;
					if (arg === "--tag") tags.push(rest[++k] as string);
					else if (arg === "--host") k += 1;
					else if (arg === "--parent") parent = rest[++k] as string;
					else if (arg === "--dry-run") dryRun = true;
					else if (arg.startsWith("--exclude="))
						excludes.push(arg.slice("--exclude=".length));
					else if (!arg.startsWith("--")) paths.push(arg);
				}
				const missing = paths.find(
					(p) => !spec.mounts.some((m) => m.target === p),
				);
				if (missing) return stop(`no such file or directory: ${missing}`);
				const snapshot: FakeSnapshot = {
					id: this.snapshotId(),
					time: this.now(),
					tags,
					paths,
					excludes,
				};
				// What a bind mounted folder holds is kept, so a restore can bring it back (volumes have no host folder here).
				const files = new Map<string, Buffer>();
				for (const path of paths) {
					const mount = spec.mounts.find((m) => m.target === path);
					if (mount?.type === "bind" && existsSync(mount.source))
						if (statSync(mount.source).isDirectory())
							readTree(mount.source, path, files);
						else files.set(path, readFileSync(mount.source));
				}
				// the mock host gives every volume a small file, so that a backup of a stack has something to browse
				if (this.synthVolumes)
					for (const path of paths) {
						const mount = spec.mounts.find((m) => m.target === path);
						if (mount?.type === "volume")
							files.set(
								`${path}/data.txt`,
								Buffer.from(`volume ${mount.source}\n`),
							);
					}
				if (dryRun) {
					// what would be saved, not saved: the live files against the parent's
					const before = repo.snapshots.find((s) =>
						s.id.startsWith(parent ?? "-"),
					);
					let added = 0;
					let changed = 0;
					for (let n = 0; n < this.noiseLines; n += 1)
						say(
							JSON.stringify({
								message_type: "verbose_status",
								action: "unchanged",
								item: `/noise/f${n}`,
								data_size: 1,
								data_blobs: 1,
								tree_blobs: 0,
								metadata_size: 0,
							}),
						);
					for (const [path, data] of [...files].sort(([a], [b]) =>
						a < b ? -1 : 1,
					)) {
						const old = before?.files?.get(path);
						const action = !old
							? "new"
							: old.equals(data)
								? "unchanged"
								: "modified";
						if (action === "new") added += 1;
						if (action === "modified") changed += 1;
						if (action !== "unchanged")
							say(
								JSON.stringify({
									message_type: "verbose_status",
									action,
									item: path,
									duration: 0,
									data_size: data.length,
									data_blobs: 1,
									tree_blobs: 0,
									metadata_size: 0,
								}),
							);
					}
					if (this.noSummary) return { code: 0 };
					say(
						JSON.stringify({
							message_type: "summary",
							dry_run: true,
							files_new: added,
							files_changed: changed,
							files_unmodified: 0,
						}),
					);
					return { code: 0 };
				}
				if (files.size > 0) snapshot.files = files;
				repo.snapshots.push(snapshot);
				say('{"message_type":"status","percent_done":0.5}');
				say(
					JSON.stringify({
						message_type: "summary",
						snapshot_id: snapshot.id,
						data_added: 4096,
					}),
				);
				return { code: 0 };
			}
			case "snapshots": {
				// restic: `--tag a,b` wants both tags, and several `--tag` flags are alternatives
				const wanted: string[][] = [];
				// snapshot ids given as arguments narrow the list, as in restic
				const only: string[] = [];
				for (let k = 0; k < rest.length; k++)
					if (rest[k] === "--tag")
						wanted.push((rest[++k] as string).split(","));
					else if (!(rest[k] as string).startsWith("--"))
						only.push(rest[k] as string);
				const list = repo.snapshots
					.filter(
						(s) =>
							(only.length === 0 || only.some((id) => s.id.startsWith(id))) &&
							(wanted.length === 0 ||
								wanted.some((tags) => tags.every((t) => s.tags.includes(t)))),
					)
					.map((s) => realSnapshotEntry(s));
				// restic 0.18 prints `[]` for a list without a snapshot (older ones `null`; both are read as none)
				const text = JSON.stringify(list).slice(0, this.cutList);
				say(json ? text : "ID Time Host Tags Paths");
				return { code: 0 };
			}
			case "forget": {
				await this.onForget?.();
				// the flags of the command: `--tag a,b` wants both tags, several `--tag` are alternatives; the keep flags are a policy
				const tagSets: string[][] = [];
				const keep: Record<string, number> = {};
				const ids: string[] = [];
				let groupBy: string | null = null;
				for (let k = 0; k < rest.length; k++) {
					const arg = rest[k] as string;
					if (arg === "--tag") tagSets.push((rest[++k] as string).split(","));
					else if (arg === "--group-by") groupBy = rest[++k] as string;
					else if (/^--keep-(last|daily|weekly|monthly)$/.test(arg))
						keep[arg.slice(7)] = Number(rest[++k]);
					else if (arg.startsWith("--")) k += arg.includes("=") ? 0 : 1;
					else ids.push(arg);
				}
				const matches = (s: FakeSnapshot) =>
					tagSets.length === 0 ||
					tagSets.some((tags) => tags.every((t) => s.tags.includes(t)));
				this.forgets.push({ tagSets, groupBy, keep, ids });
				if (Object.keys(keep).length > 0) {
					// a policy over one series (`--group-by ''`): the newest `keep-last`, and the newest of each of the last N UTC
					// days, ISO weeks (Monday) and months that have a snapshot
					const series = repo.snapshots
						.filter(matches)
						.sort((a, b) => b.time - a.time);
					const kept = new Set<string>();
					for (const s of series.slice(0, keep.last ?? 0)) kept.add(s.id);
					const buckets = {
						daily: (t: number) => new Date(t).toISOString().slice(0, 10),
						weekly: (t: number) => {
							const d = new Date(t);
							const day = (d.getUTCDay() + 6) % 7;
							return new Date(t - day * 86_400_000).toISOString().slice(0, 10);
						},
						monthly: (t: number) => new Date(t).toISOString().slice(0, 7),
					};
					for (const kind of ["daily", "weekly", "monthly"] as const) {
						const seen = new Set<string>();
						for (const s of series) {
							const key = buckets[kind](s.time);
							if (seen.has(key) || seen.size >= (keep[kind] ?? 0)) continue;
							seen.add(key);
							kept.add(s.id);
						}
					}
					const drop = series.filter((s) => !kept.has(s.id));
					repo.snapshots = repo.snapshots.filter(
						(s) => !drop.some((d) => d.id === s.id),
					);
					say(`keep ${kept.size} snapshots:`);
					say(`removed ${drop.length} snapshots`);
					return { code: 0 };
				}
				const gone = ids.find((id) => !repo.snapshots.some((s) => s.id === id));
				if (this.strictForget && gone)
					return stop(`no matching ID found for prefix "${gone}"`);
				repo.snapshots = repo.snapshots.filter(
					(s) => !(ids.includes(s.id) && matches(s)),
				);
				say(`removed ${ids.length} snapshots`);
				return { code: 0 };
			}
			case "ls": {
				const lines = this.lsLines(rest);
				if (typeof lines === "string") return stop(lines);
				for (const line of lines) say(line);
				return { code: 0 };
			}
			case "diff": {
				const ids = rest.filter((a) => !a.startsWith("--"));
				const [a, b] = ids.map((id) =>
					repo.snapshots.find((s) => s.id.startsWith(id)),
				);
				if (!a || !b) return stop(`snapshot ${ids.join(" ")} not found`);
				const left = a.files ?? new Map<string, Buffer>();
				const right = b.files ?? new Map<string, Buffer>();
				const change = (path: string, modifier: string) =>
					say(JSON.stringify({ message_type: "change", path, modifier }));
				for (let n = 0; n < this.noiseLines; n += 1)
					change(`/noise/d${n}/`, "U");
				for (const path of [
					...new Set([...left.keys(), ...right.keys()]),
				].sort()) {
					const was = left.get(path);
					const now = right.get(path);
					if (!was) change(path, "+");
					else if (!now) change(path, "-");
					else if (!was.equals(now)) change(path, "M");
				}
				say(JSON.stringify({ message_type: "statistics", changed_files: 0 }));
				return { code: 0 };
			}
			case "stats": {
				// `stats --mode raw-data [--tag a,b]`: the bytes of the distinct file contents of the chosen snapshots, plus 1 KiB of
				// metadata for each snapshot, so that a snapshot of the same files adds little and one with new files adds their size
				const wanted: string[][] = [];
				for (let k = 0; k < rest.length; k++)
					if (rest[k] === "--tag")
						wanted.push((rest[++k] as string).split(","));
				const chosen = repo.snapshots.filter(
					(s) =>
						wanted.length === 0 ||
						wanted.some((tags) => tags.every((t) => s.tags.includes(t))),
				);
				const seen = new Set<string>();
				let total = 0;
				for (const s of chosen) {
					total += 1024;
					for (const data of s.files?.values() ?? []) {
						const key = createHash("sha256").update(data).digest("hex");
						if (seen.has(key)) continue;
						seen.add(key);
						total += data.length;
					}
				}
				say(
					json
						? JSON.stringify({
								total_size: total,
								total_file_count: 0,
								total_blob_count: seen.size,
								snapshots_count: chosen.length,
							})
						: `Total Size: ${total} B`,
				);
				return { code: 0 };
			}
			case "dump": {
				const snap = repo.snapshots.find((s) =>
					s.id.startsWith(rest[0] ?? "-"),
				);
				const data = snap?.files?.get(rest[1] ?? "");
				if (!data) return stop(`path ${rest[1]} not found in the snapshot`);
				for (const line of data.toString("utf8").split("\n")) say(line);
				return { code: 0 };
			}
			case "restore": {
				await this.onRestore?.();
				const snap = repo.snapshots.find((s) =>
					s.id.startsWith(rest[0] ?? "-"),
				);
				const target =
					pairs.get("--target") ?? rest[rest.indexOf("--target") + 1];
				const out = spec.mounts.find((m) => m.target === target);
				const include: string[] = [];
				for (let k = 0; k < rest.length; k++)
					if (rest[k] === "--include")
						include.push(unescapePattern(rest[++k] as string));
				const wanted = (path: string) =>
					include.length === 0 ||
					include.some((i) => path === i || path.startsWith(`${i}/`));
				if (snap?.files && out?.type === "bind")
					for (const [path, data] of snap.files) {
						if (!wanted(path)) continue;
						const host = join(out.source, path);
						mkdirSync(dirname(host), { recursive: true });
						writeFileSync(host, data);
					}
				// folders mounted below the target (a restore over live folders): the files land in the folder behind the mount
				if (snap?.files && typeof target === "string")
					for (const mount of spec.mounts) {
						if (mount.type !== "bind" || !mount.target.startsWith(`${target}/`))
							continue;
						const prefix = mount.target.slice(target.length);
						for (const [path, data] of snap.files) {
							if (!wanted(path) || !path.startsWith(`${prefix}/`)) continue;
							const host = join(mount.source, path.slice(prefix.length));
							mkdirSync(dirname(host), { recursive: true });
							writeFileSync(host, data);
						}
					}
				say("restoring");
				return { code: 0 };
			}
			default:
				say(`${command} ok`);
				return { code: 0 };
		}
	};
}
