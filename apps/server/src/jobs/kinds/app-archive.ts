import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
	chmod,
	cp,
	lstat,
	mkdir,
	open,
	readdir,
	rename,
	rm,
	unlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { MountName, NeoError, NormalisedAbsolutePath } from "@neo/shared";
import { z } from "zod";
import { AppName, OFFLOAD_FOLDER } from "../../apps/contract.js";
import { defineJob, type JobContext } from "../service.js";

// An offloaded app's archive (docs/superpowers/specs/2026-12-12-assistant-app-builder-design.md, section 5), written, read and
// removed by a job and not by the server: neo.service sees a share that was mounted when it started as read-only (its mount
// namespace is a copy), while a job unit starts from the host's namespace and is allowed to write exactly `rw`
// (the mechanism of `vm.backup.folder`). The server only decides; this file moves the bytes and checks them.
//
// The archive `<share>/neo-apps/<name>.tar.gz` holds `<name>/` (the app folder) and `files.git/` (the repository of its
// snapshots). `pack` writes it under a part name, lists it and compares the number of entries with what is on disk before it is
// renamed into place (a complete archive that is already there is kept as `<name>.prev.tar.gz`, never overwritten); `unpack`
// extracts into a staging folder beside the app folder, checks what came out (nothing but `<name>/` and `files.git/`, real folders,
// no hard links, no links inside the repository, no git redirects, only files, folders and links), puts the modes of the stacks
// layout on it and only then moves the folders into place and deletes the archive; `remove` deletes the local copies, and is only
// started after a verified `pack`.

const Common = {
	name: AppName,
	/** The share's name, for the sentences of the job only. */
	share: MountName,
	/** `<share folder>/neo-apps/<name>.tar.gz` */
	archive: NormalisedAbsolutePath,
	/** The app folder, `.../<name>`. */
	folder: NormalisedAbsolutePath,
	/** `<state>/.images/<project id>`: `files.git` is inside. */
	repoHome: NormalisedAbsolutePath,
	/** The folders the unit may write: the share folder, the folder that holds the app folder. */
	rw: z.array(NormalisedAbsolutePath).min(1).max(4),
};

export const AppArchiveParams = z.discriminatedUnion("op", [
	z.object({ op: z.literal("pack"), ...Common }),
	z.object({ op: z.literal("unpack"), ...Common }),
	z.object({ op: z.literal("remove"), ...Common }),
]);
export type AppArchiveParams = z.infer<typeof AppArchiveParams>;

const REPO = "files.git";
/** What a repository that came from a share is made to say about itself: nothing it carried is read by git again. */
const SAFE_CONFIG =
	"[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n";

function check(p: AppArchiveParams): void {
	if (
		basename(p.folder) !== p.name ||
		basename(p.archive) !== `${p.name}.tar.gz` ||
		basename(dirname(p.archive)) !== OFFLOAD_FOLDER ||
		p.folder === "/" ||
		p.repoHome === "/" ||
		p.archive === "/"
	)
		throw new NeoError("INVALID", "the archive parameters do not agree");
}

/**
 * Entries below `dir` and `dir` itself (what `tar -t` lists for it): folders, files and links. Sockets are not archived (GNU tar skips
 * them). A pipe or a device is archived by tar but is never accepted on the way back, so it is refused here, by name.
 *
 * `strict` (what came out of an archive): hard links (a file with more than one name), and links where `links` is false, are refused.
 */
async function countTree(
	dir: string,
	opts: { strict?: boolean; links?: boolean } = {},
): Promise<number> {
	let count = 1;
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			count += await countTree(path, opts);
		} else if (entry.isSymbolicLink()) {
			if (opts.strict && opts.links === false)
				throw new NeoError(
					"INVALID",
					`The archive holds a link (${entry.name}) where none is allowed`,
				);
			count += 1;
		} else if (entry.isFile()) {
			if (opts.strict && (await lstat(path)).nlink > 1)
				throw new NeoError(
					"INVALID",
					`The archive holds a hard link (${entry.name})`,
				);
			count += 1;
		} else if (!entry.isSocket()) {
			throw new NeoError(
				"INVALID",
				`${opts.strict ? "The archive holds" : "The app has"} a special file (${entry.name}: a pipe or a device) that cannot be archived`,
			);
		}
	}
	return count;
}

