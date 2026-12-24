// What a stack was allowed stays allowed: what the owner ticks, or is asked for, is what a new file adds to it.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ComposeModel, DockerDriver } from "@neo/host";
import { splitRiskKey } from "@neo/shared";
import { externalInventory } from "./analyze.js";
import { rebasePaths } from "./boxes.js";
import { readTextOrNull, writeFileAtomic } from "./compose-file.js";
import type { StackEnv } from "./env.js";
import type { StackLayout } from "./layout.js";
import {
	type Footprint,
	newRisks,
	type PanelMount,
	type Policy,
	type ProjectDirs,
	type RiskFlag,
	riskFlags,
	riskKey,
} from "./risk.js";
import type { Seal } from "./seal.js";
import { readsProblem } from "./stack-file.js";
import type { RevisionRow, StackRow } from "./store.js";

/**
 * The keys of `flags` that `allowed` (the keys of a revision of this stack that was deployed) does not include.
 *
 * A key an older neod wrote does not say how a setting was used. It counts for what the revision's own model asks for
 * (`runs`, read only when such a key is there), and for nothing more.
 */
export async function notAllowed(
	flags: RiskFlag[],
	allowed: string[],
	runs: () => Promise<string[]>,
): Promise<string[]> {
	const fresh = newRisks(flags.map(riskKey), allowed);
	const older = fresh.filter((key) => {
		const flag = flags.find((f) => riskKey(f) === key);
		if (!flag || flag.unrecorded) return false;
		return [splitRiskKey(key).base, ...(flag.was ?? [])].some(
			(old) => old !== key && allowed.includes(old),
		);
	});
	if (older.length === 0) return fresh;
	const running = await runs();
	const kept = new Set(
		older.filter((key) => newRisks([key], running).length === 0),
	);
	return fresh.filter((key) => !kept.has(key));
}

/** The keys of what a deployed model asks for, judged as the new file is. */
export async function modelKeys(
	model: ComposeModel | null,
	o: {
		docker: Pick<DockerDriver, "networks" | "volumes">;
		dirs: ProjectDirs;
		policy: Policy;
		others: Footprint[];
		panel: PanelMount[];
		seal: Seal;
	},
): Promise<string[]> {
	if (!model) return [];
	const existing = await externalInventory(model, o.docker);
	return riskFlags(
		model,
		o.dirs,
		o.policy,
		existing,
		o.others,
		o.panel,
		o.seal,
	).map(riskKey);
}

/** The model the containers of a stack of this server were made from; null when there is none to read. */
export function frozenModel(layout: StackLayout): ComposeModel | null {
	const text = readTextOrNull(layout.frozen);
	if (text === null) return null;
	try {
		return JSON.parse(text) as ComposeModel;
	} catch {
		return null;
	}
}

/**
 * The model of a deployed revision whose own is not here (a stack on another box, the target of a rollback): made again
 * from the revision's compose text and variables, in the private folder `work`. Secrets are not kept per revision, so
 * a stand-in takes their place: a setting that one of them decides is not covered. Null when that makes no model.
 */
export async function revisionModel(o: {
	row: StackRow;
	revision: RevisionRow;
	compose: DockerDriver["compose"];
	env: StackEnv;
	work: string;
	/** The folder of the stack on its box. */
	folder: string;
}): Promise<ComposeModel | null> {
	mkdirSync(o.work, { recursive: true, mode: 0o700 });
	const file = join(o.work, "running.yaml");
	writeFileAtomic(file, o.revision.composeText, { mode: 0o600 });
	const env = o.env.materialise(o.row, {
		dir: o.work,
		plain: o.revision.envPlain,
		secrets: "unknown",
	});
	const project = {
		name: o.row.name,
		directory: o.work,
		// an old revision may name a file of the stack's own folder in full (`also` below)
		reads: [o.work],
		also: [o.folder],
		files: [file],
		envFiles: [env.stackEnv, env.secretsEnv],
	};
	try {
		// (an old revision may name a file Compose would read from somewhere else; one of the stack's own folder, written
		// in full, is not somewhere else)
		const unsafe = await readsProblem(
			{
				composeFile: file,
				composeDir: o.work,
				projectDir: o.work,
				also: o.folder,
				own: true,
			},
			o.compose,
			project,
			o.work,
		);
		if (unsafe !== null) return null;
		const { model } = await o.compose.config(project, { interpolate: true });
		return rebasePaths(model, o.work, o.folder);
	} catch {
		// the text alone makes no model (another file of the repository, a secret where Compose checks the value)
		return null;
	}
}
