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
import { isAbsolute } from "node:path";
import { FilesFailure } from "../files/service.js";
import type { HomeTargets } from "../storage/home-targets.js";
import { homeClass, plainPath } from "./home-path.js";

export { type HomeClass, homeClass, plainPath } from "./home-path.js";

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
		const found = await this.probe();
		return found === "down" ? null : found;
	}

	/**
	 * Like `folder`, but a file helper that does not answer is told apart from a host with no home folder: the folder, null
	 * (the host has none: the mock host's `/`) or "down" (nobody can say). The deploy refuses home paths on "down".
	 */
	async probe(): Promise<string | null | "down"> {
		try {
			const { path } = await this.#targets.home();
			return path === "/" ? null : path;
		} catch {
			return "down";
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

	/**
	 * The verdicts of the home paths among `paths` (the others are left out); null without a home folder. With `known` (a
	 * folder the caller got from `probe`) the file helper is not asked for it again, so the report is never null then.
	 */
	async report(paths: string[], known?: string): Promise<HomeReport | null> {
		const folder = known ?? (await this.folder());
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
