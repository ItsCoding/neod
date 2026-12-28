import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	ANONYMOUS_VOLUME,
	type BackupItemView,
	bindTag,
	HostFoldersConfig,
	inPlaceRestoreProblem,
	NeoError,
	type RestoreRequest,
	SnapshotSelection,
	stackItemId,
} from "@neo/shared";
import type { Db } from "../../db/open.js";
import { dockerBackupRun } from "../../db/schema.js";
import type { JobService } from "../../jobs/service.js";
import type { StackRow } from "../../stacks/store.js";
import { checkBind } from "../docker/binds.js";
import type { DockerBackupService } from "../docker/service.js";
import { stampOf } from "../docker/service.js";
import { placeWords, type VolumeRestorePlan } from "../docker/unnamed.js";
import { ASIDE_EXCLUDE } from "../folders/aside.js";
import {
	checkHostFolder,
	hostFolderDenied,
	type RealPath,
} from "../folders/paths.js";
import type { ItemsService } from "../items/service.js";
import {
	bindKeyOfRoot,
	HOST_TREE,
	isSafeRelative,
	leaveProblem,
	relativeTo,
	STACK_PROJECT,
	STACK_TREE,
	stackRootOf,
} from "./access.js";
import { bindAccessProblem } from "./bind-access.js";
import type { FilesRestoreParams } from "./files-restore.js";
import { type PointSource, resolvePoint, snapshotOf } from "./resolve.js";

// The plan of a restore of single files (`what: { kind: "paths" }`), made on the server before a job starts. It decides where the
// files go, refuses what could damage anything the backup does not hold, and hands the job only what the job re-checks: the item, the
// snapshot (from the item's own points), the picked paths and, in place, the roots they lie in.

export interface FilesPlanDeps {
	items: ItemsService;
	restic: Pick<
		DockerBackupService,
		| "configured"
		| "repoReady"
		| "resticSetup"
		| "snapshotsWithTag"
		| "shareMount"
		| "mountsOf"
		| "bindsOf"
		| "bindEnv"
		| "stackConfig"
		| "stackBusy"
		| "assertCopyRoom"
		| "volumePlan"
		| "movedFolders"
		| "planReader"
	>;
	jobs: Pick<JobService, "start">;
	db: Db;
	clock: () => number;
	zone: () => string;
	/** `/var/lib/neo/restored`: copies are made below it (Files shows it). */
	restoredRoot: string;
	stacks: { byId(id: string): StackRow | null };
	realpath?: RealPath;
}

const BUSY = "busy: this item has a backup or restore running";

export class FilesRestore {
	constructor(private readonly d: FilesPlanDeps) {}

	private get src(): PointSource {
		return {
			items: this.d.items,
			snapshotsWithTag: (tag) => this.d.restic.snapshotsWithTag(tag),
		};
	}

	private denied(): string[] {
		return hostFolderDenied(this.d.restic.shareMount());
	}

	private busy(item: BackupItemView): void {
		// any run of the item that has not ended (backup or restore), whichever table its kind keeps its runs in
		if (
			this.d.items.runs({ itemId: item.id, results: ["running"], limit: 1 })
				.length > 0
		)
			throw new NeoError("CONFLICT", BUSY);
	}

