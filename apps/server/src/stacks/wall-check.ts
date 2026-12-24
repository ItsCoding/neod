import { existsSync, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
	type ComposeModel,
	type ComposeProject,
	type DockerDriver,
	isWallError,
	nodeWallPaths,
	projectGrant,
	type WallDenial,
	type WallPaths,
	wallDeniedError,
	wallDenies,
} from "@neo/host";
import type { StackSource } from "@neo/shared";
import { ValueRedactor } from "../jobs/redact.js";
import { buildReads, pinBuildLinks } from "./build-reads.js";
import { parseDotenv } from "./dotenv.js";
import { composeProjectOf, type StackRoots, stackLayout } from "./layout.js";
import { readsProblem } from "./stack-file.js";

// Whether a stack of this server would be stopped by the limit on what Compose may open: asked after each start of neod and
// by `neo docker wall-check`. It reads only: `compose config`, and the paths the deployed model names. It starts, stops and
// writes nothing of a stack.

export interface WallStack {
	id: string;
	name: string;
	source: StackSource;
}

export interface CheckedStack {
	name: string;
	/** What the limit would refuse, in the words the owner reads; null when nothing was found. */
	problem: string | null;
	/** The stack could not be looked at, for a reason that has nothing to do with the limit. */
	unchecked?: string;
}

export interface WallCheckDeps {
	roots: StackRoots;
	compose: Pick<DockerDriver["compose"], "config">;
	/** A private folder of neod's, for the check of paths written with a variable. */
	work: string;
	/** How paths are looked at (tests). */
	wallPaths?: WallPaths;
	/** How long a stack's folder may take to answer before the stack is left out (default 5 s), and its `stat` (tests). */
	answerMs?: number;
	stat?: (path: string) => Promise<unknown>;
}

const ANSWER_MS = 5000;

/** Whether the file system answers about `path` at all; that nothing is there is an answer. */
function answers(
	path: string,
	ms: number,
	look: (path: string) => Promise<unknown> = stat,
): Promise<boolean> {
	return new Promise((done) => {
		const timer = setTimeout(() => done(false), ms);
		const answered = () => {
			clearTimeout(timer);
			done(true);
		};
		look(path).then(answered, answered);
	});
}

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/** The secret values of the stack as last written: no sentence of the check holds one. */
function redactorOf(secretsEnv: string): ValueRedactor {
	const redactor = new ValueRedactor();
	try {
		redactor.learn(
			parseDotenv(readFileSync(secretsEnv, "utf8")).entries.map((e) => e.value),
		);
	} catch {
		// never deployed: there is no such file, and no value of it either
	}
	return redactor;
}

/** A seccomp profile is a file Compose reads at `up`. */
function seccompFiles(model: ComposeModel): string[] {
	return Object.values(model.services).flatMap((service) => {
		const options = (service as { security_opt?: unknown }).security_opt;
		if (!Array.isArray(options)) return [];
		return options.flatMap((option) => {
			const value =
				typeof option === "string"
					? /^seccomp[=:](.+)$/s.exec(option)?.[1]
					: undefined;
			return value === undefined ||
				value === "unconfined" ||
				value === "builtin" ||
				value.trimStart().startsWith("{")
				? []
				: [value];
		});
	});
}

