import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DockerDriver } from "@neo/host";
import {
	NEO_SELF_STOPPED_FILE,
	NeoSelfStoppedStacks,
	type StackName,
} from "@neo/shared";
import type { Db } from "../../db/open.js";
import type { JobService } from "../../jobs/service.js";
import type { StackJobDeps } from "../../stacks/job-deps.js";
import { composeProjectOf, stackLayout } from "../../stacks/layout.js";
import { StackStore } from "../../stacks/store.js";

// A restore of neo in place replaces the stacks' project folders and generated files (`/srv/stacks`, `/var/lib/neo/stacks`), which
// the containers of running stacks use directly (relative bind mounts, env files). Left running, they would keep writing into the
// folders that were moved aside, and the next start of each stack would silently use the backup's data. So the restore stops every
// running stack before the swap and writes their names where the neo that starts afterwards finds them; that neo (the restored one,
// or the old one when the swap was undone) starts them again from the folders that are there.

const markerPath = (restoredRoot: string): string =>
	join(restoredRoot, NEO_SELF_STOPPED_FILE);

export interface StoppedStack {
	name: string;
	services: string[];
}

/** The stacks that have a running service now. */
export async function runningStacks(
	deps: StackJobDeps,
	docker: Pick<DockerDriver, "containers">,
): Promise<StoppedStack[]> {
	const out: StoppedStack[] = [];
	for (const row of new StackStore(deps.db).list()) {
		if (row.box) continue;
		const services = [
			...new Set(
				(await docker.containers({ project: row.name }))
					.filter((c) => c.state === "running" && c.service)
					.map((c) => c.service as string),
			),
		];
		if (services.length > 0) out.push({ name: row.name, services });
	}
	return out;
}

/**
 * Writes the marker, then stops the services of each stack. Returns a function that starts them again (for a restore that does not
 * get as far as the swap) and removes the marker. A stack that cannot be stopped stops the whole thing: what was stopped runs again.
 */
export async function stopStacksForSwap(
	stacks: StoppedStack[],
	o: {
		deps: StackJobDeps;
		docker: Pick<DockerDriver, "compose">;
		restoredRoot: string;
		now: number;
		log: (line: string) => void;
	},
): Promise<{ startAgain: () => Promise<void> }> {
	const store = new StackStore(o.deps.db);
	const projectOf = (name: string) => {
		const row = store.byName(name);
		if (!row) throw new Error(`${name} does not exist any more`);
		return composeProjectOf(row.name, stackLayout(o.deps.roots, row));
	};
	const marker = markerPath(o.restoredRoot);
	await writeFile(
		marker,
		`${JSON.stringify({ v: 1, at: o.now, stacks: stacks.map((s) => s.name) } satisfies NeoSelfStoppedStacks)}\n`,
		{ mode: 0o600 },
	);
	const stopped: StoppedStack[] = [];
	const startAgain = async () => {
		for (const s of stopped.reverse())
			await o.docker.compose
				.action(projectOf(s.name), "start", {
					services: s.services,
					onLine: o.log,
				})
				.catch((e) =>
					o.log(`${s.name} did not start again: ${(e as Error).message}`),
				);
		stopped.length = 0;
		await rm(marker, { force: true });
	};
	try {
		for (const s of stacks) {
			o.log(`stopping ${s.name}: the restore replaces its folders`);
			stopped.push(s);
			await o.docker.compose.action(projectOf(s.name), "stop", {
				services: s.services,
				onLine: o.log,
			});
		}
	} catch (error) {
		await startAgain();
		throw error;
	}
	return { startAgain };
}

/**
 * After a swap has left its result: starts the stacks that the restore stopped, each with `up` from the folders that are there now.
 * A stack that is not in the database any more (made after the backup) or cannot be started is reported, the rest start. Removes
 * the marker. Nothing without a marker.
 */
export async function startStoppedStacks(d: {
	db: Db;
	jobs: Pick<JobService, "start">;
	restoredRoot: string;
	onError?: (what: string, error: unknown) => void;
}): Promise<string[]> {
	const file = markerPath(d.restoredRoot);
	let marker: NeoSelfStoppedStacks;
	try {
		marker = NeoSelfStoppedStacks.parse(
			JSON.parse(await readFile(file, "utf8")),
		);
	} catch {
		return [];
	}
	const store = new StackStore(d.db);
	const failed: string[] = [];
	for (const name of marker.stacks) {
		const row = store.byName(name);
		if (!row) {
			failed.push(name);
			d.onError?.(
				`the stack ${name} was stopped for the restore of neod but is not in the database now`,
				new Error("no such stack"),
			);
			continue;
		}
		try {
			await d.jobs.start("stack.action", {
				stack: name as StackName,
				stackId: row.id,
				action: "up",
			});
		} catch (error) {
			failed.push(name);
			d.onError?.(
				`the stack ${name} could not be started after the restore of neod`,
				error,
			);
		}
	}
	await rm(file, { force: true });
	return failed;
}
