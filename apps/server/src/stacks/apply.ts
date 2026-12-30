import { existsSync, readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	type ComposeBuilds,
	type ComposeModel,
	type ComposeProject,
	type DockerDriver,
	isWallError,
	type WallState,
	withProjectEnv,
} from "@neo/host";
import {
	isLocalImageRef,
	type StackApplyInput,
	type StackApplyResult,
	type StackFilesChanged,
} from "@neo/shared";
import { unpausePaused } from "../jobs/kinds/unpause.js";
import { ValueRedactor } from "../jobs/redact.js";
import { messageOf } from "../message-of.js";
import { type Asking, silentForBuild } from "./answers.js";
import { commitSet, type KillPoint } from "./apply-journal.js";
import { buildReads, namedPaths, refusedBuildText } from "./build-reads.js";
import { writeFileAtomic } from "./compose-file.js";
import { dataVolumesOf, readyNamed, readyVolumes } from "./data/volumes.js";
import { writeEnvFile } from "./envfile.js";
import type { StackFiles } from "./files-snapshot.js";
import { runHook } from "./hooks.js";
import { composeProjectOf, isInside, type StackLayout } from "./layout.js";
import { PROXY_NETWORK } from "./override.js";
import { markStarting, notedCommits } from "./rollback-files.js";
import { composeReads, readsProblem } from "./stack-file.js";
import { wallReason } from "./wall-text.js";

/** The steps of a deploy job, in order. Plan runs the first two and the first part of the third; apply the rest. */
export const DEPLOY_STEPS = [
	"Prepare source",
	"Validate",
	"Write files",
	"Pull images",
	"Snapshot files",
	"Build",
	"Start",
	"Verify",
] as const;
export const [PREPARE, VALIDATE, WRITE, PULL, SNAPSHOT, BUILD, START, VERIFY] =
	[0, 1, 2, 3, 4, 5, 6, 7];

/** The lines of "Not versioned (symlink)" a deploy's log has before it only counts the rest. */
const MAX_LINK_LINES = 50;
const MAX_NOTE = 500;

/** An error of the file system (ENOSPC, EIO, ...): a failure of neod's own files, as opposed to a kill hook of a test. */
const isFsError = (error: unknown): boolean => {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" && code.startsWith("E");
};

/** Where the steps and the progress of a job go (the job's context). */
export interface StepSink {
	step(index: number, state: "running" | "done" | "failed"): void;
	progress(percent: number | null, message: string): void;
}

export function stepper(sink: StepSink) {
	return {
		begin(index: number, message: string): void {
			sink.step(index, "running");
			sink.progress(Math.round((index / DEPLOY_STEPS.length) * 100), message);
		},
		end(index: number): void {
			sink.step(index, "done");
		},
	};
}

/**
 * What apply works with besides its input. Nothing here is a database or a vault: the caller brings the files, the
 * snapshot repositories and the callbacks that tell the server what was done (the revision's files columns, the commit a
 * git stack's folder runs from).
 */
export interface ApplyEnv extends StepSink {
	docker: DockerDriver;
	/** The paths of the stack: a deploy and an action need them; a removal has its own in the input. */
	layout?: StackLayout;
	/** Every line goes through apply's own redactor (it learns every value of the input) before it reaches this. */
	log(line: string): void;
	signal: AbortSignal;
	clock(): number;
	/** When the job started: a deploy's duration is counted from there. */
	started: number;
	/** The snapshots of an inline stack's files (a deploy of one needs it). */
	files?: StackFiles;
	/** Tests only: the cap of a snapshot, in bytes. */
	filesMaxBytes?: number;
	/** Tests only: how long a build waits for a folder, and how it is asked. */
	asking?: Asking & { patientMs?: number };
	/**
	 * The files of the revision as soon as they were saved (or could not be): the revision keeps them even when the deploy
	 * fails later or the job is cut off.
	 */
	record?(files: {
		filesCommit: string | null;
		filesChanged: StackFilesChanged | null;
		filesNote: string | null;
	}): void;
	/** A git stack's folder: the commit its containers run from (`record`), and that the model was switched (`swapped`). */
	running?: { record(commit: string | null): void; swapped(): void };
	/** Tests only: a point where the job is "killed" (it throws there; the files stay as they are). */
	kill?: KillPoint;
	/** With the action `up`: every container is made anew, and none is started. */
	noStart?: boolean;
	/**
	 * With the action `up`: only what `up` does before it starts anything. A container that is as it should be stays as it is, a paused one
	 * too. For these services and none they depend on, or for all (null).
	 */
	createOnly?: { services: string[] | null };
	/** With the action `up`: told directly before Compose is run. An error of it ends the action, and nothing was changed. */
	beforeUp?: () => Promise<void>;
	/** Why the data disk of this Docker volume is not the one that is there now, or null: then nothing of the app starts. */
	dataNotHere?: (volume: string) => string | null;
	/** This is the unit of another box: only the deploy of an inline stack, and nothing that runs outside its containers. */
	boxed?: boolean;
}

