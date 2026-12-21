// Binds of the login user's home folder for stacks ("your files": Pictures, Documents, ...).
//
// neo.service and the job units are shut out of /home (ProtectHome=yes), so neod never resolves or `realpath`s a path there in
// its own process. The look at such a path goes through `HomeTargets.check`, which asks the file helper that runs as the login
// user. What is allowed: a folder below the home folder, with no dot segment and no link on the way. What is refused: the home
// folder itself, another user's home, a dot folder (`.ssh`, `.config`, `.neo`), a link anywhere on the way.
//
// The server asks for the verdicts (it has the file helper); the deploy job, which cannot, gets them as a `HomeReport` in its
// parameters and judges every path of the compose file against it. A path with no verdict is refused: nothing is let through
// because nobody looked at it.
import { isAbsolute, normalize } from "node:path";
import { FilesFailure } from "../files/service.js";
import type { HomeTargets } from "../storage/home-targets.js";

/** How a path stands to the login user's home: below it, the folder itself, or somebody else's home. */
export type HomeClass = "own" | "self" | "other";

/** `normalize` resolves `..`; the trailing slash goes (Docker and the check read `/a/b/` as `/a/b`). */
export const plainPath = (path: string): string =>
	normalize(path).replace(/(.)\/+$/, "$1");

/**
 * Where `path` is, seen from the login user's home folder `folder`: null when it is neither in it nor in another home. Looks at
 * the text only (after `..`), never at the disk. A link in the way is for `HomeBinds.verdict` to find.
 */
export function homeClass(folder: string, path: string): HomeClass | null {
	if (!isAbsolute(path)) return null;
	const p = plainPath(path);
	if (p === folder) return "self";
	if (p.startsWith(`${folder}/`)) return "own";
	if (p === "/home" || p.startsWith("/home/")) return "other";
	return null;
}

/** What the look at one path found: why it is refused (null: it may be used) and whether the folder is there. */
export interface HomeVerdict {
	problem: string | null;
	exists: boolean;
}

/** The verdicts of every home path a stack uses, by path as it is written (after `..`), and the home folder they are about. */
export interface HomeReport {
	folder: string;
	verdicts: Record<string, HomeVerdict>;
}

type Targets = Pick<HomeTargets, "home" | "check">;

export class HomeBinds {
	readonly #targets: Targets;

	constructor(o: { targets: Targets }) {
		this.#targets = o.targets;
	}

	/**
	 * The login user's home folder, or null when there is none to judge by: the file helper does not answer, or it says `/` (the
	 * mock host's file root), which is no home folder and would make every path "in the home".
	 */
	async folder(): Promise<string | null> {
		try {
			const { path } = await this.#targets.home();
			return path === "/" ? null : path;
		} catch {
			return null;
		}
	}

	/**
	 * The verdict on `path` for the home folder `folder`; null when the path is not in a home folder at all. Everything that
	 * cannot be looked at is a refusal.
	 */
	async verdict(folder: string, path: string): Promise<HomeVerdict | null> {
		const class_ = homeClass(folder, path);
		if (class_ === null) return null;
		if (class_ === "self")
			return {
				problem:
					"the home folder itself cannot be used; use a folder inside it",
				exists: true,
			};
		if (class_ === "other")
			return {
				problem: "only your own home folder can be used, not another one",
				exists: false,
			};
		// `HomeTargets.check` lets `~/.neo` pass (neod's own folder); a stack never gets any dot folder, that one included
		const plain = plainPath(path);
		if (
			plain
				.slice(folder.length + 1)
				.split("/")
				.some((segment) => segment.startsWith("."))
		)
			return {
				problem: "a folder that starts with a dot (a dot folder) is not used",
				exists: false,
			};
		try {
			const found = await this.#targets.check(plain);
			return { problem: null, exists: found.exists };
		} catch (error) {
			return {
				problem:
					error instanceof FilesFailure
						? error.message
						: "the folder could not be looked at",
				exists: false,
			};
		}
	}

	/** The verdicts of the home paths among `paths` (the others are left out); null without a home folder. */
	async report(paths: string[]): Promise<HomeReport | null> {
		const folder = await this.folder();
		if (folder === null) return null;
		const verdicts: Record<string, HomeVerdict> = {};
		for (const raw of new Set(paths)) {
			if (!isAbsolute(raw)) continue;
			const path = plainPath(raw);
			if (path in verdicts) continue;
			const found = await this.verdict(folder, path);
			if (found) verdicts[path] = found;
		}
		return { folder, verdicts };
	}
}