/** The first path of the model that the limit would refuse at a build or a start. */
async function refusedPath(
	deps: WallCheckDeps,
	layout: { projectDir: string; composeDir: string },
	project: ComposeProject,
	model: ComposeModel,
): Promise<string | null> {
	const paths = deps.wallPaths ?? nodeWallPaths;
	const grant = projectGrant(project);
	const builds = buildReads(model, {
		root: layout.projectDir,
		base: layout.composeDir,
	});
	const [never] = builds.refused;
	if (never !== undefined)
		return `The build section names ${never}, which neod does not let a build open.`;
	const given = {
		read: [...grant.read, ...builds.read],
		write: [...grant.write, ...builds.write],
		build: "stack" as const,
	};
	const found = async (
		path: string,
		of: ReturnType<typeof projectGrant>,
	): Promise<WallDenial | null> =>
		// what is not there is another matter, and Compose says it
		(await paths.real(path)) ? wallDenies(path, {}, of, paths) : null;
	for (const path of [...builds.read, ...builds.write]) {
		const denial = await found(path, given);
		if (denial) return wallDeniedError(denial, "stack").message;
	}
	for (const file of seccompFiles(model)) {
		const denial = await found(resolve(layout.composeDir, file), grant);
		if (denial) return wallDeniedError(denial).message;
	}
	return null;
}

async function check(
	deps: WallCheckDeps,
	stack: WallStack,
): Promise<{ problem: string | null; unchecked?: string }> {
	const layout = stackLayout(deps.roots, stack);
	// asked before the folder is touched in a way that would hold up the server: a share that hangs never answers
	if (
		!(await answers(layout.projectDir, deps.answerMs ?? ANSWER_MS, deps.stat))
	)
		return { problem: null, unchecked: "its folder does not answer" };
	const deployed = existsSync(layout.frozen);
	const config = async (project: ComposeProject) =>
		(await deps.compose.config(project, { interpolate: true })).model;
	let project = composeProjectOf(stack.name, layout);
	let model: ComposeModel | null = null;
	if (deployed) model = await config(project);
	// the compose file of the folder, as the next deploy reads it
	let unread: string | null = "it has no compose file here yet";
	try {
		if (existsSync(layout.composeFile)) {
			const written = composeProjectOf(
				stack.name,
				layout,
				(path) => path !== layout.frozen && existsSync(path),
			);
			const asDeployed = {
				...written,
				files: [layout.composeFile],
				envFiles: written.envFiles.filter((file) => existsSync(file)),
			};
			// before Compose: what neod itself would not let it near (and a pipe it would wait for)
			unread = await readsProblem(layout, deps.compose, asDeployed, deps.work);
			if (unread === null) {
				const fresh = await config(asDeployed);
				// as the next deploy would run it: a build's link is followed there
				if (!model)
					[project, model] = [
						asDeployed,
						pinBuildLinks(
							fresh,
							{ root: layout.projectDir, base: layout.composeDir },
							{ stacksRoot: deps.roots.projects },
						).model,
					];
			}
		}
	} catch (error) {
		if (isWallError(error) || !model) throw error;
	}
	if (!model) return { problem: null, unchecked: unread ?? undefined };
	return { problem: await refusedPath(deps, layout, project, model) };
}

/** One stack. A failure that the limit did not cause is never laid at its door. */
export async function checkStack(
	deps: WallCheckDeps,
	stack: WallStack,
): Promise<CheckedStack> {
	let secretsEnv = "";
	try {
		secretsEnv = stackLayout(deps.roots, stack).secretsEnv;
	} catch {
		// a row that names no folder: said below
	}
	const redactor = redactorOf(secretsEnv);
	try {
		const { problem, unchecked } = await check(deps, stack);
		return {
			name: stack.name,
			problem: problem === null ? null : redactor.apply(problem),
			...(unchecked ? { unchecked: redactor.apply(unchecked) } : {}),
		};
	} catch (error) {
		const text = redactor.apply(messageOf(error));
		return isWallError(error)
			? { name: stack.name, problem: text }
			: { name: stack.name, problem: null, unchecked: text };
	}
}

/** The stacks of this server, one at a time, until `stopped` says so. */
export async function checkStacks(
	deps: WallCheckDeps,
	stacks: WallStack[],
	stopped: () => boolean = () => false,
): Promise<CheckedStack[]> {
	const out: CheckedStack[] = [];
	for (const stack of stacks) {
		if (stopped()) break;
		out.push(await checkStack(deps, stack));
	}
	return out;
}
