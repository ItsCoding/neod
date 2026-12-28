import { dirname, isAbsolute, join } from "node:path";
import {
	type DataSlot,
	type DockerVolume,
	type MoveStackDataInput,
	NeoError,
	type StackDataOld,
	type StackDataPlace,
	type StackDataView,
	type StackOldData,
	stackDataAt,
	stackDataVolumeHash,
} from "@neo/shared";
import type { DataDisks } from "../../disk/data-disks/service.js";
import { diskPlaces, SYSTEM_PLACE } from "../../machines/places.js";
import { isElsewhere } from "../boxes.js";
import type { StackRow } from "../store.js";
import { pieceName } from "./items.js";
import { type DataMoves, SETTLING } from "./move.js";
import { newOldId, type OldRow, type StackDataStore } from "./store.js";

// Where the data of each app lies, for the pages, the tools and the other parts of the server. Moving it is in `move.ts`.

export interface StackDataDeps {
	moves: DataMoves;
	/** What Docker's own volumes take; asked for rarely, it is slow. */
	sizes: () => Promise<Record<string, number>>;
	/** How full the system disk is. */
	system: () => Promise<{ totalBytes: number; freeBytes: number } | null>;
}

export class StackData {
	readonly moves: DataMoves;
	readonly store: StackDataStore;

	constructor(private readonly deps: StackDataDeps) {
		this.moves = deps.moves;
		this.store = deps.moves.store;
	}

	private get stacks() {
		return this.moves.deps.stacks;
	}
	private disks(): DataDisks | undefined {
		return this.moves.deps.disks();
	}

	private row(name: string): StackRow {
		const row = this.stacks.store.byName(name);
		if (!row)
			throw new NeoError("NOT_FOUND", `The stack ${name} does not exist`);
		return row;
	}

	/** The places to choose from. One alone means that there is no data disk. */
	async places(): Promise<StackDataView["places"]> {
		const [system, disks] = await Promise.all([
			this.deps.system().catch(() => null),
			Promise.resolve(this.disks()?.list()).catch(() => undefined),
		]);
		return [
			{
				place: "system",
				name: SYSTEM_PLACE,
				ready: true,
				totalBytes: system?.totalBytes ?? null,
				freeBytes: system?.freeBytes ?? null,
			},
			...diskPlaces(disks),
		];
	}

	private shown(old: OldRow): StackDataOld {
		return {
			id: old.id,
			name: pieceName(old),
			place: old.place,
			placeName: this.moves.nameOf(old.place),
			bytes: old.bytes,
			at: old.at,
			why: old.why,
		};
	}

	async view(name: string): Promise<StackDataView> {
		const row = this.row(name);
		const [places, sizes, containers] = await Promise.all([
			this.places(),
			this.deps.sizes().catch((): Record<string, number> => ({})),
			this.moves.containers(row.name).catch(() => []),
		]);
		const at = isElsewhere(row) ? null : this.moves.situation(row);
		const busy = this.stacks.busyByName().get(row.name);
		return {
			place: this.store.place(row.id),
			places: isElsewhere(row) ? [] : places,
			items: (at?.pieces ?? []).map(({ piece, at: end, row: placed }) => ({
				id: piece.id,
				kind: piece.kind,
				name: pieceName(piece),
				place: end.place,
				uses: piece.uses.map(({ service, target }) => ({ service, target })),
				home: placed === null || placed.volume === null,
				bytes:
					end.path === null && end.volume ? (sizes[end.volume] ?? null) : null,
			})),
			fixed: at?.found.fixed ?? [],
			old: this.store
				.olds()
				.filter((o) => o.stackId === row.id)
				.map((o) => this.shown(o)),
			running: containers.some(
				(c) => c.state === "running" || c.state === "restarting",
			),
			jobId:
				this.moves.deps.jobs
					.activeParams("stack.data-move")
					.find((j) => (j.params as { stackId?: string }).stackId === row.id)
					?.id ?? null,
			blocked: isElsewhere(row)
				? "This app is on another computer. neod moves the data of apps on this server only."
				: this.moves.openFor(row.id) && !busy?.jobId
					? `${SETTLING}.`
					: null,
		};
	}

