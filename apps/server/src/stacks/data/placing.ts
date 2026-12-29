import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { ComposeModel, DockerDriver, HelperClient } from "@neo/host";
import {
	DATA_FOLDER_THERE,
	type DataSlot,
	NeoError,
	STACK_DATA_COPIES,
	type StackDataFolder,
	type StackDataId,
	type StackDataPlace,
	stackDataId,
	stackDataPath,
	stackDataRoot,
	stackDataVolume,
} from "@neo/shared";
import { isInside } from "../layout.js";
import {
	type DataOf,
	type DataPiece,
	type DataSource,
	dataOf,
	folderIsEmpty,
	pieceName,
} from "./items.js";
import type { PlacedData } from "./override.js";
import type { OldRow, PlacedRow, StackDataStore } from "./store.js";
import { usedVolumes } from "./volumes.js";

// What a deploy does about the places of an app's data: what neod has placed stays there, whatever the compose file of the revision says,
// and data that is new goes where the app's data goes. Data that is there already is never replaced by an empty place.

/** A place for one copy that nothing else has: the volume's name, and on a data disk its folder, which is new and empty. */
export interface NewPlace {
	place: StackDataPlace;
	disk: string | null;
	volume: string;
	path: string | null;
}

export interface PlacingDeps {
	store: StackDataStore;
	docker: Pick<DockerDriver, "volumes">;
	helper: Pick<HelperClient, "call">;
}

/** `Disk 1` for a place, where the name the owner gave the disk is not at hand. */
export const placeWord = (place: StackDataPlace): string =>
	place === "system" ? "the system disk" : `Disk ${place.slice(4)}`;

/**
 * Finds a name no volume and no older copy has. On a data disk the helper makes the folder there, and refuses one that exists (a copy
 * an earlier neod left, say): then the next number is taken. `volumes`: the names Docker has now.
 */
export async function newPlace(
	d: Pick<PlacingDeps, "store" | "helper">,
	stack: string,
	id: StackDataId,
	place: StackDataPlace,
	volumes: ReadonlySet<string>,
	/** Told each name before anything of it is made. */
	before: (at: NewPlace) => void = () => {},
): Promise<NewPlace> {
	const known = d.store.knownVolumes();
	const disk = d.store.diskAt(place);
	for (let n = 1; n <= STACK_DATA_COPIES; n += 1) {
		const volume = stackDataVolume(stack, id, place, n);
		if (known.has(volume) || volumes.has(volume)) continue;
		if (place === "system") {
			const at = { place, disk, volume, path: null };
			before(at);
			return at;
		}
		const folder: StackDataFolder = `${id}.${n}`;
		const at = {
			place,
			disk,
			volume,
			path: stackDataPath(place, stack, folder),
		};
		before(at);
		try {
			await makeFolder(d.helper, place, stack, folder);
			return at;
		} catch (error) {
			if (error instanceof NeoError && error.message === DATA_FOLDER_THERE)
				continue;
			throw error;
		}
	}
	throw new NeoError("CONFLICT", "There is no free name for the app's data");
}

async function makeFolder(
	helper: Pick<HelperClient, "call">,
	slot: DataSlot,
	stack: string,
	data: StackDataFolder,
): Promise<void> {
	await helper.call("datadisk.folder", {
		slot,
		folder: "apps",
		app: { stack, data },
	});
}

const asPlaced = (piece: DataPiece, row: PlacedRow): PlacedData | null =>
	row.volume === null
		? null
		: {
				id: piece.id,
				kind: piece.kind,
				key: piece.key,
				uses: piece.uses,
				volume: row.volume,
				path: row.path,
			};

/** What of the compose file reaches a place besides the piece neod itself puts elsewhere: a folder in it, around it, or a file read from it. */
export const reaches = (
	found: Pick<DataOf, "binds" | "reads">,
	path: string,
	skip: string | null = null,
): string | null =>
	found.binds.find(
		(b) => b !== skip && (b === path || isInside(path, b) || isInside(b, path)),
	) ??
	found.reads.find((r) => r === path || isInside(path, r)) ??
	null;

/**
 * Why this model must not run while the app's data lies where the rows say, or null. Also when it would lead back into an old copy: the app
 * would go on from a state it has left behind, and the old copy would not be one any more.
 */
