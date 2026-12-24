// Reading a file of a stack's own folder with neod's rights. An app may write in its folder, so what stands there under a name
// is read only when it is a plain file of a fair size. A link is followed only inside the same stack folder or, for a stack the
// owner made from a folder or typed in, inside the owner's home folder. A refusal is one sentence that names the file and says
// what to do: never what is in it, never where a link leads.
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	openSync,
	readFileSync,
	readlinkSync,
} from "node:fs";
import { basename, relative, resolve, sep } from "node:path";
import type { ComposeProject, DockerDriver } from "@neo/host";
import { NeoError } from "@neo/shared";
import { readTextOrNull } from "./compose-file.js";
import {
	type ComposeRefs,
	composeRefs,
	folderOf,
	MAX_YAML,
	type RefsInput,
	variableRefIssues,
} from "./compose-refs.js";
import { isInside } from "./layout.js";
import { isRefusedPath, realPath } from "./risk.js";

export const MAX_STACK_FILE = 8 * 1024 * 1024;
export { MAX_YAML };

/** Where a file of a stack may really lie. */
export interface StackDirs {
	/** The stack's folder; the checkout for a git stack. */
	root: string;
	/** The owner's home folder, for a stack made from a folder or typed in; absent for a git stack. */
	home?: string | null;
}

export class StackFileRefused extends NeoError {
	constructor(message: string) {
		super("INVALID", message);
	}
}

/** The file as a sentence names it: below the stack's folder, control characters made visible. */
function shown(path: string, root: string): string {
	const name = isInside(root, path)
		? relative(resolve(root), resolve(path))
		: basename(path);
	return JSON.stringify(name).slice(1, -1).slice(0, 200);
}

function mayLie(real: string, dirs: StackDirs): boolean {
	// neod's and the system's folders are not a place a stack's file leads to; neod's own private copy of a stack (the check
	// of a new one, the files for another box) is below one and is read as it is
	if (isRefusedPath(real) && !isRefusedPath(resolve(dirs.root))) return false;
	if (isInside(realPath(dirs.root), real)) return true;
	if (!dirs.home || dirs.home === "/") return false;
	const home = realPath(dirs.home);
	// (a dot folder holds keys and settings: the same rule as for a mount of the home folder)
	return (
		isInside(home, real) &&
		!relative(home, real)
			.split(sep)
			.slice(0, -1)
			.some((part) => part.startsWith("."))
	);
}

/** Linux can say where an open file is: a folder on the way may have been swapped for a link since it was judged. */
const PROC_FD = "/proc/self/fd";

/**
 * Opens what `path` leads to and hands it to `use`: null when nothing is there or it is a folder. Never waits (a pipe is
 * refused), and throws `StackFileRefused` for everything that is not a file neod may read.
 */
function withStackFile<T>(
	path: string,
	dirs: StackDirs,
	max: number,
	use: (fd: number) => T,
): T | null {
	const refuse = (why: string) =>
		new StackFileRefused(
			`neod does not read ${shown(path, dirs.root)}: ${why}`,
		);
	const outside = () =>
		refuse(
			"it is a link that leads outside the stack's folder. Put the file or folder itself there",
		);
	const unreadable = () =>
		refuse("it cannot be opened. Put a plain file there that neod may read");
	const real = realPath(path);
	if (!mayLie(real, dirs)) throw outside();
	let fd: number;
	try {
		fd = openSync(
			real,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw unreadable();
	}
	try {
		if (existsSync(PROC_FD) && !mayLie(readlinkSync(`${PROC_FD}/${fd}`), dirs))
			throw outside();
		const info = fstatSync(fd);
		if (info.isDirectory()) return null;
		if (!info.isFile())
			throw refuse("it is not a regular file. Put a plain file there");
		if (info.size > max)
			throw refuse(
				`it is larger than ${max < 1024 * 1024 ? `${max / 1024} kB` : `${Math.round(max / (1024 * 1024))} MB`}. Make it smaller`,
			);
		return use(fd);
	} finally {
		closeSync(fd);
	}
}

/** The text of a file of a stack's folder; null when there is none. */
export const readStackFile = (
	path: string,
	dirs: StackDirs,
	max = MAX_STACK_FILE,
): string | null =>
	withStackFile(path, dirs, max, (fd) => readFileSync(fd, "utf8"));

/** Why neod does not read `path`; null when it may, also when nothing is there. */
export function stackFileProblem(
	path: string,
	dirs: StackDirs,
	max = MAX_STACK_FILE,
): string | null {
	try {
		withStackFile(path, dirs, max, () => null);
		return null;
	} catch (error) {
		if (error instanceof StackFileRefused) return error.message;
		throw error;
	}
}

export interface ReadsInput {
	composeFile: string;
	composeDir: string;
	projectDir: string;
	home?: string | null;
	/** A second folder of the stack's own files, for a compose text in a private folder of neod's that names it in full. */
	also?: string;
	/** `composeFile` is a text neod holds itself. */
	own?: boolean;
	/** Compose is given env files of neod's own, so it does not read the `.env` of the folder. */
	ownEnv?: boolean;
}

/** How the files of a stack's folder are looked at for what Compose opens. */
export function stackReader(
	o: ReadsInput,
): Pick<RefsInput, "read" | "refusal"> {
	const dirs = (path: string) => ({
		root: folderOf(path, o),
		home: o.home ?? null,
	});
	return {
		read: (path, max) =>
			o.own && path === o.composeFile
				? readTextOrNull(path)
				: readStackFile(path, dirs(path), max),
		refusal: (path) => stackFileProblem(path, dirs(path)),
	};
}

/**
 * What `compose config` would read of a stack's folder, judged before it does (its own messages quote what it reads): the
 * compose file, the `.env` beside it, and every file the compose file names. The paths with a variable are left for Compose
 * to fill in (`variableRefIssues`).
 */
export function composeReads(o: ReadsInput): ComposeRefs {
	const dirs = { root: o.projectDir, home: o.home ?? null };
	const refused = o.ownEnv
		? null
		: stackFileProblem(resolve(o.composeDir, ".env"), dirs);
	const refs = composeRefs({
		composeFile: o.composeFile,
		base: o.composeDir,
		projectDir: o.projectDir,
		...(o.also ? { also: o.also } : {}),
		...stackReader(o),
		strict: true,
	});
	if (refused)
		refs.issues.unshift({
			severity: "error",
			code: "env-file",
			service: null,
			message: refused,
			line: null,
		});
	return refs;
}

/**
 * Why Compose may not be let near the folder's own files; null when it may. `project` is how Compose would be called, `work`
 * a private folder of neod's.
 */
export async function readsProblem(
	o: ReadsInput,
	compose: Pick<DockerDriver["compose"], "config">,
	project: ComposeProject,
	work: string,
): Promise<string | null> {
	const refs = composeReads(o);
	const [first] = refs.issues.length
		? refs.issues
		: await variableRefIssues({
				variables: refs.variables,
				compose,
				project: {
					...project,
					envFiles: project.envFiles.filter((file) => existsSync(file)),
				},
				work,
				projectDir: o.projectDir,
				...(o.also ? { also: o.also } : {}),
				...stackReader(o),
			});
	return first?.message ?? null;
}