/**
 * The modes of the stacks layout (folders 0775, files 0664 or 0775, the repository 0700 and 0600); links are left alone.
 *
 * Never a special bit in a `chmod`: the job unit has `RestrictSUIDSGID=yes`, which fails any chmod whose mode holds setuid or
 * setgid (EPERM, files and folders). A folder of the app keeps the setgid bit its parent gives it when tar makes it (the stage is
 * in the 2775 folder of the apps, tar runs with umask 002), so a folder is only chmod-ed when it is not 0775 (or 2775) already; a
 * chmod without the bit also clears a setuid or sticky bit that came from the archive. The repository is 0700 exactly.
 */
async function normaliseModes(dir: string, repo: boolean): Promise<void> {
	const want = repo ? 0o700 : 0o775;
	const have = (await lstat(dir)).mode & 0o7777;
	if (have !== want && (repo || have !== (want | 0o2000)))
		await chmod(dir, want);
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) await normaliseModes(path, repo);
		else if (entry.isFile()) {
			const executable = ((await lstat(path)).mode & 0o100) !== 0;
			await chmod(path, repo ? 0o600 : executable ? 0o775 : 0o664);
		}
	}
}

/** Where git would be sent by a repository that came from a share: all of it is refused. */
const GIT_REDIRECTS = [
	"commondir",
	"shallow",
	join("info", "grafts"),
	join("objects", "info", "alternates"),
	join("objects", "info", "http-alternates"),
];

const exists = (path: string) =>
	lstat(path).then(
		() => true,
		() => false,
	);

/** Runs tar and hands stdout to `onData`; a failure carries the first line of stderr. */
function tar(
	args: string[],
	signal: AbortSignal,
	onData?: (chunk: Buffer) => void,
	/** Extract with umask 002 (folders 0775, which take the setgid bit of their parent) instead of the unit's 0077. */
	groupWritable = false,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const [command, argv]: [string, string[]] = groupWritable
			? ["sh", ["-c", 'umask 002 && exec tar "$@"', "tar", ...args]]
			: ["tar", args];
		const child = spawn(command, argv, {
			// macOS: no AppleDouble files for extended attributes
			env: { ...process.env, COPYFILE_DISABLE: "1", LC_ALL: "C" },
			stdio: ["ignore", onData ? "pipe" : "ignore", "pipe"],
			signal,
		});
		let stderr = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < 4000) stderr += chunk.toString("utf8");
		});
		if (onData) child.stdout?.on("data", onData);
		child.on("error", (error) =>
			reject(
				new NeoError(
					"UNAVAILABLE",
					`tar could not run: ${error.message.slice(0, 200)}`,
				),
			),
		);
		child.on("close", (code) => {
			if (code === 0) return resolve();
			reject(
				new NeoError(
					"INVALID",
					`tar failed: ${
						stderr
							.split("\n")
							.find((l) => l.trim() !== "")
							?.trim() ?? `exit ${code}`
					}`,
				),
			);
		});
	});
}

/** `<name>.prev.tar.gz` beside `<name>.tar.gz`. */
const previousOf = (archive: string): string =>
	archive.replace(/\.tar\.gz$/, ".prev.tar.gz");

/** How many entries the archive lists. */
async function listed(archive: string, signal: AbortSignal): Promise<number> {
	let lines = 0;
	await tar(["-tzf", archive], signal, (chunk) => {
		for (const byte of chunk) if (byte === 10) lines += 1;
	});
	return lines;
}

