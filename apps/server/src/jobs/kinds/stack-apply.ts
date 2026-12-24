import {
	existsSync,
	lstatSync,
	mkdirSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { join } from "node:path";
import { createRealDocker, type DockerDriver } from "@neo/host";
import {
	type StackActionWire,
	StackApplyResultWire,
	type StackApplyWire,
	StackId,
	StackName,
	type StackRemoveWire,
	StackUnitAction,
	StackUnitWire,
} from "@neo/shared";
import { z } from "zod";
import { defaultStackLocks, type StackLocks } from "../../agent/stack-locks.js";
import {
	applyStack,
	DEPLOY_STEPS,
	nextProjectOf,
	PREPARE,
	type StepSink,
	VALIDATE,
	VERIFY,
} from "../../stacks/apply.js";
import { recoverApplyState } from "../../stacks/apply-journal.js";
import {
	assertProjectIsOwn,
	listeningPorts,
	portInUse,
	portText,
} from "../../stacks/box-checks.js";
import { assertOwner, claimOwner, entryAt } from "../../stacks/box-owner.js";
import {
	REMOVE_STEPS,
	type RemovePoint,
	removeFromBox,
} from "../../stacks/box-remove.js";
import {
	bindSourcesToResolve,
	boxRefusalStatus,
	boxStackRules,
} from "../../stacks/box-rules.js";
import { recordingVolumes } from "../../stacks/box-volumes.js";
import {
	readTextOrNull,
	writeComposeFile,
	writeFileAtomic,
} from "../../stacks/compose-file.js";
import { parseDotenv } from "../../stacks/dotenv.js";
import { writeEnvFile } from "../../stacks/envfile.js";
import { protectedOnBox } from "../../stacks/files-protect.js";
import { bindExclusions, bindSourcesOf } from "../../stacks/files-set.js";
import { StackFiles } from "../../stacks/files-snapshot.js";
import {
	isInside,
	type StackLayout,
	type StackRoots,
	stackLayout,
} from "../../stacks/layout.js";
import { modelHashOf } from "../../stacks/model-hash.js";
import { realPath } from "../../stacks/risk.js";
import {
	keepRollback,
	noteRollback,
	undoRollback,
	withNotBack,
} from "../../stacks/rollback-files.js";
import { wallOptions } from "../../stacks/wall-options.js";
import { jobKeyDir } from "../files.js";
import { ValueRedactor } from "../redact.js";
import { defineJob } from "../service.js";
import { ACTION_LABEL } from "./stack-action.js";

// The kind a second box runs (second-box phase 3): one deploy of an inline stack, one start, stop, restart, down or up of it,
// or its removal, as a `neo-job-<id>` unit that outlives the connection to box 1. It has no database and no vault: everything
// is in `input.json`, which box 1 sent, the agent wrote 0600, and this unit reads and deletes before it does anything else.
// Box 1 is not trusted to have checked anything about this box: the input's shape, the folder, the links in it, and that the
// files and the project are this app's.

export const StackApplyParams = z.object({
	stackId: StackId,
	name: StackName,
	action: StackUnitAction,
});

export const INPUT_FILE = "input.json";

/** Longer than any container action of the agent holds the lock. */
const LOCK_WAIT_MS = 150_000;
const MAX_MESSAGE = 500;
const NOT_DEPLOYED = "the stack has not been deployed yet";

export interface BoxApplyDeps {
	roots: StackRoots;
	locks: StackLocks;
	/** The box's Docker (default: the real one, with registry logins below the unit's runtime folder). */
	docker?: DockerDriver;
	listening(): Promise<Set<number>>;
	clock(): number;
	lockWaitMs?: number;
	/** Tests only: points of a removal where a unit is held or cut. */
	point?(at: RemovePoint, signal: AbortSignal): Promise<void>;
}

export function envBoxApplyDeps(
	env: Record<string, string | undefined> = process.env,
): BoxApplyDeps {
	return {
		roots: {
			projects: env.NEO_STACKS_ROOT ?? "/srv/stacks",
			state: env.NEO_STACKS_STATE ?? "/var/lib/neo/stacks",
		},
		locks: defaultStackLocks(),
		listening: () => listeningPorts(),
		clock: Date.now,
	};
}

const outsideError = () =>
	new Error(boxRefusalStatus({ code: "outside", service: null }));

/** A link a container put into the folder must not make a bind or a file reach outside it. */
function assertInFolder(
	model: Parameters<typeof bindSourcesToResolve>[0],
	layout: StackLayout,
): void {
	if (lstatSync(layout.projectDir).isSymbolicLink()) throw outsideError();
	const root = realpathSync(layout.projectDir);
	for (const source of bindSourcesToResolve(model, layout.projectDir))
		if (!isInside(root, realPath(source))) throw outsideError();
}

interface Unit {
	deps: BoxApplyDeps;
	docker: DockerDriver;
	layout: StackLayout;
	redactor: ValueRedactor;
	log(line: string): void;
	signal: AbortSignal;
	sink: StepSink;
	started: number;
}

const composeTextOf = (input: StackApplyWire): string =>
	input.files[0]?.text ?? "";

const storedFiles = (u: Unit) =>
	new StackFiles({ stateRoot: u.deps.roots.state, clock: u.deps.clock });

/**
 * A rollback: the files of the folder as they were at that revision, from this box's own copy, before its compose file is
 * written. Returns what the owner is told when the box has no such copy.
 */
async function restoreFiles(
	input: StackApplyWire,
	u: Unit,
): Promise<string | null> {
	const { restore } = input;
	const { layout, log } = u;
	if (!restore) return null;
	// what follows reads and writes in the folder: never through something put in its place
	const folder = entryAt(layout.projectDir);
	if (folder && !folder.isDirectory()) throw outsideError();
	const noteFiles = await noteRollback({
		layout,
		name: input.name,
		docker: u.docker,
		rev: input.revision ?? restore.rev,
		composeText: composeTextOf(input),
		log,
	});
	if (restore.commit === null) {
		log(`Files are left as they are: r${restore.rev} has no file snapshot`);
		return null;
	}
	const files = storedFiles(u);
	if (!(await files.has(input.stackId, restore.commit))) {
		const note = `The files of r${restore.rev} were not on ${restore.on}; the compose file and settings were rolled back.`;
		log(note);
		return note;
	}
	if (!folder) mkdirSync(layout.projectDir, { recursive: true });
	const after = restore.commit;
	const done = await files.restore(
		{
			id: input.stackId,
			dir: layout.projectDir,
			rev: restore.rev,
			targetCommit: after,
			currentExclude: await protectedOnBox({
				files,
				id: input.stackId,
				layout,
				keep: restore.keep,
				protect: restore.protect,
			}),
		},
		(before) => noteFiles({ before, after }),
	);
	log(`Restored ${done.restored} files, deleted ${done.deleted}`);
	return null;
}

/** The files of a rollback that is not running yet (I-8), in this box's folder of the app. */
const borrowed = (stack: { stackId: string; name: string }, u: Unit) => ({
	files: storedFiles(u),
	id: stack.stackId,
	name: stack.name,
	layout: u.layout,
	docker: u.docker,
	log: u.log,
});

async function deploy(input: StackApplyWire, u: Unit) {
	const { deps, docker, layout, log, sink } = u;
	sink.step(PREPARE, "running");
	sink.progress(0, "Preparing the folder");
	const containers = await docker.containers({ all: true });
	assertProjectIsOwn(
		containers,
		{ id: input.stackId, name: input.name },
		"this box",
	);
	claimOwner(deps.roots, layout, {
		stackId: input.stackId,
		name: input.name,
		box: input.box,
		createdBy: input.createdBy,
	});
	// I4: a deploy that was cut off after its marker is finished first; before it, the old set stays
	recoverApplyState(layout, { deploy: true, log });
	await undoRollback(borrowed(input, u));
	try {
		return await restoreAndRun(input, u, containers);
	} catch (error) {
		// does nothing once the containers were made
		const notBack = await undoRollback(borrowed(input, u));
		if (!notBack) throw error;
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(
			withNotBack(
				u.redactor.apply(message),
				u.redactor.apply(notBack),
				MAX_MESSAGE,
			),
		);
	}
}

async function restoreAndRun(
	input: StackApplyWire,
	u: Unit,
	containers: Awaited<ReturnType<DockerDriver["containers"]>>,
) {
	const { deps, docker, layout, log, sink } = u;
	const rolledBack = await restoreFiles(input, u);
	const composeText = composeTextOf(input);
	writeComposeFile(layout.composeFile, composeText);
	sink.step(PREPARE, "done");

	sink.step(VALIDATE, "running");
	sink.progress(12, "Checking the compose file");
	for (const [path, values] of [
		[layout.stackEnv, input.env.plain],
		[layout.secretsEnv, input.env.secret],
	] as const)
		writeEnvFile(
			path,
			Object.entries(values).map(([key, value]) => ({ key, value })),
		);
	writeFileAtomic(layout.frozenNext, JSON.stringify(input.frozen), {
		mode: 0o600,
	});
	writeFileAtomic(layout.frozenEnvNext, input.frozenEnv, { mode: 0o600 });
	writeFileAtomic(layout.overrideNext, input.override, { mode: 0o600 });
	// the model this box is about to run, as its own Compose reads it, judged by the same rules as on box 1
	const final = (
		await docker.compose.config(nextProjectOf(input.name, layout), {
			interpolate: true,
		})
	).model;
	const [refusal] = boxStackRules(final, layout.projectDir, { composeText });
	if (refusal) throw new Error(boxRefusalStatus(refusal));
	assertInFolder(final, layout);
	if (
		modelHashOf(input.frozen, input.override, input.frozenEnv) !==
		input.modelHash
	)
		throw new Error("The input of this deploy was changed on the way");
	const port = portInUse({
		model: final,
		directPort: input.directPort,
		listening: await deps.listening(),
		own: containers.filter(
			(c) =>
				c.project === input.name && c.labels["dev.neo.stack"] === input.stackId,
		),
	});
	if (port !== null) throw new Error(portText(port, "this box"));
	sink.step(VALIDATE, "done");

	const result = await applyStack(
		{
			...input,
			frozen: input.frozen,
			// what the snapshot leaves out is worked out here, from the model that runs here
			snapshot: input.snapshot && {
				...input.snapshot,
				exclude: bindExclusions(layout.projectDir, bindSourcesOf(final)),
			},
		},
		{
			...sink,
			docker,
			layout,
			log,
			signal: u.signal,
			clock: deps.clock,
			started: u.started,
			files: storedFiles(u),
			boxed: true,
			// whatever deploy it is: what runs now goes with the files that are there now
			running: { record: () => {}, swapped: () => keepRollback(layout) },
		},
	);
	sink.step(VERIFY, "done");
	const note = [rolledBack, result.note].filter(Boolean).join(" ");
	return { ...result, note: note === "" ? null : note };
}

/** The values in the stack's `secrets.env` here: nothing Compose prints of them is kept in a log. */
function learnSecrets(u: Unit): Record<string, string> {
	const text = readTextOrNull(u.layout.secretsEnv) ?? "";
	const secret = Object.fromEntries(
		parseDotenv(text).entries.map((e) => [e.key, e.value]),
	);
	u.redactor.learn(Object.values(secret));
	return secret;
}

/** Start, stop, restart, down or up of what was deployed here last. */
async function act(input: StackActionWire, u: Unit) {
	const { deps, docker, layout, log, sink } = u;
	const stack = { id: input.stackId, name: input.name };
	assertProjectIsOwn(await docker.containers({ all: true }), stack, "this box");
	if (!assertOwner(deps.roots, layout, stack)) throw new Error(NOT_DEPLOYED);
	recoverApplyState(layout, { deploy: false, log });
	await undoRollback(borrowed(input, u));
	if (!existsSync(layout.override)) throw new Error(NOT_DEPLOYED);
	const secret = learnSecrets(u);
	const frozen = readTextOrNull(layout.frozen);
	// Docker resolves a bind when a container starts: a link put into the folder since the deploy is looked for again
	if (input.action !== "stop" && input.action !== "down" && frozen !== null)
		assertInFolder(JSON.parse(frozen), layout);
	sink.step(0, "running");
	sink.progress(null, ACTION_LABEL[input.action]);
	const result = await applyStack(
		{
			v: 1,
			jobId: input.jobId,
			stackId: input.stackId,
			name: input.name,
			action: input.action,
			revision: null,
			sourceKind: "inline",
			commit: null,
			env: { plain: {}, secret },
			frozen: { services: {} },
			frozenEnv: "",
			override: "",
			hooks: { pre: "", post: "" },
			recreateNetworks: false,
			registryAuth: [],
			snapshot: null,
			proxyIps: {},
			remove: null,
			service: input.service,
		},
		{
			...sink,
			docker,
			layout,
			log,
			signal: u.signal,
			clock: deps.clock,
			started: u.started,
			boxed: true,
		},
	);
	sink.step(0, "done");
	return result;
}

async function remove(input: StackRemoveWire, u: Unit) {
	learnSecrets(u);
	const note = await removeFromBox(input, {
		...u.sink,
		roots: u.deps.roots,
		docker: u.docker,
		log: u.log,
		signal: u.signal,
		...(u.deps.point ? { point: u.deps.point } : {}),
	});
	return {
		images: [],
		filesCommit: null,
		filesChanged: null,
		filesNote: null,
		note,
		durationMs: u.deps.clock() - u.started,
		step: REMOVE_STEPS[1] as string,
	};
}

export function createStackApplyJob(getDeps: () => BoxApplyDeps) {
	return defineJob({
		kind: "stack.apply",
		params: StackApplyParams,
		steps: (p) =>
			p.action === "deploy"
				? [...DEPLOY_STEPS]
				: p.action === "remove"
					? REMOVE_STEPS
					: [ACTION_LABEL[p.action]],
		target: (p) => p.name,
		async run(ctx) {
			const dir = ctx.dir;
			if (!dir) throw new Error("This job has no folder");
			// the secrets are read and their file removed before anything else, whatever happens next
			const inputPath = join(dir, INPUT_FILE);
			const text = readTextOrNull(inputPath);
			rmSync(inputPath, { force: true });
			// a cancel that came before this unit ran has written the status already
			if (existsSync(join(dir, "status"))) throw new Error("cancelled");
			if (text === null) throw new Error("There is no input for this deploy");
			let json: unknown;
			try {
				json = JSON.parse(text);
			} catch {
				json = null;
			}
			const parsed = StackUnitWire.safeParse(json);
			const p = ctx.params;
			if (
				!parsed.success ||
				parsed.data.jobId !== ctx.id ||
				parsed.data.stackId !== p.stackId ||
				parsed.data.name !== p.name ||
				parsed.data.action !== p.action
			)
				throw new Error("The input of this deploy is not valid");
			const input = parsed.data;
			const redactor = new ValueRedactor();
			if (input.action === "deploy") {
				redactor.learn(Object.values(input.env.secret));
				redactor.learn(
					input.registryAuth.flatMap((a) => [
						a.password,
						Buffer.from(`${a.username}:${a.password}`).toString("base64"),
					]),
				);
			}
			const deps = getDeps();
			let step = 0;
			const layout = stackLayout(deps.roots, {
				id: input.stackId,
				name: input.name,
				source: { kind: "inline" },
			});
			const log = (line: string) => ctx.log(redactor.apply(line));
			const unit: Unit = {
				deps,
				docker: recordingVolumes(
					deps.docker ??
						(process.env.NEO_HOST === "mock"
							? ctx.host.docker
							: createRealDocker({
									tmpDir: jobKeyDir(join(dir, ".."), ctx.id),
									...wallOptions(process.env),
								})),
					layout,
					{ id: input.stackId, name: input.name },
					log,
				),
				layout,
				redactor,
				log,
				signal: ctx.signal,
				started: deps.clock(),
				sink: {
					step(index, state) {
						if (state === "running") step = index;
						ctx.step(index, state);
					},
					progress: (percent, message) => ctx.progress(percent, message),
				},
			};
			const wait = deps.lockWaitMs ?? LOCK_WAIT_MS;
			// every unit holds the app alone: it changes the whole project, and recovers its state files
			const alone = <T>(work: () => Promise<T>) =>
				deps.locks.app(input.name, work, wait);
			// a deploy and `up` make containers from images: none is removed between
			const withImages = <T>(work: () => Promise<T>) =>
				deps.locks.images("shared", () => alone(work), wait);

			try {
				const result =
					input.action === "deploy"
						? await withImages(() => deploy(input, unit))
						: input.action === "remove"
							? await alone(() => remove(input, unit))
							: input.action === "up"
								? await withImages(() => act(input, unit))
								: await alone(() => act(input, unit));
				return StackApplyResultWire.parse({
					...result,
					images: result.images.slice(0, 200),
					filesNote: result.filesNote?.slice(0, MAX_MESSAGE) ?? null,
					note: result.note?.slice(0, MAX_MESSAGE) ?? null,
				});
			} catch (error) {
				ctx.step(step, "failed");
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(redactor.apply(message).slice(0, MAX_MESSAGE));
			}
		},
	});
}

export const stackApplyJob = createStackApplyJob(() => envBoxApplyDeps());
