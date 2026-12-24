import { existsSync, readFileSync } from "node:fs";
import type { ComposeModel, VolumeRecord } from "@neo/host";
import { firstSilent } from "./answers.js";
import { type StackLayout, type StackRoots, stackLayout } from "./layout.js";
import {
	type Footprint,
	footprintOf,
	namedByModel,
	type PanelMount,
} from "./risk.js";
import type { StackRow, StackStore } from "./store.js";

export interface FootprintSources {
	/** The owner's panel mounts (bind and NAS folders) of a stack. */
	panelOf(stackId: string): PanelMount[];
	/** The volumes on the host, asked only when a frozen model names an external one. */
	volumes(): Promise<VolumeRecord[]>;
	/** Leave out this stack's `frozen.next.json` (the one the job has just written for itself). */
	skipOwnNext?: boolean;
	/** In the server: leave out a stack whose paths do not answer, instead of waiting on them. */
	skipSilent?: boolean;
}

/**
 * G1-3 I-9, G1-4 I-11/I-12: what the stacks on this host hold, from the frozen models neo made them run from (the files a
 * container can write are not read): `frozen.json` of the last good deploy and `frozen.next.json` of a deploy that is
 * running or failed (a failed `up` can leave its new containers running), whatever the stack's deployed revision, and
 * the owner's panel mounts. Compared with a new model both ways.
 */
export async function deployedFootprints(
	store: Pick<StackStore, "list">,
	roots: StackRoots,
	current: StackRow,
	sources: FootprintSources,
): Promise<Footprint[]> {
	const found: {
		name: string;
		model: ComposeModel;
		layout: StackLayout;
		own: boolean;
		panel: PanelMount[];
	}[] = [];
	for (const row of store.list()) {
		let layout: StackLayout;
		try {
			layout = stackLayout(roots, row);
		} catch {
			continue;
		}
		const own = row.id === current.id;
		const panel = sources.panelOf(row.id);
		// `frozen.next.json` first: a deploy that renames it over `frozen.json` between the two reads is seen either way
		for (const [file, next] of [
			[layout.frozenNext, true],
			[layout.frozen, false],
		] as const) {
			if (next && own && sources.skipOwnNext) continue;
			if (!existsSync(file)) continue;
			try {
				found.push({
					name: own
						? next
							? "the last attempt of this stack"
							: "the deployed revision of this stack"
						: `the stack ${row.name}`,
					model: JSON.parse(readFileSync(file, "utf8")) as ComposeModel,
					layout,
					own,
					panel,
				});
			} catch {
				// an unreadable frozen model is the next deploy's to replace
			}
		}
	}
	const external = found.some(
		(f) =>
			f.model.volumes !== undefined &&
			Object.values(f.model.volumes).some(
				(v) => typeof v === "object" && v !== null && "external" in v,
			),
	);
	const inventory = external
		? { networks: [], volumes: await sources.volumes() }
		: undefined;
	const silent = new Set<string>();
	const kept: typeof found = [];
	for (const f of found) {
		const dirs = { root: f.layout.projectDir, base: f.layout.composeDir };
		if (
			!sources.skipSilent ||
			(await firstSilent(
				[...namedByModel(f.model, dirs), ...f.panel.map((m) => m.source)],
				{ silent },
			)) === null
		)
			kept.push(f);
	}
	return kept.map((f) =>
		footprintOf(
			f.name,
			f.model,
			{ root: f.layout.projectDir, base: f.layout.composeDir },
			f.own,
			f.panel,
			inventory,
		),
	);
}
