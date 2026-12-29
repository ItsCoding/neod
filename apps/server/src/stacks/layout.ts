import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type ComposeProject, withProjectEnv } from "@neo/host";
import {
	ComposePath,
	NeoError,
	StackId,
	StackName,
	type StackSource,
} from "@neo/shared";
import { stackFileProblem } from "./stack-file.js";

export interface StackRoots {
	/** Where inline and git projects live (`NEO_STACKS_ROOT`, default `/srv/stacks`). */
	projects: string;
	/** Where neo keeps the generated files of every stack (`NEO_STACKS_STATE`, default `/var/lib/neo/stacks`). */
	state: string;
}

export interface StackLayout {
	/** The folder of the stack: the checkout of a git stack, the private folder of an inline one, the source of a directory one. */
	projectDir: string;
	/**
	 * What Docker Compose calls the project directory: the folder relative paths of the compose file start from (`--project-directory`,
	 * the build `context`, bind sources, `env_file`, `include`, ...) and the one that holds the project's `.env`. For a git stack it
	 * is the folder of the compose file (`<checkout>/deploy/neo` for `deploy/neo/compose.yaml`, as with plain
	 * `docker compose -f`); always `projectDir` or below it. Inline and directory stacks: `projectDir`.
	 */
	composeDir: string;
	composeFile: string;
	/** `<state>/<id>`, 0700: the override and the env files (3.5 writes them). */
	neoDir: string;
	override: string;
	/** The checked model of the last deploy (JSON, 0600): what `up` and the actions run, never the files a container can write. */
	frozen: string;
	/** A copy of the project's `.env` as it was at the check (the model is interpolated already; this only feeds values Compose reads again at `up`, such as a secret with an `environment:` source). */
	frozenEnv: string;
	/** The model and override of a deploy that has not succeeded yet; renamed over `frozen` and `override` when `up` has worked. */
	frozenNext: string;
	overrideNext: string;
	frozenEnvNext: string;
	/** The merged compose text of the last deploy, to be shown; it holds no filled-in values. */
	deployed: string;
	deployedNext: string;
	/** The override of the last deploy with its secret values taken out: what is shown instead of `override`. */
	deployedOverride: string;
	deployedOverrideNext: string;
	/**
	 * G1-7 I-15: the commit of a git stack the running containers were last made from by a deploy (written at the renames,
	 * or after a failed `up` that recreated containers). A stopped deploy puts the checkout back to this commit.
	 */
	runningCommit: string;
	/** G1-8 m-28: `runningCommit` of a deploy whose `up` worked, written before the renames and renamed after them. */
	runningCommitNext: string;
	stackEnv: string;
	secretsEnv: string;
	/** The project's own `.env` (in `composeDir`, where Compose looks for it), read only. */
	dotEnv: string;
	/**
	 * The git directory of a git stack: `<state>/<id>/git`, never inside the project folder (G1-6b). A container with a
	 * writable bind of the project folder must not reach git's config, hooks or refs, which the deploy job's git reads.
	 */
	gitDir: string | null;
}

export const COMPOSE_FILE_NAME = "compose.yaml";

