import {
	existsSync,
	lstatSync,
	readdirSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { join } from "node:path";
import { createRealDocker, type DockerDriver } from "@neo/host";
import {
	StackApplyResultWire,
	StackApplyWire,
	StackId,
	StackName,
} from "@neo/shared";
import { z } from "zod";
import { defaultStackLocks, type StackLocks } from "../../agent/stack-locks.js";
import {
	applyStack,
	DEPLOY_STEPS,
	nextProjectOf,
	PREPARE,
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
import {
	bindSourcesToResolve,
	boxRefusalStatus,
	boxStackRules,
} from "../../stacks/box-rules.js";
import {
	readTextOrNull,
	writeComposeFile,
	writeFileAtomic,
} from "../../stacks/compose-file.js";
import { writeEnvFile } from "../../stacks/envfile.js";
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
import { jobKeyDir } from "../files.js";
import { ValueRedactor } from "../redact.js";
import { defineJob } from "../service.js";

// The kind a second box runs (second-box phase 3): the apply of one deploy of an inline stack, as a `neo-job-<id>` unit that
// outlives the connection to box 1. It has no database and no vault: everything is in `input.json`, which box 1 sent, the
// agent wrote 0600, and this unit reads and deletes before it does anything else. Box 1 is not trusted to have checked
// anything about this box: the input's shape, the folder, the links in it, and that the files and the project are this app's.

export const StackApplyParams = z.object({
	stackId: StackId,
	name: StackName,
	action: z.literal("deploy"),
});

export const INPUT_FILE = "input.json";
/** Whose files a stack's folders on this box are (invariant I5). */
export const OWNER_FILE = "owner.json";
export const StackOwner = z.object({
	stackId: StackId,
	name: StackName,
	/** This box's id on box 1, and a hash of box 1's machine id. */
	box: z.string().max(64),
	createdBy: z.string().max(128),
});

/** Longer than any container action of the agent holds the lock. */
const LOCK_WAIT_MS = 150_000;
const MAX_MESSAGE = 500;

export interface BoxApplyDeps {
	roots: StackRoots;
	locks: StackLocks;
	/** The box's Docker (default: the real one, with registry logins below the unit's runtime folder). */
	docker?: DockerDriver;
	listening(): Promise<Set<number>>;
	clock(): number;
	lockWaitMs?: number;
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

/** The stack id that owns the files of `name` on this box, or null. */
export function ownerOfName(state: string, name: string): string | null {
	let ids: string[] = [];
	try {
		ids = readdirSync(state);
	} catch {
		return null;
	}
	for (const id of ids) {
		const text = readTextOrNull(join(state, id, OWNER_FILE));
		if (text === null) continue;
		try {
			const owner = StackOwner.safeParse(JSON.parse(text));
			if (owner.success && owner.data.name === name) return owner.data.stackId;
		} catch {
			// a torn owner file names nobody
		}
	}
	return null;
}

/**
 * I5: the owner file of a stack is written once, at its first apply, and never replaced. A folder or files of another app's
 * name stay as they are and the apply is refused.
 */
export function claimOwner(
	roots: StackRoots,
	layout: StackLayout,
	owner: z.infer<typeof StackOwner>,
): void {
	const path = join(layout.neoDir, OWNER_FILE);
	const other = () =>
		new Error(
			`The files of an app named ${owner.name} on this box belong to another app; neod leaves them alone`,
		);
	const named = ownerOfName(roots.state, owner.name);
	if (named !== null && named !== owner.stackId) throw other();
	const text = readTextOrNull(path);
	if (text !== null) {
		const parsed = StackOwner.safeParse(jsonOrNull(text));
		if (!parsed.success)
			// whose files these are cannot be told any more: nothing is taken over and nothing replaced
			throw new Error(
				`${path} is damaged, so neod leaves the files of ${owner.name} alone. Move it and ${layout.projectDir} away, then deploy again`,
			);
		if (
			parsed.data.stackId !== owner.stackId ||
			parsed.data.name !== owner.name
		)
			throw other();
		return;
	}
	if (existsSync(layout.projectDir))
		throw new Error(
			`The folder ${layout.projectDir} is already on this box and is not this app's; neod leaves it alone`,
		);
	// whole or not there, also after a power cut
	writeFileAtomic(path, JSON.stringify(owner), { mode: 0o600, durable: true });
}

function jsonOrNull(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/** A link a container put into the folder must not make a bind or a file reach outside it. */
function assertInFolder(
	model: Parameters<typeof bindSourcesToResolve>[0],
	layout: StackLayout,
): void {
	const outside = () =>
		new Error(boxRefusalStatus({ code: "outside", service: null }));
	if (lstatSync(layout.projectDir).isSymbolicLink()) throw outside();
	const root = realpathSync(layout.projectDir);
	for (const source of bindSourcesToResolve(model, layout.projectDir))
		if (!isInside(root, realPath(source))) throw outside();
}

export function createStackApplyJob(getDeps: () => BoxApplyDeps) {
	return defineJob({
		kind: "stack.apply",
		params: StackApplyParams,
		steps: () => [...DEPLOY_STEPS],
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
			const parsed = StackApplyWire.safeParse(json);
			const p = ctx.params;
			if (
				!parsed.success ||
				parsed.data.jobId !== ctx.id ||
				parsed.data.stackId !== p.stackId ||
				parsed.data.name !== p.name
			)
				throw new Error("The input of this deploy is not valid");
			const input = parsed.data;
			const redactor = new ValueRedactor();
			redactor.learn(Object.values(input.env.secret));
			redactor.learn(
				input.registryAuth.flatMap((a) => [
					a.password,
					Buffer.from(`${a.username}:${a.password}`).toString("base64"),
				]),
			);
			const log = (line: string) => ctx.log(redactor.apply(line));
			const deps = getDeps();
			const docker =
				deps.docker ??
				(process.env.NEO_HOST === "mock"
					? ctx.host.docker
					: createRealDocker({ tmpDir: jobKeyDir(join(dir, ".."), ctx.id) }));
			const started = deps.clock();
			let step = PREPARE;
			const sink = {
				step(index: number, state: "running" | "done" | "failed") {
					if (state === "running") step = index;
					ctx.step(index, state);
				},
				progress: (percent: number | null, message: string) =>
					ctx.progress(percent, message),
			};

			const run = async () => {
				const layout = stackLayout(deps.roots, {
					id: input.stackId,
					name: input.name,
					source: { kind: "inline" },
				});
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
				const composeText = input.files[0]?.text ?? "";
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
				const [refusal] = boxStackRules(final, layout.projectDir, {
					composeText,
				});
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
							c.project === input.name &&
							c.labels["dev.neo.stack"] === input.stackId,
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
						signal: ctx.signal,
						clock: deps.clock,
						started,
						files: new StackFiles({
							stateRoot: deps.roots.state,
							clock: deps.clock,
						}),
						boxed: true,
					},
				);
				sink.step(VERIFY, "done");
				return StackApplyResultWire.parse({
					...result,
					images: result.images.slice(0, 200),
					filesNote: result.filesNote?.slice(0, MAX_MESSAGE) ?? null,
					note: result.note?.slice(0, MAX_MESSAGE) ?? null,
				});
			};

			try {
				const wait = deps.lockWaitMs ?? LOCK_WAIT_MS;
				return await deps.locks.images(
					"shared",
					() => deps.locks.app(input.name, run, wait),
					wait,
				);
			} catch (error) {
				ctx.step(step, "failed");
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(redactor.apply(message).slice(0, MAX_MESSAGE));
			}
		},
	});
}

export const stackApplyJob = createStackApplyJob(() => envBoxApplyDeps());