	/** The place of the data of a new app. A disk that is not connected is refused, so that the app does not start out waiting. */
	async check(place: StackDataPlace): Promise<void> {
		await this.moves.ready([place]);
	}

	move(input: MoveStackDataInput) {
		return this.moves.move(input);
	}

	// ---- old copies ----

	/** Every copy no app uses, those of deleted apps too. */
	copies(): StackOldData[] {
		return this.store.olds().map((old) => ({
			...this.shown(old),
			stack: old.stackName,
			stackThere: this.stacks.store.byId(old.stackId) !== null,
		}));
	}

	/** Deletes one old copy, for the owner alone: no tool gets here. */
	async deleteCopy(id: string): Promise<{ jobId: string; old: OldRow }> {
		const old = this.store.old(id);
		if (!old)
			throw new NeoError("NOT_FOUND", "This old copy is not there any more");
		return { jobId: await this.startDelete([old]), old };
	}

	private async startDelete(olds: OldRow[]): Promise<string> {
		const [first] = olds;
		if (!first) throw new NeoError("INTERNAL", "nothing to delete");
		const { jobs } = this.moves.deps;
		const ids = olds.map((o) => o.id);
		const running = jobs
			.activeParams("stack.data-delete")
			.find(({ params }) =>
				(params as { ids: string[] }).ids.some((id) => ids.includes(id)),
			);
		if (running) return running.id;
		await this.moves.ready(olds.map((o) => o.place));
		const job = await jobs.start("stack.data-delete", {
			stack: first.stackName,
			ids,
		});
		return job.id;
	}

	/**
	 * Removes one old copy, by the job. Whatever the row says, it is asked again whether anything uses it: a copy an app of today has, or
	 * any container, stays.
	 */
	async removeCopy(
		id: string,
		run: { jobId: string; signal: AbortSignal },
	): Promise<OldRow | null> {
		const old = this.store.old(id);
		if (!old) return null;
		const { docker } = this.moves.deps;
		const used = this.store
			.allRows()
			.some(
				(r) =>
					(old.volume !== null && r.volume === old.volume) ||
					(old.path !== null && r.path === old.path),
			);
		const row = this.stacks.store.byId(old.stackId);
		const at = row ? this.moves.situation(row) : null;
		const current = at?.pieces.some(
			(p) =>
				p.at.volume === old.volume &&
				p.at.path === old.path &&
				p.at.place === old.place,
		);
		const holder = (await docker.containers({ all: true })).find((c) =>
			(c.mounts ?? []).some(
				(m) =>
					(old.volume !== null && m.volume === old.volume) ||
					(old.path !== null && m.source === old.path),
			),
		);
		if (used || current || holder)
			throw new NeoError(
				"CONFLICT",
				`${pieceName(old)} is in use${holder ? ` by the container ${holder.name}` : ""}, so it was not deleted`,
			);
		if (old.volume === null) this.requireOwnFolder(old, row);
		else if (old.path !== null && stackDataAt(old.path) === null)
			throw new NeoError("INTERNAL", "The place of the old copy is not valid");
		await this.moves.removeEnd(
			{ place: old.place, volume: old.volume, path: old.path },
			run.jobId,
			run.signal,
		);
		this.store.dropOld(id);
		return old;
	}

	/** An old folder of the stack's own is deleted only where it was: inside the folder of that very stack. */
	private requireOwnFolder(old: OldRow, row: StackRow | null): void {
		const own =
			row && this.stacks.ownsProjectDir(row)
				? join(this.stacks.layoutOf(row).projectDir, old.key)
				: null;
		if (
			old.path === null ||
			own !== old.path ||
			!isAbsolute(own) ||
			old.key === "" ||
			old.key.split("/").includes("..") ||
			!this.moves.folderThere(dirname(own))
		)
			throw new NeoError(
				"CONFLICT",
				`The folder ${pieceName(old)} is not where it was, so neod does not delete it`,
			);
	}