/** What a box's apply never does, whatever its input says (the shared schema refuses it too; this does not rely on it). */
function assertBoxed(input: StackApplyInput): void {
	const local = Object.values(input.frozen.services).some((service) => {
		const image = (service as { image?: unknown } | null)?.image;
		return typeof image === "string" && isLocalImageRef(image);
	});
	// a box removes an app by its own rules (`box-remove.ts`), never by this one
	if (
		input.action === "remove" ||
		input.action === "pause" ||
		input.action === "unpause" ||
		input.sourceKind !== "inline" ||
		input.commit !== null ||
		input.hooks.pre !== "" ||
		input.hooks.post !== "" ||
		Object.keys(input.proxyIps).length > 0 ||
		input.remove !== null ||
		(input.action === "deploy" && input.service !== null) ||
		local
	)
		throw new Error("This box does not do that");
}

/** The line of Compose's output that says why `up` failed (an unhealthy container first), or null. */
export function whyItFailed(lines: string[]): string | null {
	const newest = [...lines].reverse();
	const pick = (pattern: RegExp) => newest.find((l) => pattern.test(l));
	const line =
		pick(/unhealthy/i) ??
		pick(
			/dependency failed|exited \(|exit code|no such|not found|denied|invalid|bind/i,
		) ??
		pick(/\b(error|failed)\b/i);
	return line ? line.trim().slice(0, 300) : null;
}

/** The last lines of the containers that did not come up, appended to the job's log. */
async function logTails(
	docker: DockerDriver,
	project: string,
	log: (line: string) => void,
): Promise<void> {
	try {
		for (const c of await docker.containers({ project, all: true })) {
			if (c.state === "running" && c.health !== "unhealthy") continue;
			log(`--- last log lines of ${c.name} (${c.state}) ---`);
			const tail = docker.logs([c.id], { tail: 20, follow: false }, (line) =>
				log(line.text),
			);
			await tail.done;
		}
	} catch {
		// the log is a help, not a requirement
	}
}

/** The ids of the project's containers, or null when Docker cannot be asked. */
async function containerIds(
	docker: DockerDriver,
	project: string,
): Promise<Set<string> | null> {
	try {
		return new Set(
			(await docker.containers({ project, all: true })).map((c) => c.id),
		);
	} catch {
		return null;
	}
}

/**
 * G1-7 I-15, G1-8 I-17: whether a failed `up` made any container of the project, told by an id that was not there
 * before `up` (a label such as Compose's `config_files` is left on containers by every earlier deploy, so it cannot
 * tell). When Docker cannot be asked, it is taken as yes: the folder then keeps the new commit, which passed the gate.
 */
async function upMadeContainers(
	docker: DockerDriver,
	project: string,
	before: Set<string> | null,
): Promise<boolean> {
	const after = await containerIds(docker, project);
	if (!before || !after) return true;
	for (const id of after) if (!before.has(id)) return true;
	return false;
}

function needLayout(env: ApplyEnv): StackLayout {
	if (!env.layout) throw new Error("apply needs the paths of the stack");
	return env.layout;
}

/** Every value of the input that must never be in a log line. */
function redactorOf(input: StackApplyInput): ValueRedactor {
	const redactor = new ValueRedactor();
	redactor.learn(Object.values(input.env.secret));
	redactor.learn(input.registryAuth.map((l) => l.password));
	return redactor;
}

/** The project of a deploy that has not succeeded yet: the model and override beside the last good ones. */
export function nextProjectOf(name: string, l: StackLayout): ComposeProject {
	return {
		...composeProjectOf(name, l, () => false),
		files: [l.frozenNext, l.overrideNext],
		envFiles: [l.frozenEnvNext, l.stackEnv, l.secretsEnv],
	};
}

/**
 * The part of a stack job that changes the host: files, pull, start, verify (a deploy), or one action, or the removal.
 * Reads no database and no vault; everything comes in with the input and the environment.
 *
 * A deploy ends at Verify without ending that step: the caller settles the revision and then ends it (the order the job
 * has always had).
 */
export async function applyStack(
	input: StackApplyInput,
	env: ApplyEnv,
): Promise<StackApplyResult> {
	if (env.boxed) assertBoxed(input);
	const redactor = redactorOf(input);
	const log = (line: string) => env.log(redactor.apply(line));
	if (input.action === "deploy") return applyDeploy(input, env, redactor, log);
	if (input.action === "remove") return applyRemove(input, env);
	return applyAction(input, env, redactor, log);
}

/**
 * The volumes of the data neod has placed for this app are there and right, before Compose or Docker see their names. `up`: the project
 * that goes up, whose other volumes neod makes where Compose would not. Not on a box: no data is placed there, and what an app made there
 * is recorded around Compose's own work.
 */
async function dataReady(
	docker: DockerDriver,
	/** The override that is started: a deploy's own one, which is not in place yet. */
	override: string,
	stack: string,
	log: (line: string) => void,
	up: ComposeProject | null,
	notHere: ApplyEnv["dataNotHere"],
): Promise<void> {
	await readyVolumes(docker, dataVolumesOf(override, stack), {
		log,
		...(notHere ? { notHere } : {}),
	});
	if (up)
		await readyNamed(
			docker,
			stack,
			async () =>
				(await docker.compose.config(up, { interpolate: true })).model,
			log,
		);
}

const emptyResult = (env: ApplyEnv, step: string): StackApplyResult => ({
	images: [],
	filesCommit: null,
	filesChanged: null,
	filesNote: null,
	note: null,
	durationMs: env.clock() - env.started,
	step,
});

/**
 * A lifecycle action without Compose, for a stack with no frozen model whose folder neod does not read: what runs is
 * stopped, started or removed as it is. Nothing new is made.
 */
async function actOnContainers(
	input: StackApplyInput,
	env: ApplyEnv,
	why: string,
): Promise<void> {
	const { action, service } = input;
	if (action !== "stop" && action !== "start" && action !== "restart")
		if (action !== "down") throw new Error(why);
	env.log(`${why}. Acting on the containers themselves`);
	const all = await env.docker.containers({ project: input.name, all: true });
	for (const c of all) {
		if (service && c.service !== service) continue;
		if (action === "start" || action === "restart")
			await env.docker.containerAction(c.id, action);
		else
			await env.docker.containerAction(
				c.id,
				action === "down" ? "remove" : "stop",
			);
	}
}

/** The line of a deploy log about the limit on what Compose may open. */
const wallLine = (wall: WallState): string =>
	wall.on
		? "Compose may open only this stack's own folder and what it needs to run"
		: `Compose runs without its second protection: ${wallReason(wall.why)}`;

/**
 * What an `up` may have to build with (Compose builds a missing image by itself, from the model it is given); `closed`: why it
 * must not build one now. An image that is there starts either way.
 */
async function upBuilds(
	env: ApplyEnv,
	layout: StackLayout,
	project: ComposeProject,
	log: (line: string) => void,
): Promise<{ builds?: ComposeBuilds; closed?: string }> {
	const compose = env.docker.compose;
	try {
		const model = existsSync(layout.frozen)
			? (JSON.parse(await readFile(layout.frozen, "utf8")) as ComposeModel)
			: (await compose.config(project, { interpolate: true })).model;
		if (
			!Object.values(model.services).some(
				(s) => (s as Record<string, unknown>).build,
			)
		)
			return {};
		const dirs = { root: layout.projectDir, base: layout.composeDir };
		const silent = await silentForBuild(
			[dirs.root, ...namedPaths(model, dirs)],
			log,
			env.asking,
		);
		if (silent !== null)
			return {
				closed: `${silent}, which a build of this stack needs, did not answer within 30 seconds.`,
			};
		const builds = buildReads(model, dirs);
		const [refused] = builds.refused;
		if (refused !== undefined) return { closed: refusedBuildText(refused) };
		const closed = await compose.closedBuildInput(project, builds, {
			signal: env.signal,
		});
		return closed ? { closed: closed.message } : { builds };
	} catch (error) {
		if (isWallError(error)) throw error;
		// what a build would read is not known, so nothing is built; the `up` has its own word about a broken model
		return { closed: "neod could not look at what a build would read." };
	}
}

/**
 * What the `up` of a deploy may build with. Throws where a build input does not answer, may not be opened or would be closed
 * by the limit on Compose: the builder sends such a folder as empty, and the deploy would succeed without its files.
 */
async function deployBuilds(
	env: ApplyEnv,
	project: ComposeProject,
	model: ComposeModel,
	dirs: { root: string; base: string },
	log: (line: string) => void,
) {
	const silent = await silentForBuild(
		[dirs.root, ...namedPaths(model, dirs)],
		log,
		env.asking,
	);
	if (silent !== null)
		throw new Error(
			`${silent}, which this build needs, did not answer within 30 seconds (is the server of that share reachable?). Nothing was started. Try again.`,
		);
	const builds = buildReads(model, dirs);
	const [refused] = builds.refused;
	if (refused !== undefined) throw new Error(refusedBuildText(refused));
	const closed = await env.docker.compose.closedBuildInput(project, builds, {
		signal: env.signal,
	});
	if (closed) throw closed;
	return builds;
}

/** `up`, `down`, `restart`, `stop`, `start`, `pause` or `unpause` of a stack that was deployed before. */
async function applyAction(
	input: StackApplyInput,
	env: ApplyEnv,
	redactor: ValueRedactor,
	log: (line: string) => void,
): Promise<StackApplyResult> {
	const action = input.action as Exclude<
		StackApplyInput["action"],
		"deploy" | "remove"
	>;
	const layout = needLayout(env);
	const project = composeProjectOf(input.name, layout);
	const compose = env.docker.compose;
	const services =
		env.createOnly?.services ?? (input.service ? [input.service] : undefined);
	// without a frozen model Compose reads the folder's compose file
	const unsafe = existsSync(layout.frozen)
		? null
		: await readsProblem(layout, compose, project, layout.neoDir);
	if (unsafe) {
		await actOnContainers(input, env, unsafe);
		return emptyResult(env, action);
	}
	log(compose.commandLine(project, action));
	try {
		if (action === "up" || action === "start" || action === "restart")
			await dataReady(
				env.docker,
				existsSync(layout.override)
					? readFileSync(layout.override, "utf8")
					: "",
				input.name,
				log,
				action === "up" && !env.boxed ? project : null,
				env.dataNotHere,
			);
		// a stack that sleeps paused: Compose starts nothing that is frozen, and a frozen process cannot stop cleanly
		if (action !== "pause" && action !== "unpause" && !env.createOnly)
			await unpausePaused(compose, project, log);
		if (action === "down") {
			await compose.down(project, {
				volumes: false,
				onLine: log,
				signal: env.signal,
			});
		} else if (action === "up") {
			const wall = await env.docker.wall?.().catch(() => null);
			if (wall && !wall.on) log(wallLine(wall));
			const { builds, closed } = await upBuilds(env, layout, project, log);
			if (closed) log(`${closed} A missing image is not built.`);
			await env.beforeUp?.();
			try {
				await compose.up(project, {
					...(builds ? { builds } : {}),
					...(closed ? { noBuild: true } : {}),
					...(env.noStart ? { noStart: true } : {}),
					...(env.createOnly ? { createOnly: true } : {}),
					...(env.createOnly?.services ? { noDeps: true } : {}),
					pull: input.recreate ? "missing" : "never",
					build: false,
					...(input.recreate === "started" ? { recreate: true } : {}),
					...(input.recreate === "stopped" ? { noStart: true } : {}),
					wait: true,
					waitTimeoutS: 300,
					...(services ? { services } : {}),
					onLine: log,
					signal: env.signal,
				});
			} catch (error) {
				if (!closed || env.signal.aborted) throw error;
				// what Docker said first: the job's message is cut, and the reason may have nothing to do with a build
				throw new Error(
					`${messageOf(error).slice(0, 300)} (A missing image was not built: ${closed})`,
				);
			}
		} else {
			await compose.action(project, action, {
				...(services ? { services } : {}),
				onLine: log,
			});
		}
	} catch (error) {
		// The message is stored in the job row and shown in the Deployments tab: no secret value in it.
		const text = redactor.apply(messageOf(error));
		// (a sentence of the limit on Compose is not cut: its end says what to do)
		throw new Error(isWallError(error) ? text : text.slice(0, 500));
	}
	return emptyResult(env, action);
}

/**
 * Takes a stack down (`compose down --remove-orphans`, volumes only when asked), then removes the project folder when
 * asked, and never for a directory source (the owner's files). When Compose cannot read the project any more, the
 * containers of the project label are removed one by one instead.
 */
async function applyRemove(
	input: StackApplyInput,
	env: ApplyEnv,
): Promise<StackApplyResult> {
	const r = input.remove;
	if (!r) throw new Error("nothing to remove");
	const docker = env.docker;
	env.step(0, "running");
	const override = join(r.neoDir, "override.yaml");
	const variables = [
		join(r.neoDir, "stack.env"),
		join(r.neoDir, "secrets.env"),
	].filter((f) => existsSync(f));
	const unsafe = await readsProblem(
		r,
		docker.compose,
		{
			name: input.name,
			directory: r.composeDir,
			root: r.projectDir,
			reads: [r.neoDir],
			files: [],
			envFiles: [join(r.composeDir, ".env"), ...variables],
		},
		r.neoDir,
	);
	// a folder neod does not read: the model the containers were made from, where there is one
	const frozen = join(r.neoDir, "frozen.json");
	const project: ComposeProject = {
		name: input.name,
		directory: r.composeDir,
		root: r.projectDir,
		reads: [r.neoDir],
		files: [unsafe ? frozen : r.composeFile, override].filter((f) =>
			existsSync(f),
		),
		envFiles: unsafe
			? [join(r.neoDir, "frozen.env"), ...variables].filter((f) =>
					existsSync(f),
				)
			: withProjectEnv(r.composeDir, variables, existsSync),
	};
	let down = false;
	if (unsafe) env.log(unsafe);
	if (existsSync(unsafe ? frozen : r.composeFile)) {
		try {
			env.progress(null, "docker compose down");
			await docker.compose.down(project, {
				volumes: r.removeVolumes,
				onLine: (line) => env.log(line),
				signal: env.signal,
			});
			down = true;
		} catch (error) {
			if (env.signal.aborted) throw error;
			env.log(
				`compose down failed (${error instanceof Error ? error.message : "error"}); removing the containers one by one`,
			);
		}
	}
	if (!down) {
		for (const c of await docker.containers({
			project: input.name,
			all: true,
		})) {
			env.log(`removing ${c.name}`);
			await docker.containerAction(c.id, "remove");
		}
	}
	env.step(0, "done");
	env.kill?.("removed:containers");
	if (r.removeProjectDir) {
		env.step(1, "running");
		env.progress(null, "Removing the project folder");
		// A directory source's folder is the owner's, except the one neo's own folder name points at (a stack detached from git).
		if (
			(input.sourceKind === "directory" &&
				r.projectDir !== join(r.projectsRoot, input.name)) ||
			r.projectDir === r.projectsRoot ||
			!isInside(r.projectsRoot, r.projectDir)
		)
			throw new Error("refusing to remove a folder that is not a stack's own");
		await rm(r.projectDir, { recursive: true, force: true });
		env.step(1, "done");
	}
	return emptyResult(env, "remove");
}

async function applyDeploy(
	input: StackApplyInput,
	env: ApplyEnv,
	redactor: ValueRedactor,
	log: (line: string) => void,
): Promise<StackApplyResult> {
	const l = needLayout(env);
	const files = env.files;
	if (input.snapshot && !files)
		throw new Error("apply needs the store of the stack's files");
	const docker = env.docker;
	const compose = docker.compose;
	const steps = stepper(env);
	const kill = env.kill ?? (() => {});
	const model = input.frozen as unknown as ComposeModel;
	const rev = input.revision ?? 0;
	const git = input.sourceKind === "git";
	let project = nextProjectOf(input.name, l);
	// whether this deploy's Compose is limited, said once; a driver without a Docker of its own has no answer
	const wall = await docker.wall?.().catch(() => null);
	if (wall) log(wallLine(wall));

	// ---- 3. write files (the second part: plan has decided what they hold) ----
	// The variables the files of Compose and the override read, in the state folder (0600, atomic). Both the old and the new set
	// read them in place.
	writeEnvFile(
		l.stackEnv,
		Object.entries(input.env.plain).map(([key, value]) => ({ key, value })),
	);
	writeEnvFile(
		l.secretsEnv,
		Object.entries(input.env.secret).map(([key, value]) => ({ key, value })),
	);
	// C-3: what was just checked is what runs. The model goes to a file only neo can write and Compose is pointed at that
	// file, so a container with a writable mount of the project folder cannot rewrite `compose.yaml`, `.env` or an included
	// file between the check and the start. It is written under a temporary name, with its override, and becomes the
	// deployed set once `up` has worked (I4): a deploy that fails leaves the files of the last good one.
	writeFileAtomic(l.frozenNext, JSON.stringify(input.frozen), { mode: 0o600 });
	kill("wrote:frozenNext");
	writeFileAtomic(l.frozenEnvNext, input.frozenEnv, { mode: 0o600 });
	kill("wrote:frozenEnvNext");
	writeFileAtomic(l.overrideNext, input.override, { mode: 0o600 });
	kill("wrote:overrideNext");
	// shown in place of the override, with the values that are secret now: a later change of one must not bring
	// the old value back into view
	writeFileAtomic(l.deployedOverrideNext, redactor.apply(input.override), {
		mode: 0o600,
	});
	kill("wrote:deployedOverrideNext");
	// "What gets deployed": the merged text is made now, without any value filled in (`frozen.json` holds them
	// all and is never shown). It is a view only, so a Compose that cannot make it does not stop the deploy.
	try {
		// (the env files are neod's own here, so the folder's `.env` is not read; nothing opens an env_file)
		const unsafe = composeReads({ ...l, ownEnv: true }).issues[0]?.message;
		if (unsafe) throw new Error(unsafe);
		const merged = await compose.mergedText({
			name: input.name,
			directory: l.composeDir,
			root: l.projectDir,
			reads: [l.neoDir],
			files: [l.composeFile, l.overrideNext],
			envFiles: [l.frozenEnvNext, l.stackEnv, l.secretsEnv],
		});
		writeFileAtomic(l.deployedNext, redactor.apply(merged), { mode: 0o600 });
	} catch (error) {
		log(
			`The merged view of this deploy could not be made: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	kill("wrote:deployedNext");
	const pre = input.hooks.pre.trim();
	if (pre !== "") {
		// a hook may make containers of the stack
		markStarting(l);
		log("running the pre-deploy hook");
		const hook = await runHook(input.hooks.pre, {
			cwd: l.projectDir,
			stack: input.name,
			revision: rev,
			onLine: log,
			signal: env.signal,
		});
		if (hook.aborted) throw new Error("cancelled");
		if (hook.code !== 0)
			throw new Error(
				hook.timedOut
					? "the pre-deploy hook timed out"
					: `the pre-deploy hook failed (exit ${hook.code})`,
			);
	}
	steps.end(WRITE);

	// ---- 4. pull ----
	const hasBuild = Object.values(model.services).some(
		(s) => (s as Record<string, unknown>).build !== undefined,
	);
	steps.begin(PULL, "Pulling images");
	// A `local/` image is built by neo: Docker would read it as a Docker Hub name, so it is never pulled. A missing
	// one fails `up` with Docker's own message.
	const modelServices = Object.entries(model.services);
	const toPull = modelServices
		.filter(([, s]) => {
			const image = (s as Record<string, unknown>).image;
			return !(typeof image === "string" && isLocalImageRef(image));
		})
		.map(([name]) => name);
	const skipped = modelServices.length - toPull.length;
	try {
		if (toPull.length === 0) {
			log("Local images are used as they are: nothing to pull");
		} else {
			if (skipped > 0)
				log(
					`Local images are used as they are: pulling ${toPull.length} of ${modelServices.length} services`,
				);
			await compose.pull(project, {
				onLine: log,
				signal: env.signal,
				...(input.registryAuth.length > 0 ? { auth: input.registryAuth } : {}),
				...(skipped > 0 ? { services: toPull } : {}),
			});
		}
	} catch (error) {
		if (env.signal.aborted || !hasBuild || isWallError(error)) throw error;
		log(
			`the pull failed, a service here is built instead: ${messageOf(error)}`,
		);
	}
	steps.end(PULL);

	// ---- 4b. snapshot the stack's files (an inline stack's folder is the owner's own files) ----
	// A snapshot never fails a deploy: what cannot be saved is logged and noted on the revision.
	steps.begin(SNAPSHOT, "Saving the files");
	let filesCommit: string | null = null;
	let filesChanged: StackFilesChanged | null = null;
	let filesNote: string | null = null;
	const noteFiles = (reason: string) => {
		filesNote = reason.slice(0, MAX_NOTE);
		env.record?.({ filesCommit: null, filesChanged: null, filesNote });
	};
	if (input.snapshot === null || !files) {
		log("Files are not versioned for this kind of stack");
	} else {
		const snapshot = input.snapshot;
		try {
			// refs of revisions that were pruned at the end of the last deploy go now
			await files
				.prune({
					id: input.stackId,
					keepRevs: snapshot.keepRevs,
					keep: notedCommits(l),
				})
				.catch((error) =>
					log(
						`Stack files: old snapshots could not be dropped: ${messageOf(error)}`,
					),
				);
			const snap = await files.snapshot({
				id: input.stackId,
				dir: l.projectDir,
				rev,
				excludePaths: snapshot.exclude,
				previousCommit: snapshot.previousCommit,
				...(env.filesMaxBytes === undefined
					? {}
					: { rules: { maxBytes: env.filesMaxBytes } }),
			});
			if (snap.commit !== null) {
				filesCommit = snap.commit;
				filesChanged = snap.changed ?? null;
				env.record?.({
					filesCommit: snap.commit,
					filesChanged,
					filesNote: null,
				});
				log(`Stack files: ${snap.changed?.total ?? 0} changed`);
				for (const path of snap.notVersioned.slice(0, MAX_LINK_LINES))
					log(`Not versioned (symlink): ${path}`);
				if (snap.notVersioned.length > MAX_LINK_LINES)
					log(
						`Not versioned (symlink): and ${snap.notVersioned.length - MAX_LINK_LINES} more`,
					);
			} else {
				const reason = snap.note ?? "the files could not be saved";
				log(`Stack files not versioned: ${reason}`);
				noteFiles(reason);
			}
		} catch (error) {
			const reason = messageOf(error);
			log(`Stack files not versioned: ${reason}`);
			noteFiles(reason);
		}
	}
	steps.end(SNAPSHOT);

	// ---- 5. build (done by `up --build`) ----
	steps.begin(BUILD, hasBuild ? "Building images" : "Nothing to build");
	// the build inputs of the model that was approved, for this one `up`: judged before anything is taken down
	const builds = hasBuild
		? await deployBuilds(
				env,
				project,
				model,
				{ root: l.projectDir, base: l.composeDir },
				log,
			)
		: null;
	if (hasBuild)
		log("images with a build section are built as the stack starts");
	steps.end(BUILD);

	// ---- 6. start ----
	steps.begin(START, "Starting the stack");
	if (input.recreateNetworks) {
		log("the networks change: taking the stack down first");
		await compose.down(project, {
			volumes: false,
			onLine: log,
			signal: env.signal,
		});
	}
	const recent: string[] = [];
	const before = git ? await containerIds(docker, input.name) : null;
	try {
		await dataReady(
			docker,
			input.override,
			input.name,
			log,
			env.boxed ? null : project,
			env.dataNotHere,
		);
		await unpausePaused(compose, project, log);
		markStarting(l);
		await compose.up(project, {
			pull: "never",
			build: hasBuild,
			...(builds ? { builds } : {}),
			wait: true,
			waitTimeoutS: 300,
			onLine: (line) => {
				recent.push(line);
				if (recent.length > 40) recent.shift();
				log(line);
			},
			signal: env.signal,
		});
	} catch (error) {
		// G1-7 I-15: containers `up` recreated from the new model bind into the new checkout (its commit passed the
		// gate); the folder stays with them, and that commit is what a later stop puts back
		if (git && (await upMadeContainers(docker, input.name, before))) {
			env.running?.record(input.commit);
			log(
				"up failed after it recreated containers from the new model: the project folder keeps the new commit",
			);
		}
		if (env.signal.aborted) throw error;
		await logTails(docker, input.name, log);
		// Compose reports a failure as the first line of its output ("Network ... Creating"); the reason is a later one.
		// What the limit on Compose refused already says all of it.
		const reason = isWallError(error) ? null : whyItFailed(recent);
		throw reason ? new Error(reason) : error;
	}
	// `up` has worked: this model and override are the deployed ones now.
	// G1-8 m-28: the commit goes in with the set, so a kill between the renames cannot leave it out.
	if (git && input.commit)
		writeFileAtomic(l.runningCommitNext, `${input.commit}\n`, { mode: 0o600 });
	kill("wrote:runningCommitNext");
	// `up` has worked: the containers run the new model, whatever happens to our own bookkeeping below. So the project folder
	// is never put back from here on (it stays with what runs), and a failure to save the files is told to the owner and
	// leaves the containers alone.
	env.running?.swapped();
	let bookkeeping: string | null = null;
	let lost: string | null = null;
	try {
		// I4: the new files become the set as a whole (marker, then the renames; the old merged text goes first). A marker that
		// cannot be written falls back to the plain renames.
		const done = commitSet(l, input.jobId, kill);
		if (!done.journaled) {
			bookkeeping = `The new state files were switched without the safety marker (${done.reason ?? "it could not be written"}).`;
			log(bookkeeping);
		}
		env.running?.record(input.commit);
	} catch (error) {
		if (!isFsError(error)) throw error;
		lost = messageOf(error);
		log(`The new state files could not be saved: ${lost}`);
		try {
			env.running?.record(input.commit);
		} catch {
			// the commit of the running containers could not be written either: the log line above says why
		}
	}
	if (lost !== null)
		throw new Error(
			`The stack is running its new version, but neod could not save the new state files (${lost}). Nothing was undone and the project folder stays as it is; free the disk space and deploy again.`,
		);
	project = composeProjectOf(input.name, l);
	steps.end(START);

	// ---- 7. verify ----
	steps.begin(VERIFY, "Checking the containers");
	const containers = await compose.ps(project);
	for (const [service, def] of Object.entries(model.services)) {
		const profiles = (def as Record<string, unknown>).profiles;
		if (Array.isArray(profiles) && profiles.length > 0) continue;
		const mine = containers.filter((c) => c.service === service);
		if (mine.length === 0) throw new Error(`${service} has no container`);
		for (const c of mine) {
			const fine =
				c.state === "running" || (c.state === "exited" && c.exitCode === 0);
			if (!fine) throw new Error(`${service} is ${c.state}`);
		}
	}
	for (const [service, expected] of Object.entries(input.proxyIps)) {
		for (const c of containers.filter((x) => x.service === service)) {
			const got = c.networks.find((n) => n.name === PROXY_NETWORK)?.ip;
			if (got !== expected)
				throw new Error(
					`ip mismatch for ${service}: expected ${expected}, got ${got ?? "none"}`,
				);
		}
	}
	const images = await compose.images(project);
	let note: string | null = null;
	const post = input.hooks.post.trim();
	if (post !== "") {
		log("running the post-deploy hook");
		const hook = await runHook(input.hooks.post, {
			cwd: l.projectDir,
			stack: input.name,
			revision: rev,
			onLine: log,
			signal: env.signal,
		});
		if (hook.aborted) throw new Error("cancelled");
		if (hook.code !== 0) {
			note = hook.timedOut
				? "the post-deploy hook timed out"
				: `the post-deploy hook failed (exit ${hook.code})`;
			log(note);
		}
	}
	return {
		images,
		filesCommit,
		filesChanged,
		filesNote,
		note: note ?? bookkeeping,
		durationMs: env.clock() - env.started,
		step: DEPLOY_STEPS[VERIFY] as string,
	};
}