	/** Starts the restore of the picked files. `confirm` was checked by the entry too; it is checked again here. */
	async start(req: RestoreRequest): Promise<{ jobId: string }> {
		if (req.what.kind !== "paths")
			throw new NeoError("INVALID", "That is not a restore of files");
		if (req.where !== "copy" && req.where !== "in-place")
			throw new NeoError("INVALID", "Restore files as a copy or in place");
		const inPlace = req.where === "in-place";
		const picked = SnapshotSelection.safeParse(req.what.paths);
		if (!picked.success)
			throw new NeoError("INVALID", "Those are not paths of a backup");
		const paths = picked.data;
		const point = await resolvePoint(this.src, req.itemId, req.pointId);
		const item = point.item;
		// the safety rule of every restore over data: the item's full name, checked here and not trusted from the sheet
		if (inPlace && req.confirm !== item.name)
			throw new NeoError(
				"INVALID",
				"Type the name of the item to restore over the current content",
			);
		const kind = point.kind;
		if (kind !== "stack" && kind !== "host-folders" && kind !== "neo")
			throw new NeoError(
				"INVALID",
				"Single files of that item cannot be restored",
			);
		if (inPlace && kind === "neo")
			throw new NeoError(
				"INVALID",
				"Single files of neod are restored as a copy; restore neod as a whole to replace it",
			);
		const denied = this.denied();
		for (const path of paths) {
			const problem = leaveProblem(kind, path, denied);
			if (problem) throw new NeoError("INVALID", problem);
		}
		const snap = await snapshotOf(this.src, item, point.snapshotId);

		let roots: FilesRestoreParams["roots"] = [];
		let stack: FilesRestoreParams["stack"] = null;
		if (kind === "host-folders") {
			// every picked path lies in a folder the snapshot holds
			for (const path of paths)
				if (!snap.paths.some((s) => path === s || path.startsWith(`${s}/`)))
					throw new NeoError("INVALID", `${path} is not part of that backup`);
			if (inPlace) roots = await this.hostRoots(item, snap, paths, denied);
		} else if (kind === "stack") {
			const row = this.d.stacks.byId(item.id.replace(/^stack-/, ""));
			if (!row || stackItemId(row.id) !== item.id)
				throw new NeoError(
					"NOT_FOUND",
					"The stack of this item does not exist",
				);
			for (const path of paths) {
				const root = stackRootOf(path);
				const key = root ? bindKeyOfRoot(root) : null;
				const has =
					root === STACK_PROJECT
						? snap.tags.includes("project")
						: key
							? snap.tags.includes(bindTag(key))
							: root?.startsWith(`${STACK_TREE}/`) &&
								snap.tags.includes(
									`volume:${root.slice(STACK_TREE.length + 1)}`,
								);
				if (!root || !has)
					throw new NeoError("INVALID", `${path} is not part of that backup`);
				const bound = await bindAccessProblem(this.d.restic, row.name, path);
				if (bound) throw new NeoError("INVALID", bound);
			}
			// a deploy, an action, a delete or another restore of the stack: files that replace live data wait for them
			if (this.d.restic.stackBusy(row.name))
				throw new NeoError(
					"CONFLICT",
					`${row.name} is busy with another operation`,
				);
			const config = await this.d.restic.stackConfig(row.name);
			stack = {
				name: row.name as never,
				id: row.id as never,
				stop: inPlace && config.stopDuringBackup,
			};
			if (inPlace) roots = await this.stackRoots(row, point.snapshotId, paths);
		} else {
			for (const path of paths)
				if (!snap.paths.some((s) => path === s || path.startsWith(`${s}/`)))
					throw new NeoError("INVALID", `${path} is not part of that backup`);
		}

		this.busy(item);
		const { repoDir, image } = await this.d.restic.repoReady();
		const stamp = stampOf(this.d.clock(), this.d.zone());
		let destDir: string | null = null;
		if (!inPlace) {
			destDir = join(this.d.restoredRoot, `${item.id}-${stamp}`);
			for (let n = 2; existsSync(destDir); n += 1)
				destDir = join(this.d.restoredRoot, `${item.id}-${stamp}-${n}`);
			// a copy is written into neo's restore area, on the disk that holds neo's database: the picked files must fit beside
			// the reserve (the job asks again before it writes)
			await this.d.restic.assertCopyRoom(point.snapshotId, paths, destDir);
		}
		const runId = crypto.randomUUID();
		const params: FilesRestoreParams = {
			itemId: item.id,
			runId,
			repoDir,
			image,
			snapshotId: point.snapshotId,
			kind,
			target: inPlace ? "in-place" : "copy",
			paths,
			roots,
			denied,
			stack,
			stamp,
			destDir,
		};
		// planning reads the repository, which takes a while: something may have started on the stack since
		if (stack && this.d.restic.stackBusy(stack.name))
			throw new NeoError(
				"CONFLICT",
				`${stack.name} is busy with another operation`,
			);
		const job = await this.d.jobs.start("files.restore", params);
		this.record(kind, item, job.id, runId);
		return { jobId: job.id };
	}

	/** The run row of the kind: stacks keep their runs in the Docker table, the others in the items ledger. */
	private record(
		kind: "stack" | "host-folders" | "neo",
		item: BackupItemView,
		jobId: string,
		runId: string,
	): void {
		if (kind === "stack") {
			this.d.db
				.insert(dockerBackupRun)
				.values({
					id: runId,
					jobId,
					stackId: item.id.replace(/^stack-/, ""),
					kind: "restore",
					at: this.d.clock(),
					result: "running",
					trigger: "manual",
				})
				.run();
			return;
		}
		this.d.items.ledger.start({
			id: runId,
			itemId: item.id,
			kind: "restore",
			trigger: "manual",
			jobId,
		});
	}

	/**
	 * In place for host folders: each picked path must lie in a folder the item holds today (the longest one is the root that is
	 * bound), that folder must be one a restore in place cannot damage, and the backup must not have left parts out by pattern.
	 */
	private async hostRoots(
		item: BackupItemView,
		snap: { excludes: string[] },
		paths: string[],
		denied: string[],
	): Promise<FilesRestoreParams["roots"]> {
		const { kind: _kind, ...current } = await this.d.items.getConfig(item.id);
		const config = HostFoldersConfig.safeParse(current);
		if (!config.success)
			throw new NeoError("INVALID", "The folders of this item cannot be read");
		const left = snap.excludes.find((e) => e !== ASIDE_EXCLUDE);
		if (left !== undefined)
			throw new NeoError(
				"INVALID",
				`This backup leaves out ${left}; restore it as a copy`,
			);
		const byRoot = new Map<string, string[]>();
		for (const path of paths) {
			const host = path.slice(HOST_TREE.length);
			const mine = config.data.paths
				.filter((m) => host === m || host.startsWith(`${m}/`))
				.sort((a, b) => b.length - a.length)[0];
			if (!mine)
				throw new NeoError(
					"INVALID",
					`${host} is no longer part of this item; restore it as a copy`,
				);
			if (host === mine)
				throw new NeoError(
					"INVALID",
					`${host} is the whole folder of the item; restore the whole item to replace it, or pick what is inside`,
				);
			const problem = inPlaceRestoreProblem(mine, denied);
			if (problem) throw new NeoError("INVALID", `${mine}: ${problem}`);
			// where it really leads must be allowed too
			await checkHostFolder(mine, denied, this.d.realpath);
			const rel = relativeTo(host, mine);
			if (!isSafeRelative(rel))
				throw new NeoError("INVALID", `${host} cannot be restored in place`);
			byRoot.set(`${HOST_TREE}${mine}`, [
				...(byRoot.get(`${HOST_TREE}${mine}`) ?? []),
				rel,
			]);
		}
		return [...byRoot].map(([snapshotRoot, rels]) => ({ snapshotRoot, rels }));
	}