async function pack(
	ctx: JobContext<Extract<AppArchiveParams, { op: "pack" }>>,
): Promise<Record<string, unknown>> {
	const p = ctx.params;
	const withRepo = await exists(join(p.repoHome, REPO));
	const part = `${p.archive}.part-${randomBytes(4).toString("hex")}`;
	ctx.step(0, "running");
	try {
		await mkdir(dirname(p.archive), { recursive: true, mode: 0o755 });
		await tar(
			[
				"-czf",
				part,
				"-C",
				dirname(p.folder),
				p.name,
				...(withRepo ? ["-C", p.repoHome, REPO] : []),
			],
			ctx.signal,
		);
		ctx.step(0, "done");
		ctx.step(1, "running");
		const expected =
			(await countTree(p.folder)) +
			(withRepo ? await countTree(join(p.repoHome, REPO)) : 0);
		const found = await listed(part, ctx.signal);
		if (found !== expected)
			throw new NeoError(
				"INVALID",
				`The archive lists ${found} entries but the app has ${expected}`,
			);
		ctx.step(1, "done");
		ctx.step(2, "running");
		// A complete archive that is already there is never overwritten: it becomes `<name>.prev.tar.gz` (the one before it goes)
		// and the new one takes its name. A failure above this line leaves it as it was.
		if (await exists(p.archive)) await rename(p.archive, previousOf(p.archive));
		await rename(part, p.archive);
		ctx.step(2, "done");
		return { entries: found };
	} catch (error) {
		await rm(part, { force: true }).catch(() => {});
		throw error;
	}
}

/**
 * Puts an archive back. The archive came from a share, so nobody's word counts but what is on disk after the extraction: tar runs
 * without the archive's owners and modes, and the staging folder must hold exactly the app folder and (if there is one) the
 * repository, as real folders, with no hard link, no link inside the repository, no pipe or device, and none of the files that
 * send git elsewhere. Only then are the modes of the stacks layout put on it and the folders moved into place.
 *
 * An app that is `offloaded` may still have what a half-failed `remove` left: that folder is moved aside
 * (`.neo-leftover-<name>-<time>`, beside the app folder), never deleted and never a reason to refuse.
 */
