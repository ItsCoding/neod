import { existsSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ComposeProject, DockerDriver } from "@neo/host";
import type { StepSink } from "./apply.js";
import { recoverApplyState } from "./apply-journal.js";
import { assertProjectIsOwn } from "./box-checks.js";
import { assertOwner, entryAt, OWNER_FILE } from "./box-owner.js";
import { noteMounted, removeOwnVolumes } from "./box-volumes.js";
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

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/** Returns what the owner is told about what stayed, or null. */
export async function removeFromBox(
	input: BoxRemoval,
	env: BoxRemoveEnv,
): Promise<string | null> {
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
				`neod cannot tell that the files of ${name} on this box are this app's (${join(layout.neoDir, OWNER_FILE)} is not there), so it removes nothing. Move ${layout.projectDir} and ${layout.neoDir} away, deploy the app once more, then delete it`,
			);
		if (state) rmdirSync(layout.neoDir);
		env.step(0, "done");
		env.step(1, "done");
		return null;
	}
	const folder = entryAt(layout.projectDir);
	// as every unit of an app: a switch of the state files that was cut is finished (the model below is then whole)
	recoverApplyState(layout, { deploy: false, log: env.log });
	// looked at before anything is taken down
	if (input.removeProjectDir && folder && !folder.isDirectory())
		throw isLink(layout.projectDir);

	// what only the containers tell is written down before they go
	await noteMounted(docker, layout, { id, name });
	let down = false;
	// only the models neod keeps in the state folder: a container may have rewritten the compose file in its own folder
	const kept: ComposeProject[] = [
		[layout.frozen, layout.override],
		[layout.frozenNext, layout.overrideNext],
	]
		.filter(([model]) => existsSync(model as string))
		.map((files) => ({
			name,
			directory: layout.composeDir,
			root: layout.projectDir,
			reads: [layout.neoDir],
			files: files.filter((f) => existsSync(f as string)) as string[],
			envFiles: [layout.stackEnv, layout.secretsEnv].filter((f) =>
				existsSync(f),
			),
		}));
	const [project] = kept;
	if (project) {
		try {
			env.progress(null, "docker compose down");
			await docker.compose.down(project, {
				volumes: false,
				onLine: env.log,
				signal: env.signal,
			});
			down = true;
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
	// without compose's `down` the project's networks are still there; one that nothing uses goes, or is said
	if (!down)
		for (const network of await docker.networks()) {
			if (network.labels[PROJECT] !== name || network.containers.length > 0)
				continue;
			env.log(`removing the network ${network.name}`);
			try {
				await docker.removeNetwork(network.name);
			} catch (error) {
				env.log(
					`the network ${network.name} stays: it could not be removed (${messageOf(error)})`,
				);
			}
		}
	await point("remove:volumes");
	let note: string | null = null;
	if (input.removeVolumes) {
		env.progress(null, "Removing the volumes");
		note = await removeOwnVolumes({
			docker,
			layout,
			state: env.roots.state,
			stack: { id, name },
			log: env.log,
		});
	}
	env.step(0, "done");

	env.step(1, "running");
	env.progress(null, "Removing the files");
	await point("remove:folder");
	if (input.removeProjectDir) {
		const now = entryAt(layout.projectDir);
		if (now && !now.isDirectory()) throw isLink(layout.projectDir);
		// links inside it are removed as links: nothing is followed out of the folder
		if (now)
			try {
				await rm(layout.projectDir, { recursive: true, force: true });
			} catch (error) {
				const { code } = error as NodeJS.ErrnoException;
				if (code !== "EACCES" && code !== "EPERM") throw error;
				// a container that runs as root writes folders this unit's user cannot empty
				throw new Error(
					`${layout.projectDir} holds files that neod may not remove (a container wrote them as another user). Delete the app again without removing its folder, or remove the folder on that computer with sudo first`,
				);
			}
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
	return note;
}
