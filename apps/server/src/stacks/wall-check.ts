import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	type ComposeModel,
	type ComposeProject,
	type DockerDriver,
	isWallError,
	nodeWallPaths,
	projectGrant,
	upGrant,
	type WallDenial,
	type WallPaths,
	wallDeniedError,
	wallJudge,
	wallPlaces,
} from "@neo/host";
import type { StackSource } from "@neo/shared";
import { ValueRedactor } from "../jobs/redact.js";
import { firstSilent, linksOut } from "./answers.js";
import {
	anchorCaches,
	buildReads,
	namedOutside,
	pinBuildLinks,
} from "./build-reads.js";
import { parseDotenv } from "./dotenv.js";
import {
	composeProjectOf,
	isInside,
	type StackRoots,
	stackLayout,
} from "./layout.js";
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
	/** How long a folder may take to answer before the stack is left out (default 5 s), and its `stat` (tests). */
	answerMs?: number;
	stat?: (path: string) => Promise<unknown>;
	/** What did not answer before in this look: asked once per mount (see `answers.ts`), and the mounts (tests). */
	silent?: Set<string>;
	mounts?: readonly string[];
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
	const places = wallPlaces({
		stacksRoot: deps.roots.projects,
		stateRoot: deps.roots.state,
	});
	// the rules of each are made once, however many paths are asked
	const build = wallJudge(
		{},
		// the grant of the `up` itself
		{ ...upGrant(project, builds), build: "stack" },
		paths,
		places,
	);
	const start = wallJudge({}, grant, paths, places);
	const found = async (
		path: string,
		judge: typeof build,
	): Promise<WallDenial | null> =>
		// what is not there is another matter, and Compose says it
		(await paths.real(path)) ? judge(path) : null;
	const inputs = [...builds.read, ...builds.write];
	for (const path of [layout.projectDir, ...inputs]) {
		const at = await paths.real(path);
		if (!at) continue;
		// a build input neod may not read would arrive empty, which a deploy refuses too; the stack's folder need only be
		// entered
		const denial =
			(await build(path)) ??
			(!inputs.includes(path) || (await paths.readable(at.path))
				? null
				: { path, unreadable: true as const });
		if (denial) return wallDeniedError(denial, "stack").message;
	}
	for (const file of seccompFiles(model)) {
		const denial = await found(resolve(layout.composeDir, file), start);
		if (denial) return wallDeniedError(denial).message;
	}
	return null;
}

async function check(
	deps: WallCheckDeps,
	stack: WallStack,
): Promise<{ problem: string | null; unchecked?: string }> {
	const layout = stackLayout(deps.roots, stack);
	const silent = async (paths: readonly string[]) =>
		(await firstSilent(paths, deps)) !== null;
	// asked before anything is touched in a way that would hold up the server: a share that hangs never answers
	if (await silent([layout.projectDir]))
		return { problem: null, unchecked: "its folder does not answer" };
	const links = await linksOut(layout.projectDir, deps);
	if (links === null || (await silent(links)))
		return {
			problem: null,
			unchecked: "something its folder leads to does not answer",
		};
	const dirs = { root: layout.projectDir, base: layout.composeDir };
	/** What the model names outside the folder, asked before any of it is looked at. */
	const unanswered = async (model: ComposeModel) =>
		silent([
			...namedOutside(model, dirs),
			...seccompFiles(model)
				.map((file) => resolve(layout.composeDir, file))
				.filter((path) => !isInside(layout.projectDir, path)),
		]);
	const NAMED = "a folder or file its compose file names does not answer";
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
				if (!model) {
					if (await unanswered(fresh))
						return { problem: null, unchecked: NAMED };
					[project, model] = [
						asDeployed,
						pinBuildLinks(fresh, dirs, { stacksRoot: deps.roots.projects })
							.model,
					];
				}
			}
		}
	} catch (error) {
		if (isWallError(error) || !model) throw error;
	}
	if (!model) return { problem: null, unchecked: unread ?? undefined };
	if (await unanswered(model)) return { problem: null, unchecked: NAMED };
	const problem = await refusedPath(deps, layout, project, model);
	// a model from before caches were named in full: what the builder opens is not what `buildReads` gives
	if (problem === null && deployed && anchorCaches(model, dirs) !== model)
		return {
			problem:
				"Its build cache is written as a relative path, which the builder opens in neod's own folder: a start that has to build the image would fail. Deploy the stack again.",
		};
	return { problem };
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
	const look = { silent: new Set<string>(), ...deps };
	for (const stack of stacks) {
		if (stopped()) break;
		out.push(await checkStack(look, stack));
	}
	return out;
}
