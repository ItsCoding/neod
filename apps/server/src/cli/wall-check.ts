import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRealDocker, type DockerDriver, type WallState } from "@neo/host";
import { escapeUnsafeNameChars, StackSource } from "@neo/shared";
import Database from "better-sqlite3";
import type { StackRoots } from "../stacks/layout.js";
import { checkStacks, type WallStack } from "../stacks/wall-check.js";
import { wallOptions } from "../stacks/wall-options.js";
import { readWallReport, WALL_REPORT } from "../stacks/wall-report.js";
import { wallReason } from "../stacks/wall-text.js";
import { EXIT } from "./exit.js";

// `neo docker wall-check`: what `stacks/wall-check.ts` finds, as a table. It can be run from an unpacked release before that
// release is the active one, so it migrates nothing and reads only the columns every release has had.

export interface WallCheckCliDeps {
	docker?: DockerDriver;
	now?: () => number;
}

interface Io {
	out(line: string): void;
	err(line: string): void;
}

/** The stacks of this server, from a database that may be older than this program. */
function stacksOf(path: string): WallStack[] {
	const db = new Database(path, { readonly: true, fileMustExist: true });
	try {
		const columns = (
			db.prepare("PRAGMA table_info(stack)").all() as { name: string }[]
		).map((c) => c.name);
		if (columns.length === 0) return [];
		const elsewhere = columns.includes("box") ? "WHERE box = 'local' " : "";
		const rows = db
			.prepare(`SELECT id, name, source FROM stack ${elsewhere}ORDER BY name`)
			.all() as { id: string; name: string; source: string }[];
		return rows.map((row) => ({
			id: row.id,
			name: row.name,
			source: StackSource.parse(JSON.parse(row.source)),
		}));
	} finally {
		db.close();
	}
}

const answer = (state: WallState): string =>
	state.on ? "yes" : `no: ${wallReason(state.why)}`;

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

export async function wallCheck(
	env: NodeJS.ProcessEnv,
	io: Io,
	deps: WallCheckCliDeps = {},
): Promise<number> {
	const say = (line: string) => io.out(escapeUnsafeNameChars(line));
	const database = env.NEO_DB ?? "/var/lib/neo/neo.db";
	const roots: StackRoots = {
		projects: env.NEO_STACKS_ROOT ?? "/srv/stacks",
		state: env.NEO_STACKS_STATE ?? "/var/lib/neo/stacks",
	};
	const docker = deps.docker ?? createRealDocker(wallOptions(env));
	say(
		"Can Compose be limited to a stack's own folder here, and would that stop a stack? This only reads: nothing is started, stopped or changed.",
	);
	say(
		"neod runs in a unit of its own, which can refuse what a shell is allowed. So it is asked too.",
	);

	let here: WallState;
	try {
		here = (await docker.wall?.()) ?? { on: false, why: "failed" };
	} catch (error) {
		io.err(escapeUnsafeNameChars(`It could not be tried: ${messageOf(error)}`));
		return EXIT.failed;
	}
	say(`from this shell: ${answer(here)}`);
	const report = readWallReport(env.NEO_WALL_REPORT ?? WALL_REPORT);
	const minutes = report
		? Math.max(0, Math.round(((deps.now ?? Date.now)() - report.at) / 60_000))
		: 0;
	say(
		report
			? `neod itself:     ${answer(report.state)} (found ${minutes} min ago)`
			: "neod itself:     it does not say (it is not running, or it is a release without this check)",
	);
	if (!here.on && here.why === "off") {
		say("It is switched off, so no stack is looked at.");
		return EXIT.done;
	}
	if (!here.on) return EXIT.failed;
	const serverCannot =
		report !== null && !report.state.on && report.state.why !== "off";

	let stacks: WallStack[];
	try {
		stacks = stacksOf(database);
	} catch (error) {
		io.err(
			escapeUnsafeNameChars(
				`The stacks could not be read from ${database}: ${messageOf(error)}`,
			),
		);
		return EXIT.failed;
	}
	const work = await mkdtemp(join(tmpdir(), "neo-wall-check-"));
	const from = process.cwd();
	try {
		// Compose is started from neod's own folder, as neod starts it (`neo` runs this from `/`)
		try {
			process.chdir(dirname(database));
		} catch {
			// not possible here: it runs from where it is
		}
		const found = await checkStacks(
			{ roots, compose: docker.compose, work },
			stacks,
		);
		const width = Math.max(0, ...found.map((s) => s.name.length));
		for (const stack of found)
			say(
				`${stack.name.padEnd(width)}  ${
					stack.problem !== null
						? `PROBLEM: ${stack.problem}`
						: stack.unchecked
							? `not checked: ${stack.unchecked.split("\n")[0]}`
							: "ok"
				}`,
			);
		if (found.length === 0) say("There is no stack on this server.");
		return found.some((s) => s.problem !== null) || serverCannot
			? EXIT.failed
			: EXIT.done;
	} finally {
		try {
			process.chdir(from);
		} catch {
			// it was never left
		}
		await rm(work, { recursive: true, force: true });
	}
}