export function placeProblem(
	found: DataOf,
	rows: readonly PlacedRow[],
	olds: readonly OldRow[] = [],
	/** The folder the names of the app's own folders start from. */
	dir = "",
): string | null {
	for (const row of rows) {
		if (row.volume === null || found.pieces.some((p) => p.id === row.item))
			continue;
		const name = pieceName(row);
		const now = found.fixed.find((f) => f.kind === row.kind && f.name === name);
		// a piece the file does not name any more is not mounted by anything: its data waits
		if (now)
			return `The data of ${name} lies on ${placeWord(row.place)}, where neod put it, and the compose file now gives it another place. (${now.reason}) Undo that in the file, or move the data back first and then change it`;
	}
	const isPlaced = (id: string) =>
		rows.some((r) => r.item === id && r.volume !== null);
	const left = [
		...rows.filter((r) => r.kind === "folder" && r.volume !== null),
		...olds.filter((o) => o.kind === "folder" && o.volume === null),
	];
	for (const { key } of left) {
		const path = join(dir, key);
		const own = found.pieces.find((p) => p.source === path);
		const by = reaches(found, path, own && isPlaced(own.id) ? path : null);
		if (by)
			return `The compose file uses ${by === dir ? "the app's whole folder" : by.startsWith(`${dir}/`) ? `./${by.slice(dir.length + 1)}` : by}, and the data of ./${key} was moved away from there: what is there now is the old copy. Name ./${key} itself in the file, as before, or use a folder of another name`;
	}
	for (const { key, volume } of found.volumes) {
		if (isPlaced(stackDataId("volume", key))) continue;
		const old = olds.find((o) => o.volume === volume && o.why !== "kept");
		if (old)
			return `The compose file calls the volume ${volume} "${key}", and that is an old copy of ${pieceName(old)}. Use the name ${pieceName(old)} in the file, as before`;
	}
	return null;
}

export async function placeForDeploy(
	d: PlacingDeps,
	o: {
		stack: { id: string; name: string };
		model: ComposeModel;
		source: DataSource;
		now: number;
		log(line: string): void;
	},
): Promise<PlacedData[]> {
	const { stack, log } = o;
	const found = dataOf({ ...o.model, name: stack.name }, o.source);
	const rows = d.store.rows(stack.id);
	const problem = placeProblem(
		found,
		rows,
		d.store.olds().filter((old) => old.stackId === stack.id),
		o.source.projectDir ?? o.source.baseDir,
	);
	if (problem) throw new NeoError("INVALID", problem);
	const { place, disk } = d.store.newData(stack.id);
	const out: PlacedData[] = [];
	let volumes: Set<string> | null = null;
	for (const piece of found.pieces) {
		const row = rows.find((r) => r.item === piece.id);
		if (row) {
			const placed = asPlaced(piece, row);
			if (placed) out.push(placed);
			continue;
		}
		if (place === "system") continue;
		volumes ??= new Set((await d.docker.volumes()).map((v) => v.name));
		const has =
			piece.kind === "volume"
				? volumes.has(piece.volume ?? "")
				: piece.source !== null && !folderIsEmpty(piece.source, readdirSync);
		const base = {
			stackId: stack.id,
			item: piece.id,
			kind: piece.kind,
			key: piece.key,
			at: o.now,
		};
		if (has) {
			d.store.put({
				...base,
				place: "system",
				disk: null,
				volume: null,
				path: null,
			});
			log(
				`${pieceName(piece)} has data on the system disk already and stays there. Move it on the app's Storage tab`,
			);
			continue;
		}
		const other = d.store.notHere({ place, disk });
		if (other)
			throw new NeoError(
				"UNAVAILABLE",
				`New data of ${stack.name} (${pieceName(piece)}) was to go to a disk that is not there: ${other}. Choose the place of its data on the app's Storage tab`,
			);
		const made = await newPlace(d, stack.name, piece.id, place, volumes);
		const placed: PlacedRow = { ...base, ...made };
		d.store.put(placed);
		log(`${pieceName(piece)} goes on ${placeWord(place)}`);
		out.push(asPlaced(piece, placed) as PlacedData);
	}
	return out;
}

/**
 * The folders on data disks a deploy of this compose file needs: those of all the app's data, and the disk new data goes on. What the text
 * names only Compose knows (a variable, another file), so rather one too many: the app then waits for a disk it does not need.
 */
export function dataPathsFor(
	store: StackDataStore,
	stackId: string,
	composeText: string,
): string[] {
	const paths = store
		.rows(stackId)
		.flatMap((r) => (r.path !== null ? [r.path] : []));
	const place = store.place(stackId);
	if (place !== "system" && /\bvolumes\b/.test(composeText))
		paths.push(stackDataRoot(place));
	return paths;
}

/**
 * After `up`: an app that was made again runs on the volumes the one before it left. Those are its data now, in its backups, and no old
 * copies. One of an app that is still there stays on the list, whoever else names it.
 */
export function takeOver(
	store: StackDataStore,
	stack: { id: string; name: string },
	model: {
		services: Record<string, unknown>;
		volumes?: Record<string, unknown> | undefined;
	},
	/** Whether neod still has the app of this id. */
	there: (stackId: string) => boolean,
	log: (line: string) => void,
): void {
	const placed = new Set(
		store.rows(stack.id).flatMap((r) => (r.volume === null ? [] : [r.item])),
	);
	const used = usedVolumes(model);
	for (const [key, value] of Object.entries(model.volumes ?? {})) {
		const def = (value ?? {}) as { name?: string; external?: unknown };
		if (
			def.external ||
			!used.has(key) ||
			placed.has(stackDataId("volume", key))
		)
			continue;
		const name = def.name || `${stack.name}_${key}`;
		for (const old of store.olds())
			if (old.volume === name && !there(old.stackId)) {
				store.dropOld(old.id);
				log(
					`${pieceName(old)} is in the volume ${name}, which was on the list of old copies`,
				);
			}
	}
}
