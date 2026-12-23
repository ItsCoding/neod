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
	},
): Promise<string[]> {
	if (!model) return [];
	const existing = await externalInventory(model, o.docker);
	return riskFlags(model, o.dirs, o.policy, existing, o.others, o.panel).map(
		riskKey,
	);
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
 * The model of a deployed revision of a stack on another box, which keeps its own there: made again from the revision's
 * compose text and variables, in the private folder `work`.
 */
export async function revisionModel(o: {
	row: StackRow;
	revision: RevisionRow;
	compose: DockerDriver["compose"];
	env: StackEnv;
	work: string;
	/** The folder of the stack on its box. */
	folder: string;
}): Promise<ComposeModel> {
	mkdirSync(o.work, { recursive: true, mode: 0o700 });
	const file = join(o.work, "running.yaml");
	writeFileAtomic(file, o.revision.composeText, { mode: 0o600 });
	const env = o.env.materialise(o.row, {
		dir: o.work,
		plain: o.revision.envPlain,
	});
	const { model } = await o.compose.config(
		{
			name: o.row.name,
			directory: o.work,
			files: [file],
			envFiles: [env.stackEnv, env.secretsEnv],
		},
		{ interpolate: true },
	);
	return rebasePaths(model, o.work, o.folder);
}
