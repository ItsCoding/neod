import { dirname, isAbsolute, join } from "node:path";
import type { ContainerRecord, VolumeRecord } from "@neo/host";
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
import { lookAtFolder, pieceName } from "./items.js";
import { type DataMoves, hasMounted, type Situation } from "./move.js";
import { reaches } from "./placing.js";
import { newOldId, type OldRow, type StackDataStore } from "./store.js";
import { isRight, readyVolumes, volumeKey } from "./volumes.js";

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

	/**
	 * The pieces of an app whose data in use is not at hand, and why: its disk is away, another disk has its place, or the folder is not on
	 * it. An old copy may be all that can be reached. Docker does not tell: its volume and its containers still name the same folder.
	 */
	private async awayItems(stackId: string): Promise<Map<string, string>> {
		const away = new Map<string, string>();
		for (const r of this.store.rows(stackId)) {
			if (r.volume === null || r.path === null) continue;
			// not known counts as away: then more is kept
			const why = this.moves.knows(r)
				? await this.moves.awayText([r]).catch(() => "not looked at yet")
				: "forgotten";
			if (why !== null)
				away.set(
					r.item,
					this.store.diskAt(r.place) !== null && !this.moves.knows(r)
						? "another disk is at the place of its disk"
						: "its disk is away",
				);
			else if ((await this.moves.onDisk(r.path)) === false)
				away.set(r.item, `its folder ${r.path} is not on the disk`);
		}
		return away;
	}

	/** Why neod does not start this app: its data is on another disk than the one at its place now. Null when it is not. */
	otherDisk(row: StackRow): string | null {
		const lost = this.store
			.rows(row.id)
			.find((r) => r.volume !== null && !this.moves.knows(r));
		return lost
			? `The data of ${row.name} (${pieceName(lost)}) is not at hand: ${this.store.notHere(lost)}`
			: null;
	}

	/** Why the project folder of this app must not go with it, or null: it holds the last copy of a folder neod can reach. */
	async folderHolds(row: StackRow): Promise<string | null> {
		const away = await this.awayItems(row.id);
		const held = this.store
			.olds()
			.find(
				(o) => o.stackId === row.id && o.volume === null && away.has(o.item),
			);
		return held
			? `The project folder holds the old copy of ${pieceName(held)}, and the disk with the data ${row.name} uses now is away. Delete ${row.name} without its project folder`
			: null;
	}

	/** The owner ends a move that is not over. Nothing is deleted. */
	async endMove(
		name: string,
	): Promise<{ uses: StackDataPlace[]; listed: StackDataPlace[] }> {
		return this.moves.endOpen(this.row(name));
	}

	/**
	 * What the app waits for, and the copies it can go on with instead: one that can be reached for each piece that is away, the newest, and
	 * all at one place. Not a folder in the project folder: the compose file names that one itself. And of a move that was ended in the middle
	 * only one neod knows to be whole. `skipped`: a copy that may be newer than one of these, and why it is not taken.
	 */
	private async otherOf(
		row: StackRow,
		at: Situation | null,
	): Promise<{
		away: string | null;
		copies: OldRow[];
		skipped: string | null;
	}> {
		let away: string | null = null;
		let skipped: string | null = null;
		const copies: OldRow[] = [];
		const volumes = at ? await this.moves.deps.docker.volumes() : [];
		const cannot = async (o: OldRow): Promise<string | null> => {
			if (o.volume === null) return "it lies in the project folder";
			if (o.why === "tried" && o.whole !== true)
				return "neod does not know whether it is complete";
			if (!this.moves.knows(o)) return "neod does not know its disk any more";
			if ((await this.moves.awayText([o])) !== null)
				return "its disk cannot be reached";
			if (o.path !== null)
				return (await this.moves.onDisk(o.path)) === false
					? "its folder is not on the disk"
					: (await this.usedStill(o))
						? "it is in use"
						: null;
			const there = volumes.find((v) => v.name === o.volume);
			if (!there || !isRight(there, { path: null, project: row.name }))
				return "its volume is not there any more";
			return (await this.usedStill(o)) ? "it is in use" : null;
		};
		let all = true;
		for (const { piece, at: end } of at?.pieces ?? []) {
			const why = await this.moves.awayText([end]);
			if (why === null) continue;
			away ??= why;
			const olds = this.store
				.olds()
				.filter(
					(o) =>
						o.stackId === row.id &&
						o.item === piece.id &&
						// a part at most, and the app never ran on it
						o.why !== "unfinished" &&
						o.why !== "kept",
				)
				.sort((a, b) => b.at - a.at);
			let found = false;
			for (const o of olds) {
				const no = await cannot(o);
				if (no === null) {
					copies.push(o);
					found = true;
					break;
				}
				skipped ??= `The copy of ${pieceName(o)} on ${this.moves.nameOf(o.place, o.disk)} may be newer, but neod cannot use it: ${no}`;
			}
			if (!found) all = false;
		}
		const one = copies.every(
			(o) => o.place === copies[0]?.place && o.disk === copies[0]?.disk,
		);
		return { away, copies: all && one ? copies : [], skipped };
	}

	/** The owner lets the app go on with the other copy while the disk with its data is away. Nothing is deleted, and nothing is started. */
	async useOther(name: string): Promise<{ place: StackDataPlace }> {
		const row = this.row(name);
		const at = isElsewhere(row) ? null : this.moves.situation(row);
		const { away, copies } = await this.otherOf(row, at);
		const [first] = copies;
		if (!at || away === null)
			throw new NeoError(
				"CONFLICT",
				`The data ${row.name} uses now can be reached, so it stays on it`,
			);
		if (!first)
			throw new NeoError(
				"CONFLICT",
				`There is no other copy of all data of ${row.name} that neod can reach`,
			);
		await this.moves.useOther(row, at, copies);
		return { place: first.place };
	}

	/** For each old copy of an app: whether it may be the last one that can be reached, and why neod does not delete it now. */
	private async standing(
		row: StackRow,
	): Promise<(old: OldRow) => Pick<StackDataOld, "last" | "held">> {
		const at = isElsewhere(row) ? null : this.moves.situation(row);
		const away = await this.awayItems(row.id);
		const [containers, volumes] = await Promise.all([
			this.moves.containers(row.name).catch(() => null),
			this.moves.deps.docker.volumes().catch(() => null),
		]);
		return (old) => {
			const last = away.has(old.item);
			if (old.why === "unfinished" || !this.moves.knows(old))
				return { last, held: null };
			const piece = at?.pieces.find((p) => p.piece.id === old.item);
			const why = last
				? (away.get(old.item) ?? null)
				: !piece
					? null
					: !containers || !volumes
						? "Docker does not answer"
						: notShown(piece, row.name, containers, volumes);
			return {
				last,
				held:
					why === null
						? null
						: `neod cannot show that ${row.name} has its data in the place it uses now: ${why}. So this copy stays`,
			};
		};
	}

	private shown(
		old: OldRow,
		now: Pick<StackDataOld, "last" | "held"> = { last: false, held: null },
	): StackDataOld {
		return {
			id: old.id,
			name: pieceName(old),
			place: old.place,
			placeName: this.moves.nameOf(old.place, old.disk),
			bytes: old.bytes,
			at: old.at,
			why: old.why,
			ran: old.ran,
			gone: !this.moves.knows(old),
			...now,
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
		const open = this.moves.unsettled(row.id);
		const standing = await this.standing(row);
		const lost = this.otherDisk(row);
		const { away, copies, skipped } = await this.otherOf(
			row,
			open ? null : at,
		).catch(() => ({ away: null, copies: [] as OldRow[], skipped: null }));
		const [first] = copies;
		return {
			place: this.store.place(row.id),
			places: isElsewhere(row) ? [] : places,
			items: (at?.pieces ?? []).map(({ piece, at: end, row: placed }) => ({
				id: piece.id,
				kind: piece.kind,
				name: pieceName(piece),
				place: end.place,
				placeName: this.moves.nameOf(end.place, end.disk),
				gone: !this.moves.knows(end),
				uses: piece.uses.map(({ service, target }) => ({ service, target })),
				home: placed === null || placed.volume === null,
				bytes:
					end.path === null && end.volume ? (sizes[end.volume] ?? null) : null,
			})),
			fixed: at?.found.fixed ?? [],
			old: this.store
				.olds()
				.filter((o) => o.stackId === row.id)
				.map((o) => this.shown(o, standing(o))),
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
				: open && !busy?.jobId
					? `${open}.`
					: lost
						? `${lost}. neod does not start the app without it, and cannot move it.`
						: null,
			openMove: open !== null && !busy?.jobId,
			comparing: busy?.jobId ? null : this.moves.comparisonOf(row.id),
			placeGone: !this.moves.knows(this.store.newData(row.id)),
			away,
			other: first
				? {
						placeName: this.moves.nameOf(first.place, first.disk),
						at: Math.min(...copies.map((o) => o.at)),
						older: copies.every((o) => o.why !== "tried" || o.ran === "inUse"),
						skipped,
					}
				: null,
		};
	}

	/** The place of the data of a new app. A disk that is not connected is refused, so that the app does not start out waiting. */
	async check(place: StackDataPlace): Promise<void> {
		await this.moves.ready([this.moves.here(place)]);
	}

	move(input: MoveStackDataInput) {
		return this.moves.move(input);
	}

	// ---- old copies ----

	/** Every copy no app uses, those of deleted apps too. */
	async copies(): Promise<StackOldData[]> {
		const olds = this.store.olds();
		const standing = new Map<
			string,
			Awaited<ReturnType<StackData["standing"]>>
		>();
		for (const id of new Set(olds.map((o) => o.stackId))) {
			const row = this.stacks.store.byId(id);
			if (row) standing.set(id, await this.standing(row));
		}
		return olds.map((old) => ({
			...this.shown(old, standing.get(old.stackId)?.(old)),
			stack: old.stackName,
			stackThere: standing.has(old.stackId),
		}));
	}

	/**
	 * Deletes one old copy, for the owner alone: no tool gets here. One on a disk neod does not know any more is only taken off the list, and
	 * then there is no job: what is on that disk stays on it.
	 */
	async deleteCopy(id: string): Promise<{ jobId: string | null; old: OldRow }> {
		const old = this.store.old(id);
		if (!old)
			throw new NeoError("NOT_FOUND", "This old copy is not there any more");
		this.refuseOpen(old);
		await this.refuseHeld(old);
		if (this.moves.knows(old)) {
			await this.moves.ready([old]);
			return { jobId: await this.startDelete([old]), old };
		}
		await this.forgetVolume(old);
		this.store.dropOld(id);
		return { jobId: null, old };
	}

	/** While a move is not over nobody can say which copy is the newer one. */
	private refuseOpen(old: OldRow): void {
		const open = this.moves.unsettled(old.stackId);
		if (open) throw new NeoError("CONFLICT", open);
	}

	/** Apps whose end this process has seen to: their rows go a moment later, and nothing of theirs is in use any more. */
	private readonly ended = new Set<string>();

	/** Before a copy goes, the place in use is shown to be the one with the data, not only named so. */
	private async refuseHeld(old: OldRow): Promise<void> {
		const row = this.stacks.store.byId(old.stackId);
		if (!row || this.ended.has(row.id)) return;
		const { held } = (await this.standing(row))(old);
		if (held) throw new NeoError("CONFLICT", held);
	}

	/**
	 * For a restore in place: the volume of a placed piece is there. One that Docker has lost is made again, an empty one when it kept the
	 * files itself.
	 */
	async readyFor(row: StackRow, name: string): Promise<void> {
		const placed = this.store.rows(row.id).find((r) => r.volume === name);
		if (!placed || placed.volume === null) return;
		await this.moves.ready([placed]);
		await readyVolumes(
			this.moves.deps.docker,
			[
				{
					name: placed.volume,
					path: placed.path,
					project: row.name,
					key: volumeKey({ ...placed, id: placed.item }),
				},
			],
			{ empty: true },
		);
	}

	/** Docker's name for a folder on a disk that is gone. Without it the name would stay on the list of volumes for ever. */
	private async forgetVolume(old: OldRow): Promise<void> {
		const { docker } = this.moves.deps;
		if (old.volume === null || old.path === null) return;
		const made = (await docker.volumes()).find((v) => v.name === old.volume);
		// only one that is no more than a name for that folder: any other has its files in Docker's own folder
		if (made?.options.device !== old.path) return;
		if (await this.usedStill(old)) return;
		await docker.removeVolume(old.volume);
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
		this.refuseOpen(old);
		await this.refuseHeld(old);
		const user = await this.usedStill(old);
		if (user)
			throw new NeoError(
				"CONFLICT",
				`${pieceName(old)} is in use by ${user}, so it was not deleted`,
			);
		if (old.volume === null) this.requireOwnFolder(old);
		else if (old.path !== null && stackDataAt(old.path) === null)
			throw new NeoError("INTERNAL", "The place of the old copy is not valid");
		await this.moves.removeEnd(
			{
				place: old.place,
				disk: old.disk,
				volume: old.volume,
				path: old.path,
			},
			run.jobId,
			run.signal,
		);
		this.store.dropOld(id);
		return old;
	}

	/** Who has this copy, a folder in it or one around it: an app of today, by its places or by its file, or any container. */
	private async usedStill(old: OldRow): Promise<string | null> {
		const placed = this.store
			.allRows()
			.find(
				(r) =>
					(old.volume !== null && r.volume === old.volume) ||
					(old.path !== null && r.path === old.path),
			);
		if (placed)
			return `the app ${this.stacks.store.byId(placed.stackId)?.name ?? old.stackName}`;
		const row = this.stacks.store.byId(old.stackId);
		const at = row ? this.moves.situation(row) : null;
		if (at && usesItself(at, old)) return `the app ${at.row.name}`;
		return this.moves.others(
			{ id: old.stackId, name: old.stackName },
			[
				{
					place: old.place,
					disk: old.disk,
					volume: old.volume,
					path: old.path,
				},
			],
			true,
		);
	}

	/** An old folder of the stack's own is deleted only where it was: inside the folder of that very stack, also when only the folder is left. */
	private requireOwnFolder(old: OldRow): void {
		const row = this.stacks.store.byId(old.stackId);
		const dir = row
			? this.stacks.ownsProjectDir(row)
				? this.stacks.layoutOf(row).projectDir
				: null
			: this.stacks.store.byName(old.stackName)
				? // the folder belongs to another app of that name now
					null
				: this.stacks.ownDirOf(old.stackName);
		const own = dir === null ? null : join(dir, old.key);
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
	 * Before the rows of a deleted app go: what neod had placed for it is on the list of kept data, and so is what a move of it had copied
	 * and not finished. With `removeData` that is deleted at once, and the app's old copies with it. What cannot be deleted stays on the
	 * list, and so does every copy of a piece whose data in use is on a disk that is away: it may be the last one that can be reached.
	 */
	async appDeleted(
		row: StackRow,
		o: { removeData: boolean; removeFolder: boolean },
	): Promise<void> {
		const at = this.moves.deps.clock();
		const kept: OldRow[] = [];
		const away = await this.awayItems(row.id);
		this.store.together(() => {
			const copied = this.moves
				.letGo(row.id)
				.map(({ id, kind, key, end, bytes, why, whole }) => ({
					item: id,
					kind,
					key,
					place: end.place,
					disk: end.disk,
					volume: end.volume,
					path: end.path,
					bytes,
					why,
					whole: whole ?? null,
				}));
			const rows = this.store.rows(row.id).map((r) => ({
				...r,
				bytes: null,
				why: "kept" as const,
				whole: true,
			}));
			for (const r of [...rows, ...copied]) {
				if (r.volume === null) continue;
				const known = this.store.olds().find((x) => x.volume === r.volume);
				const old = known ?? {
					id: newOldId(),
					stackId: row.id,
					stackName: row.name,
					item: r.item,
					kind: r.kind,
					key: r.key,
					place: r.place,
					disk: r.disk,
					volume: r.volume,
					path: r.path,
					bytes: r.bytes,
					at,
					why: r.why,
					ran: null,
					whole: r.whole,
				};
				if (!known) this.store.putOld(old);
				kept.push(old);
			}
			// the old folders inside the stack's folder went with it
			if (o.removeFolder)
				for (const old of this.store.olds())
					if (old.stackId === row.id && old.volume === null)
						this.store.dropOld(old.id);
			if (o.removeData)
				for (const old of this.store.olds())
					if (old.stackId === row.id && !kept.some((k) => k.id === old.id))
						kept.push(old);
			this.store.forget(row.id);
			this.ended.add(row.id);
		});
		const asked = kept.filter((old) => !away.has(old.item));
		if (!o.removeData || asked.length === 0) return;
		try {
			await this.startDelete(asked);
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
	async keptOn(slot: DataSlot): Promise<string[]> {
		return this.store.appsOn(slot);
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
				: {
						// one the compose file does not use now would get the files unseen
						into: piece.piece.uses.length > 0 ? piece.at.volume : null,
						name: pieceName(piece.piece),
					};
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

	/** The folders of the stack's own a move has left behind: still in the project folder, and no part of the app any more. */
	leftFolders(row: StackRow): string[] {
		const moved = this.movedFolders(row).map((f) => f.key);
		return this.store
			.olds()
			.filter(
				(o) =>
					o.stackId === row.id &&
					o.why === "moved" &&
					o.kind === "folder" &&
					o.volume === null &&
					moved.includes(o.key),
			)
			.map((o) => o.key);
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
			placeName: this.moves.nameOf(r.place, r.disk),
			...(old ? { copy: old.id } : {}),
		};
	}
}

/** Why this place is not shown to be the one the app has this piece in, or null. */
function notShown(
	{ piece, at, row }: Situation["pieces"][number],
	project: string,
	containers: readonly ContainerRecord[],
	volumes: readonly VolumeRecord[],
): string | null {
	const { volume, path } = at;
	if (volume !== null) {
		const there = volumes.find((v) => v.name === volume);
		if (!there) return `Docker has no volume ${volume}`;
		if (row?.volume != null && !isRight(there, { path, project }))
			return `the volume ${volume} is not the one neod made for it`;
	} else if (path === null || lookAtFolder(path) !== "folder")
		return `the folder ${pieceName(piece)} is not there`;
	const services = new Set(piece.uses.map((u) => u.service));
	const wrong = containers.find(
		(c) => services.has(c.service ?? "") && !hasMounted(c, at),
	);
	return wrong ? `the container ${wrong.name} has something else there` : null;
}

/** Whether the app's own file leads to this copy, other than by the name of a piece neod has put elsewhere. */
function usesItself(at: Situation, old: OldRow): boolean {
	const elsewhere = (p: Situation["pieces"][number]) =>
		p.at.volume !== old.volume || p.at.path !== old.path;
	if (old.volume !== null)
		return at.found.volumes.some(
			(v) =>
				v.volume === old.volume &&
				!at.pieces.some(
					(p) =>
						p.piece.kind === "volume" && p.piece.key === v.key && elsewhere(p),
				),
		);
	if (old.path === null) return false;
	const moved = at.pieces.some(
		(p) => p.piece.source === old.path && elsewhere(p),
	);
	return reaches(at.found, old.path, moved ? old.path : null) !== null;
}
