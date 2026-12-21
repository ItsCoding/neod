// The login user's home folder as a place for neod's own targets (iCloud, Takeout, photo sources, `~/.neo`).
//
// neo.service is shut out of /home on purpose (ProtectHome=yes), and this module does not change that: every look and every
// folder made goes through the file service, which asks the helper that runs as the login user (neo-files-host.socket). So
// a folder made here belongs to the login user, and neod gains no right of its own.
//
// What it refuses, whatever the caller asks: the home folder itself, a path that leaves it with `..`, a dot folder (except
// `~/.neo`, only directly below the home folder), more than 8 levels, and a link anywhere on the way (a link would send a
// write somewhere else). It never renames, moves or deletes anything and only ever makes folders that are missing.
import { checkName, checkPath } from "../files/ops.js";
import type { FilesService } from "../files/service.js";
import { FilesFailure } from "../files/service.js";

/** The one dot folder neod keeps in the home folder. */
const NEO_DIR = ".neo";
const MAX_SEGMENTS = 8;
/** The mode of the folders below `~/.neo`: private to the login user. */
const PRIVATE_MODE = 0o700;

type Files = Pick<FilesService, "home" | "stat" | "create" | "statfs" | "list">;

const refuse = (message: string) => new FilesFailure("INVALID", message);

/** A folder segment below the home folder: a plain name; a leading dot only for `.neo` as the first segment. */
function checkSegment(segment: string, index: number): void {
	try {
		checkName(segment);
	} catch {
		throw refuse("That is not a valid folder name");
	}
	if (segment.startsWith(".") && !(index === 0 && segment === NEO_DIR)) {
		throw refuse("A folder that starts with a dot is not used here");
	}
}

const notFound = (error: unknown) =>
	error instanceof FilesFailure && error.filesCode === "NOT_FOUND";

export class HomeTargets {
	readonly #files: Files;

	constructor(o: { files: Files }) {
		this.#files = o.files;
	}

	/** The login user's home folder and the account the file helper runs as (what a folder made here belongs to). */
	async home(): Promise<{ path: string; uid: number; gid: number }> {
		const answer = await this.#files.home();
		let path: string;
		try {
			path = checkPath(answer.home);
		} catch {
			throw refuse("The home folder is not a plain absolute path");
		}
		if (answer.uid === undefined || answer.gid === undefined) {
			throw new FilesFailure(
				"IO",
				"The file helper did not say which account it runs as (uid, gid)",
			);
		}
		return { path, uid: answer.uid, gid: answer.gid };
	}

	/**
	 * Makes sure `rel` (1 to 8 plain segments below the home folder) is a folder, making what is missing one level at a time
	 * with the login user's own rights. A link at any level is refused before anything below it is made. Something that
	 * exists is not touched. Folders below `~/.neo` are made private (0700).
	 */
	async prepare(
		rel: string,
	): Promise<{ path: string; dev: string; freeBytes: number }> {
		if (typeof rel !== "string" || rel === "") {
			throw refuse("A folder below the home folder is needed");
		}
		const segments = rel.split("/");
		if (segments.length > MAX_SEGMENTS) {
			throw refuse(`At most ${MAX_SEGMENTS} levels below the home folder`);
		}
		segments.forEach(checkSegment);
		const home = await this.home();
		const mode = segments[0] === NEO_DIR ? PRIVATE_MODE : undefined;
		let current = home.path;
		for (const segment of segments) {
			current = join(current, segment);
			const entry = await this.#look(current);
			if (entry === "missing") {
				try {
					await this.#files.create(
						current,
						"dir",
						mode === undefined ? {} : { mode },
					);
				} catch (error) {
					// Someone else made it a moment ago: take what is there now, but look at it again.
					if (
						!(error instanceof FilesFailure) ||
						error.filesCode !== "EXISTS"
					) {
						throw error;
					}
					if ((await this.#look(current)) === "missing") throw error;
				}
			}
		}
		const fs = await this.#files.statfs(current);
		return { path: current, dev: fs.dev, freeBytes: fs.freeBytes };
	}

	/**
	 * Looks at `path` without making anything: does the folder exist, which file system is it on, how much is free. Below the
	 * home folder every level is looked at on its own and a link or a dot folder is refused. A place outside the home folder
	 * (a share) is just looked at; another user's home is refused.
	 */
	async check(path: string): Promise<{
		exists: boolean;
		dev: string | null;
		freeBytes: number | null;
	}> {
		let plain: string;
		try {
			plain = checkPath(path);
		} catch {
			throw refuse("That is not a valid path");
		}
		const home = (await this.home()).path;
		if (plain === home) {
			throw refuse("The home folder itself is not used as a target");
		}
		if (this.#below(home, plain)) {
			const segments = plain.slice(this.#base(home).length + 1).split("/");
			segments.forEach(checkSegment);
			let current = home;
			for (const segment of segments) {
				current = join(current, segment);
				if ((await this.#look(current)) === "missing") {
					return { exists: false, dev: null, freeBytes: null };
				}
			}
		} else if (
			home !== "/" &&
			(plain === "/home" || plain.startsWith("/home/"))
		) {
			throw refuse("Only the login user's own home folder is used");
		}
		try {
			const fs = await this.#files.statfs(plain);
			return { exists: true, dev: fs.dev, freeBytes: fs.freeBytes };
		} catch (error) {
			if (notFound(error)) return { exists: false, dev: null, freeBytes: null };
			throw error;
		}
	}

	/**
	 * Is `path` below the login user's home folder (the folder itself is not)? Looks at the text of the path only, so a path below a
	 * link is "inside" too: go through `prepare` or `check` (they look at every level) before writing anything there.
	 */
	async isInsideHome(path: string): Promise<boolean> {
		let plain: string;
		try {
			plain = checkPath(path);
		} catch {
			return false;
		}
		return this.#below((await this.home()).path, plain);
	}

	/** What an ordinary account may still use in the home folder, in bytes; null when the file helper does not say. */
	async free(): Promise<number | null> {
		try {
			return (await this.#files.statfs((await this.home()).path)).freeBytes;
		} catch {
			return null;
		}
	}

	#base(home: string): string {
		return home === "/" ? "" : home;
	}

	#below(home: string, path: string): boolean {
		const base = this.#base(home);
		return path.startsWith(`${base}/`) && path.length > base.length + 1;
	}

	/** A folder here, or "missing"; a link or something that is not a folder is refused. */
	async #look(path: string): Promise<"folder" | "missing"> {
		let entry: Awaited<ReturnType<Files["stat"]>>;
		try {
			entry = await this.#files.stat(path);
		} catch (error) {
			if (notFound(error)) return "missing";
			throw error;
		}
		if (entry.link !== null || entry.type === "symlink") {
			throw refuse("A link is in the way, so the folder is not used");
		}
		if (entry.type !== "dir") {
			throw refuse("That is not a folder");
		}
		return "folder";
	}
}

const join = (base: string, segment: string) =>
	base === "/" ? `/${segment}` : `${base}/${segment}`;