/** True when `path` is `root` or below it, judged on the resolved text (a symlink needs `resolveInside`). */
export function isInside(root: string, path: string): boolean {
	const rel = relative(resolve(root), resolve(path));
	return (
		rel === "" ||
		(!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
	);
}

function under(root: string, path: string, what: string): string {
	const resolved = resolve(path);
	if (!isInside(root, resolved))
		throw new NeoError("INVALID", `${what} is outside its folder`);
	return resolved;
}

/**
 * Every path of a stack, built in one place. A name or an id is checked by its schema first; the result is checked to
 * stay below its root after `path.resolve`, so a hostile `composePath` of a git stack cannot leave the checkout.
 * (Symlinks inside the checkout are `resolveInside`'s business.)
 */
export function stackLayout(
	roots: StackRoots,
	stack: { id: string; name: string; source: StackSource },
): StackLayout {
	const id = StackId.safeParse(stack.id);
	const name = StackName.safeParse(stack.name);
	if (!id.success) throw new NeoError("INVALID", "not a valid stack id");
	if (!name.success) throw new NeoError("INVALID", "not a valid stack name");
	const neoDir = under(
		roots.state,
		join(roots.state, id.data),
		"the stack's state folder",
	);
	if (neoDir === resolve(roots.state))
		throw new NeoError("INVALID", "not a valid stack id");
	const base = {
		neoDir,
		override: join(neoDir, "override.yaml"),
		frozen: join(neoDir, "frozen.json"),
		frozenEnv: join(neoDir, "frozen.env"),
		frozenNext: join(neoDir, "frozen.next.json"),
		overrideNext: join(neoDir, "override.next.yaml"),
		frozenEnvNext: join(neoDir, "frozen.next.env"),
		deployed: join(neoDir, "deployed.yaml"),
		deployedNext: join(neoDir, "deployed.next.yaml"),
		deployedOverride: join(neoDir, "deployed-override.yaml"),
		deployedOverrideNext: join(neoDir, "deployed-override.next.yaml"),
		runningCommit: join(neoDir, "running.commit"),
		runningCommitNext: join(neoDir, "running.next.commit"),
		stackEnv: join(neoDir, "stack.env"),
		secretsEnv: join(neoDir, "secrets.env"),
	};
	const source = stack.source;
	if (source.kind === "directory") {
		const projectDir = resolve(source.path);
		return {
			...base,
			projectDir,
			composeDir: projectDir,
			composeFile: under(
				projectDir,
				join(projectDir, source.composeFile),
				"the compose file",
			),
			dotEnv: join(projectDir, ".env"),
			gitDir: null,
		};
	}
	const projectDir = under(
		roots.projects,
		join(roots.projects, name.data),
		"the project folder",
	);
	if (projectDir === resolve(roots.projects))
		throw new NeoError("INVALID", "not a valid stack name");
	let composeFile = join(projectDir, COMPOSE_FILE_NAME);
	if (source.kind === "git") {
		const path = ComposePath.safeParse(source.composePath);
		if (!path.success)
			throw new NeoError("INVALID", "not a valid compose path");
		composeFile = under(
			projectDir,
			join(projectDir, path.data),
			"the compose file",
		);
	}
	// A git stack's relative paths start from its compose file's folder, as in `docker compose -f <file>`. That folder was
	// just checked to be below the checkout (`under`), never taken from raw input.
	const composeDir =
		source.kind === "git"
			? under(projectDir, dirname(composeFile), "the compose file's folder")
			: projectDir;
	return {
		...base,
		projectDir,
		composeDir,
		composeFile,
		dotEnv: join(composeDir, ".env"),
		gitDir: source.kind === "git" ? join(neoDir, "git") : null,
	};
}

/**
 * The compose project of a stack as `docker compose` is called for it (D3): the user's file, neo's override, and the env
 * files (the project's own `.env` first, then neo's plain and secret variables). Files that do not exist yet are still
 * listed; `exists` only decides about the project's `.env`.
 *
 * Once a deploy has checked the model it freezes it in the state folder, and from then on the project is that frozen
 * model plus the override: Docker never re-reads `compose.yaml` or `.env`, which a container with a writable mount of
 * the project folder can rewrite between the check and the start (C-3).
 */
export function composeProjectOf(
	name: string,
	l: StackLayout,
	exists: (path: string) => boolean = existsSync,
): ComposeProject {
	// what Compose may open besides these files: the stack's folder (a git stack's checkout) and its state folder
	const folders = { root: l.projectDir, reads: [l.neoDir] };
	if (exists(l.frozen))
		return {
			name,
			directory: l.composeDir,
			...folders,
			files: [l.frozen, l.override],
			envFiles: [l.frozenEnv, l.stackEnv, l.secretsEnv],
		};
	return {
		name,
		directory: l.composeDir,
		...folders,
		files: [l.composeFile, l.override],
		// the project's `.env` only when it is a file neod reads: Compose follows any link and waits for a pipe
		envFiles: withProjectEnv(
			l.composeDir,
			[l.stackEnv, l.secretsEnv],
			(path) =>
				exists(path) && stackFileProblem(path, { root: l.projectDir }) === null,
		),
	};
}

/**
 * Whether the stack's project folder is neo's own: inline and git stacks always (their folder is `<projects>/<name>`), a directory
 * stack only when its folder is exactly that (a stack detached from git). Any other folder of a directory stack is the owner's.
 */
export const ownsProjectDir = (
	stack: { name: string; source: StackSource },
	projects: string,
): boolean =>
	stack.source.kind !== "directory" ||
	resolve(stack.source.path) === resolve(projects, stack.name);