	// ---- the app is deleted ----

	/**
	 * Before the rows of a deleted app go: what neod had placed for it is on the list of kept data. With `removeData` it is deleted at
	 * once; when that cannot be done (the disk is away, say) it stays on the list.
	 */
	async appDeleted(
		row: StackRow,
		o: { removeData: boolean; removeFolder: boolean },
	): Promise<void> {
		const at = this.moves.deps.clock();
		const kept: OldRow[] = [];
		this.store.together(() => {
			for (const r of this.store.rows(row.id)) {
				if (r.volume === null) continue;
				const known = this.store
					.olds()
					.find((x) => x.why === "kept" && x.volume === r.volume);
				const old = known ?? {
					id: newOldId(),
					stackId: row.id,
					stackName: row.name,
					item: r.item,
					kind: r.kind,
					key: r.key,
					place: r.place,
					volume: r.volume,
					path: r.path,
					bytes: null,
					at,
					why: "kept" as const,
				};
				if (!known) this.store.putOld(old);
				kept.push(old);
			}
			// the old folders inside the stack's folder went with it
			if (o.removeFolder)
				for (const old of this.store.olds())
					if (old.stackId === row.id && old.volume === null)
						this.store.dropOld(old.id);
			this.store.forget(row.id);
		});
		if (!o.removeData || kept.length === 0) return;
		try {
			await this.startDelete(kept);
		} catch (error) {
			this.moves.deps.onError(
				`the data of the deleted app ${row.name} is still there`,
				error,
			);
		}
	}

	// ---- for the disks and the volumes ----

	/** The apps whose data is on its way to or from this disk. */
	usedBy(slot: DataSlot): string[] {
		return this.moves.usersOf(slot);
	}

	/** The apps with data on this disk, also those that are off. */
	keptOn(slot: DataSlot): string[] {
		const ids = new Set(
			this.store
				.allRows()
				.filter((r) => r.place === slot)
				.map((r) => r.stackId),
		);
		return this.stacks.store
			.list()
			.filter((s) => ids.has(s.id))
			.map((s) => s.name);
	}

	/**
	 * Where the volume a backup calls `name` lies today: neod gives a volume another name with each place, and the hash in it stays. Null
	 * for one neod has nothing to do with: it goes by its name. `into` is null when the app has no volume for it any more.
	 */
	targetOf(
		row: StackRow,
		name: string,
	): { into: string | null; name: string } | null {
		const hash = stackDataVolumeHash(name);
		const piece = this.moves
			.situation(row)
			?.pieces.find((p) =>
				hash
					? p.piece.id.endsWith(`-${hash}`)
					: p.piece.volume === name || p.at.volume === name,
			);
		if (piece)
			return piece.at.volume === name
				? null
				: { into: piece.at.volume, name: pieceName(piece.piece) };
		const old = this.volumeOf(name);
		return old && old.state !== "used" ? { into: null, name: old.name } : null;
	}

	/** The folders of the stack's own that lie elsewhere now: their volume, and what the folder is called. */
	movedFolders(row: StackRow): { key: string; hash: string }[] {
		return this.store
			.rows(row.id)
			.filter((r) => r.kind === "folder" && r.volume !== null)
			.map((r) => ({ key: r.key, hash: r.item.slice(-8) }));
	}

	/** What a volume of Docker's list is to neod; null for one neod has not placed. */
	volumeOf(name: string): NonNullable<DockerVolume["data"]> | null {
		const used = this.store.allRows().find((r) => r.volume === name);
		const old = used ? null : this.store.olds().find((o) => o.volume === name);
		const r = used ?? old;
		if (!r) return null;
		const stack = used
			? (this.stacks.store.byId(used.stackId)?.name ?? "")
			: (old?.stackName ?? "");
		return {
			state: used ? "used" : (old?.why ?? "kept"),
			stack,
			name: pieceName({ kind: r.kind, key: r.key }),
			placeName: this.moves.nameOf(r.place),
			...(old ? { copy: old.id } : {}),
		};
	}
}