async function unpack(
	ctx: JobContext<Extract<AppArchiveParams, { op: "unpack" }>>,
): Promise<Record<string, unknown>> {
	const p = ctx.params;
	ctx.step(0, "running");
	if (!(await exists(p.archive)))
		throw new NeoError(
			"NOT_FOUND",
			`The archive of ${p.name} is missing on ${p.share}.`,
		);
	ctx.step(0, "done");
	ctx.step(1, "running");
	const stage = join(
		dirname(p.folder),
		`.neo-load-${p.name}-${randomBytes(4).toString("hex")}`,
	);
	await mkdir(stage, { recursive: true, mode: 0o700 });
	try {
		await tar(
			[
				"-xzf",
				p.archive,
				"-C",
				stage,
				"--no-same-owner",
				"--no-same-permissions",
			],
			ctx.signal,
			undefined,
			true,
		);
		const top = await readdir(stage);
		const extra = top.filter((n) => n !== p.name && n !== REPO);
		if (extra.length > 0)
			throw new NeoError(
				"INVALID",
				`The archive of ${p.name} holds more than the app and its history (${extra.slice(0, 3).join(", ")}); nothing was loaded back`,
			);
		if (!top.includes(p.name))
			throw new NeoError(
				"INVALID",
				`The archive of ${p.name} holds no app files`,
			);
		const appDir = join(stage, p.name);
		const repoDir = join(stage, REPO);
		const withRepo = top.includes(REPO);
		for (const dir of withRepo ? [appDir, repoDir] : [appDir])
			if (!(await lstat(dir)).isDirectory())
				throw new NeoError(
					"INVALID",
					`${basename(dir)} in the archive of ${p.name} is not a folder; nothing was loaded back`,
				);
		const expected =
			(await countTree(appDir, { strict: true })) +
			(withRepo ? await countTree(repoDir, { strict: true, links: false }) : 0);
		const found = await listed(p.archive, ctx.signal);
		if (found !== expected)
			throw new NeoError(
				"INVALID",
				`The archive lists ${found} entries but ${expected} were unpacked`,
			);
		if (withRepo)
			for (const redirect of GIT_REDIRECTS)
				if (await exists(join(repoDir, redirect)))
					throw new NeoError(
						"INVALID",
						`The history in the archive of ${p.name} points git somewhere else (${redirect}); nothing was loaded back`,
					);
		ctx.step(1, "done");
		ctx.step(2, "running");
		await normaliseModes(appDir, false);
		if (withRepo) {
			await normaliseModes(repoDir, true);
			// The repository is not trusted: its own config is what git would read first, so it is replaced (written new, not
			// through whatever was there) and its hooks are dropped before any git command sees it.
			await rm(join(repoDir, "hooks"), { recursive: true, force: true });
			const config = join(repoDir, "config");
			await unlink(config).catch(() => {});
			const handle = await open(
				config,
				constants.O_WRONLY |
					constants.O_CREAT |
					constants.O_EXCL |
					constants.O_NOFOLLOW,
				0o600,
			);
			try {
				await handle.writeFile(SAFE_CONFIG);
			} finally {
				await handle.close();
			}
		}
		const stamp = Date.now();
		let leftover: string | null = null;
		const present = await lstat(p.folder).catch(() => null);
		if (present) {
			const empty =
				present.isDirectory() && (await readdir(p.folder)).length === 0;
			if (empty) await rm(p.folder, { recursive: true });
			else {
				leftover = join(dirname(p.folder), `.neo-leftover-${p.name}-${stamp}`);
				await rename(p.folder, leftover);
			}
		}
		await rename(appDir, p.folder);
		if (withRepo) {
			await mkdir(p.repoHome, { recursive: true, mode: 0o700 });
			const target = join(p.repoHome, REPO);
			if (await exists(target))
				await rename(target, join(p.repoHome, `${REPO}.neo-leftover-${stamp}`));
			// another file system than the app folder's: a copy, not a rename
			await cp(repoDir, target, {
				recursive: true,
				preserveTimestamps: true,
				verbatimSymlinks: true,
			});
		}
		await unlink(p.archive);
		await rm(previousOf(p.archive), { force: true });
		ctx.step(2, "done");
		return { entries: found, leftover };
	} finally {
		await rm(stage, { recursive: true, force: true }).catch(() => {});
	}
}

async function remove(
	ctx: JobContext<Extract<AppArchiveParams, { op: "remove" }>>,
): Promise<Record<string, unknown>> {
	const p = ctx.params;
	ctx.step(0, "running");
	// `rm` never follows a link: a link as the folder goes, its target stays. Both are tried even when the first fails (a file
	// the unit may not delete), and the first failure is the answer: what is left is the caller's to report, the archive is whole.
	const failures: unknown[] = [];
	for (const path of [p.folder, p.repoHome])
		await rm(path, { recursive: true, force: true }).catch((error) =>
			failures.push(error),
		);
	if (failures.length > 0)
		throw new NeoError(
			"INVALID",
			`Some local files of ${p.name} could not be removed: ${failures[0] instanceof Error ? failures[0].message.slice(0, 200) : "unknown reason"}`,
		);
	ctx.step(0, "done");
	return {};
}

export const appArchiveJob = defineJob<AppArchiveParams>({
	kind: "app.archive",
	params: AppArchiveParams,
	steps: (p) =>
		p.op === "pack"
			? ["Write the archive", "Check the archive", "Put it in place"]
			: p.op === "unpack"
				? ["Look for the archive", "Unpack and check", "Put the files back"]
				: ["Remove the local copies"],
	target: (p) => p.name,
	offline: true,
	readWritePaths: (p) => p.rw,
	async run(ctx) {
		check(ctx.params);
		switch (ctx.params.op) {
			case "pack":
				return pack(ctx as never);
			case "unpack":
				return unpack(ctx as never);
			case "remove":
				return remove(ctx as never);
		}
	},
});
