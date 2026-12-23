import { existsSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ComposeProject, DockerDriver } from "@neo/host";
import type { StepSink } from "./apply.js";
import { recoverApplyState } from "./apply-journal.js";
import { assertProjectIsOwn } from "./box-checks.js";
import { assertOwner, entryAt, OWNER_FILE } from "./box-owner.js";
import { type StackRoots, stackLayout } from "./layout.js";

// The delete of an app on another box (second-box phase 3), run by a unit there. It removes only what the app's owner file
// says neod made for exactly this app (I5), never through a link, and in an order that a cut at any point can be finished by
// deleting again: containers, volumes (only when asked), the project folder, and the state folder with its owner file last.

/** The steps of the unit. */
export const REMOVE_STEPS = ["Take the stack down", "Remove the files"];

/** Points between the parts of a removal (tests stop and cut a unit there). */
export type RemovePoint =
	"remove:volumes" | "remove:folder" | "remove:state" | "remove:owner";

export interface BoxRemoval {
	stackId: string;
	name: string;
	removeVolumes: boolean;
	removeProjectDir: boolean;
}

export interface BoxRemoveEnv extends StepSink {
	roots: StackRoots;
	docker: DockerDriver;
	log(line: string): void;
	signal: AbortSignal;
	point?(at: RemovePoint, signal: AbortSignal): Promise<void>;
}

const LABEL = "dev.neo.stack";
const PROJECT = "com.docker.compose.project";
/** A volume Compose made without a name, as Docker names it. */
const UNNAMED = /^[a-f0-9]{64}$/;

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

export async function removeFromBox(
	input: BoxRemoval,
	env: BoxRemoveEnv,
): Promise<void> {
	const { docker } = env;
	const { stackId: id, name } = input;
	const layout = stackLayout(env.roots, {
		id,
		name,
		source: { kind: "inline" },
	});
	const point = (at: RemovePoint) =>
		env.point?.(at, env.signal) ?? Promise.resolve();
	const isLink = (path: string) =>
		new Error(
			`${path} is a link or not a folder, so neod leaves the files of ${name} alone. Move it away, then delete again`,
		);

	env.step(0, "running");
	env.progress(null, "Looking at what is there");
	const state = entryAt(layout.neoDir);
	if (state && !state.isDirectory()) throw isLink(layout.neoDir);
	const containers = await docker.containers({ all: true });
	assertProjectIsOwn(containers, { id, name }, "this box");
	const mine = containers.filter((c) => c.labels[LABEL] === id);

	if (!assertOwner(env.roots, layout, { id, name })) {
		// Nothing says these are this app's: only "there is nothing of it here" lets the delete go on.
		const nothing =
			mine.length === 0 &&
			(!state || readdirSync(layout.neoDir).length === 0) &&
			(!input.removeProjectDir || !entryAt(layout.projectDir));
		if (!nothing)
			throw new Error(
				`neod cannot tell that the files of ${name} on this box are this app's (${join(layout.neoDir, OWNER_FILE)} is not there), so it removes nothing. Deploy the app once more, or move ${layout.projectDir} and ${layout.neoDir} away, then delete again`,
			);
		if (state) rmdirSync(layout.neoDir);
		env.step(0, "done");
		env.step(1, "done");
		return;
	}
	const folder = entryAt(layout.projectDir);
	// as every unit of an app: a switch of the state files that was cut is finished (the model below is then whole)
	recoverApplyState(layout, { deploy: false, log: env.log });
	// looked at before anything is taken down
	if (input.removeProjectDir && folder && !folder.isDirectory())
		throw isLink(layout.projectDir);

	// the names of unnamed volumes are known only while the containers are there
	const unnamed = new Set(
		mine
			.flatMap((c) => c.mounts ?? [])
			.flatMap((m) =>
				m.type === "volume" && m.volume && UNNAMED.test(m.volume)
					? [m.volume]
					: [],
			),
	);
	// only the model neod keeps in the state folder: a container may have rewritten the compose file in its own folder
	const model = [layout.frozen, layout.frozenNext].find((f) => existsSync(f));
	if (model) {
		const override =
			model === layout.frozen ? layout.override : layout.overrideNext;
		const project: ComposeProject = {
			name,
			directory: layout.composeDir,
			files: [model, override].filter((f) => existsSync(f)),
			envFiles: [layout.stackEnv, layout.secretsEnv].filter((f) =>
				existsSync(f),
			),
		};
		try {
			env.progress(null, "docker compose down");
			await docker.compose.down(project, {
				volumes: false,
				onLine: env.log,
				signal: env.signal,
			});
		} catch (error) {
			if (env.signal.aborted) throw error;
			env.log(
				`compose down failed (${messageOf(error)}); removing the containers one by one`,
			);
		}
	}
	for (const c of await docker.containers({ project: name, all: true })) {
		if (c.labels[LABEL] !== id) continue;
		env.log(`removing ${c.name}`);
		await docker.containerAction(c.id, "remove");
	}
	await point("remove:volumes");
	if (input.removeVolumes) {
		env.progress(null, "Removing the volumes");
		// I5: only volumes that carry the project's label (a volume of another app that the file names is left alone)
		for (const volume of await docker.volumes()) {
			if (volume.labels[PROJECT] !== name && !unnamed.has(volume.name))
				continue;
			env.log(`removing the volume ${volume.name}`);
			try {
				await docker.removeVolume(volume.name);
			} catch (error) {
				throw new Error(
					`The volume ${volume.name} could not be removed (${messageOf(error)}). Delete the app without removing its volumes to keep it`,
				);
			}
		}
	}
	env.step(0, "done");

	env.step(1, "running");
	env.progress(null, "Removing the files");
	await point("remove:folder");
	if (input.removeProjectDir) {
		const now = entryAt(layout.projectDir);
		if (now && !now.isDirectory()) throw isLink(layout.projectDir);
		// links inside it are removed as links: nothing is followed out of the folder
		if (now) await rm(layout.projectDir, { recursive: true, force: true });
	}
	await point("remove:state");
	for (const entry of readdirSync(layout.neoDir))
		if (entry !== OWNER_FILE)
			await rm(join(layout.neoDir, entry), { recursive: true, force: true });
	// last: as long as anything of the app is here, the file that says it is the app's is too
	rmSync(join(layout.neoDir, OWNER_FILE), { force: true });
	await point("remove:owner");
	rmdirSync(layout.neoDir);
	env.step(1, "done");
}
