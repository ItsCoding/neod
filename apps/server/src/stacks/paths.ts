import { constants } from "node:fs";
import { access, lstat, readdir, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	ComposeFileName,
	IMAGE_PROJECTS,
	NeoError,
	type PathEntry,
} from "@neo/shared";
import { isInside } from "./layout.js";
import { isRefusedPath } from "./risk.js";

/** Where a directory source may live (the unit sees these; `/home` it does not, ProtectHome). */
export const DIRECTORY_ROOTS: readonly string[] = [
	"/srv",
	"/mnt",
	"/opt/stacks",
];

/** Where the folder picker looks. */
export const BROWSE_ROOTS: readonly string[] = [
	"/srv",
	"/mnt",
	"/media",
	"/opt",
];

const MAX_ENTRIES = 1000;

/**
 * `rel` below `root`, with every symlink resolved: a name that leaves the root by `..` or by a link is refused. The
 * result is the real path. The last part may not exist yet (its folder is checked instead).
 */
export async function resolveInside(
	root: string,
	rel: string,
): Promise<string> {
	const realRoot = await realpath(root);
	const wanted = resolve(realRoot, rel);
	if (!isInside(realRoot, wanted))
		throw new NeoError("INVALID", "the path leaves its folder");
	let real: string;
	try {
		real = await realpath(wanted);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		// A link whose target is missing would otherwise pass as "a new file in this folder".
		if ((await lstat(wanted).catch(() => null))?.isSymbolicLink())
			throw new NeoError("INVALID", "the path is a link to nowhere");
		const parent = await realpath(resolve(wanted, ".."));
		real = join(parent, wanted.slice(resolve(wanted, "..").length + 1));
	}
	if (!isInside(realRoot, real))
		throw new NeoError("INVALID", "the path leaves its folder through a link");
	return real;
}

const isHome = (path: string) =>
	path === "/home" ||
	path.startsWith("/home/") ||
	path === "/root" ||
	path.startsWith("/root/");

const HOME_REFUSED =
	"neo.service cannot see home directories (ProtectHome); move the folder to /srv/stacks";

/**
 * The rule a directory source's real path (symlinks resolved) must meet: below one of `roots`, not a home directory, not a
 * path neo keeps for itself, not inside the image projects' folder. Used when a stack is made and each time the Assistant's
 * file tools resolve the folder (final review I-1).
 */
export function checkDirectoryReal(
	real: string,
	roots: readonly string[] = DIRECTORY_ROOTS,
): void {
	if (isHome(real)) throw new NeoError("INVALID", HOME_REFUSED);
	if (isRefusedPath(real) || !roots.some((root) => isInside(root, real)))
		throw new NeoError(
			"INVALID",
			`a stack folder must be below ${roots.join(", ")}`,
		);
	// `.images` holds the image projects: they are built, never run as stacks from there
	if (real.split("/").includes(IMAGE_PROJECTS.FOLDER))
		throw new NeoError(
			"INVALID",
			"a folder of an image project cannot be a stack folder",
		);
}

/**
 * A folder the owner already has, used as the stack's project (never written by neo). It must be below one of `roots`
 * after symlinks are resolved, readable by neo, and hold a compose file that does not link out of it.
 */
export async function checkDirectorySource(
	path: string,
	opts: { roots?: readonly string[] } = {},
): Promise<{ composeFile: ComposeFileName }> {
	const roots = opts.roots ?? DIRECTORY_ROOTS;
	const wanted = resolve(path);
	if (isHome(wanted)) throw new NeoError("INVALID", HOME_REFUSED);
	let real: string;
	try {
		real = await realpath(wanted);
	} catch {
		throw new NeoError("INVALID", `${wanted} does not exist`);
	}
	checkDirectoryReal(real, roots);
	if (!(await stat(real)).isDirectory())
		throw new NeoError("INVALID", `${wanted} is not a folder`);
	try {
		await access(real, constants.R_OK | constants.X_OK);
	} catch {
		throw new NeoError("INVALID", `neod cannot read ${wanted}`);
	}
	for (const name of ComposeFileName.options) {
		try {
			await lstat(join(real, name));
		} catch {
			continue;
		}
		// A link to a file outside the folder would let the stack read what the folder's owner never meant.
		await resolveInside(real, name);
		return { composeFile: name };
	}
	throw new NeoError(
		"INVALID",
		`no compose file in ${wanted} (${ComposeFileName.options.join(", ")})`,
	);
}

async function composeNameIn(dir: string): Promise<ComposeFileName | null> {
	for (const name of ComposeFileName.options) {
		try {
			if ((await stat(join(dir, name))).isFile()) return name;
		} catch {
			// not there
		}
	}
	return null;
}

/**
 * The entries of a folder for the picker. `/` lists the roots that exist; anything else must be inside a root. Links
 * that lead out of the roots, and the paths neo keeps for itself, are not listed.
 */
export async function browsePaths(
	dir: string,
	opts: { roots?: readonly string[] } = {},
): Promise<PathEntry[]> {
	const roots = opts.roots ?? BROWSE_ROOTS;
	const wanted = resolve(dir);
	if (wanted === "/") {
		const out: PathEntry[] = [];
		for (const root of roots) {
			try {
				if ((await stat(root)).isDirectory())
					out.push({
						name: root.slice(1),
						dir: true,
						sizeBytes: null,
						composeFile: await composeNameIn(root),
					});
			} catch {
				// absent root
			}
		}
		return out;
	}
	if (isRefusedPath(wanted) || !roots.some((root) => isInside(root, wanted)))
		throw new NeoError("INVALID", "this folder cannot be browsed");
	let real: string;
	try {
		real = await realpath(wanted);
	} catch {
		throw new NeoError("NOT_FOUND", `${wanted} does not exist`);
	}
	if (isRefusedPath(real) || !roots.some((root) => isInside(root, real)))
		throw new NeoError("INVALID", "this folder cannot be browsed");
	const names = (await readdir(real)).sort((a, b) => a.localeCompare(b));
	const out: PathEntry[] = [];
	for (const name of names) {
		if (out.length >= MAX_ENTRIES) break;
		if (name === IMAGE_PROJECTS.FOLDER) continue;
		const full = join(real, name);
		let target: string;
		try {
			target = await realpath(full);
		} catch {
			continue;
		}
		if (isRefusedPath(target) || !roots.some((root) => isInside(root, target)))
			continue;
		try {
			const info = await stat(target);
			if (info.isDirectory())
				out.push({
					name,
					dir: true,
					sizeBytes: null,
					composeFile: await composeNameIn(target),
				});
			else if (info.isFile())
				out.push({
					name,
					dir: false,
					sizeBytes: info.size,
					// how the picker and the wizard tell that the folder has a compose file
					composeFile: ComposeFileName.safeParse(name).data ?? null,
				});
		} catch {
			// vanished while listing
		}
	}
	return out.sort((a, b) => (a.dir === b.dir ? 0 : a.dir ? -1 : 1));
}