	/** In place for a stack: each picked path lies in a volume that exists now (not on the NAS) or in the project folder. */
	private async stackRoots(
		row: StackRow,
		snapshotId: string,
		paths: string[],
	): Promise<FilesRestoreParams["roots"]> {
		const stackName = row.name;
		const mounts = await this.d.restic.mountsOf(stackName);
		const byRoot = new Map<string, string[]>();
		const binds = new Map<string, string>();
		/** The unnamed volumes among the roots: the volume of today each goes into. */
		const unnamed = new Map<
			string,
			{ volume: string; label: string; at: VolumeRestorePlan["at"] }
		>();
		const read = this.d.restic.planReader(row);
		for (const path of paths) {
			const root = stackRootOf(path) as string;
			if (path === root) {
				const name = path.slice(STACK_TREE.length + 1);
				throw new NeoError(
					"INVALID",
					`${ANONYMOUS_VOLUME.test(name) ? "An unnamed volume" : name} is a whole volume or folder; restore it from What, or pick what is inside`,
				);
			}
			const key = bindKeyOfRoot(root);
			if (key) {
				// a bind mount: still one of the stack's, a folder, one a restore may write over (the rules of the host folders)
				const mine = (await this.d.restic.bindsOf(stackName)).find(
					(b) => b.key === key,
				);
				if (!mine)
					throw new NeoError(
						"NOT_FOUND",
						"The stack does not bind that folder any more; restore it as a copy",
					);
				if (mine.problem)
					throw new NeoError("INVALID", `${mine.source}: ${mine.problem}`);
				const system = inPlaceRestoreProblem(
					mine.source,
					this.d.restic.bindEnv().denied,
				);
				if (system) throw new NeoError("INVALID", `${mine.source}: ${system}`);
				await checkBind(mine.source, this.d.restic.bindEnv(), {
					...(this.d.realpath ? { realpath: this.d.realpath } : {}),
				});
				binds.set(root, mine.source);
			} else if (root === STACK_PROJECT) {
				if (!mounts.some((m) => m.id === "project" && m.backupable))
					throw new NeoError(
						"NOT_FOUND",
						"The project folder does not exist; restore it as a copy",
					);
			} else {
				const name = root.slice(STACK_TREE.length + 1);
				const plan = await this.d.restic.volumePlan(
					row,
					snapshotId,
					name,
					true,
					read,
				);
				if (plan.place)
					unnamed.set(root, {
						volume: plan.into,
						at: plan.at,
						label: `the unnamed volume ${placeWords(plan.place)}`,
					});
				else if (plan.data !== undefined)
					unnamed.set(root, {
						volume: plan.into,
						at: undefined,
						label: `the volume of ${plan.data}`,
					});
				else if (!mounts.some((m) => m.id === `volume:${name}` && m.backupable))
					throw new NeoError(
						"NOT_FOUND",
						`The volume ${name} does not exist (or is on the NAS); restore it as a copy`,
					);
			}
			const rel = relativeTo(path, root);
			if (!isSafeRelative(rel))
				throw new NeoError("INVALID", `${path} cannot be restored in place`);
			// a folder of the stack's own that lies elsewhere now: here is only its old copy, which nobody reads
			const moved =
				root === STACK_PROJECT
					? this.d.restic
							.movedFolders(row)
							.find(
								(key) =>
									rel === "" ||
									rel === key ||
									rel.startsWith(`${key}/`) ||
									key.startsWith(`${rel}/`),
							)
					: undefined;
			if (moved !== undefined)
				throw new NeoError(
					"INVALID",
					`The folder ./${moved} of the app was moved since this backup. Restore it as a copy`,
				);
			byRoot.set(root, [...(byRoot.get(root) ?? []), rel]);
		}
		const targets = [...unnamed.values()].map((u) => u.volume);
		if (new Set(targets).size !== targets.length)
			throw new NeoError(
				"CONFLICT",
				"Files of two volumes of this backup would go into the same volume. Restore them as a copy, or one volume at a time.",
			);
		return [...byRoot].map(([snapshotRoot, rels]) => ({
			snapshotRoot,
			rels,
			...unnamed.get(snapshotRoot),
			...(binds.has(snapshotRoot)
				? { bindSource: binds.get(snapshotRoot) as string }
				: {}),
		}));
	}
}
