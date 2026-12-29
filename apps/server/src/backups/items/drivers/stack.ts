import { randomUUID } from "node:crypto";
import {
	ANONYMOUS_VOLUME,
	type BackupRunView,
	bindKeysOfTags,
	bindSnapshotPath,
	type DockerRestoreInput,
	type GroupSchedule,
	type ItemConfig,
	NeoError,
	type RestoreChainView,
	type RestorePointView,
	type RestoreRequest,
	StackItemConfig,
	type StackName,
	stackItemId,
} from "@neo/shared";
import { and, desc, eq, gte, inArray, lt, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../../db/open.js";
import { dockerBackupRun } from "../../../db/schema.js";
import type { JobService } from "../../../jobs/service.js";
import { isFinal } from "../../../jobs/store.js";
import type { StackRow } from "../../../stacks/store.js";
import { pointRun } from "../../cleanup.js";
import { stackTag } from "../../docker/restic.js";
import type { DockerBackupService } from "../../docker/service.js";
import { heldUnnamed } from "../../docker/unnamed.js";
import { DumpsService } from "../../dumps/service.js";
import type { DriverItem, ItemKindDriver, RunQuery } from "../kinds.js";
import { ItemStore } from "../store.js";

// Stacks as backup items: `backup_stack` and `docker_backup_run` stay as they are; this maps them to the common shapes. An item is
// a deployed stack, its id is `stack-<stack id>`. Its own switch and own schedule are an overlay row of `backup_item`.

const StackConfig = StackItemConfig.extend({ kind: z.literal("stack") });

export interface StackDriverDeps {
	db: Db;
	clock: () => number;
	docker: DockerBackupService;
	jobs: Pick<JobService, "get" | "watch">;
	stacks: { byId(id: string): StackRow | null };
	/** The restore area: a dump restored as a file goes into a new folder of it. */
	restoredRoot: string;
	/** A folder name that is not taken yet in the restore area (tests give their own). */
	freeName?: (base: string) => string;
	onError?: (what: string, error: unknown) => void;
}

const idOf = (itemId: string): string => itemId.replace(/^stack-/, "");

export function createStackDriver(d: StackDriverDeps): ItemKindDriver {
	const items = new ItemStore(d.db);
	/** The whole-stack restores that are chains of jobs, by chain id (the newest few; the sheet asks while it is open). */
	const chains = new Map<string, RestoreChainView>();
	const MAX_CHAINS = 50;
	const stack = (itemId: string): StackRow => {
		const row = d.stacks.byId(idOf(itemId));
		if (!row)
			throw new NeoError("NOT_FOUND", "The stack of this item does not exist");
		return row;
	};

	const runOf = (
		row: typeof dockerBackupRun.$inferSelect,
	): BackupRunView | null => {
		if (row.kind === "maintain" || !row.stackId) return null;
		return {
			id: row.id,
			itemId: stackItemId(row.stackId),
			kind: row.kind,
			trigger: row.trigger ?? "manual",
			startedAt: row.at,
			finishedAt:
				row.result === "running" ? null : row.at + (row.durationMs ?? 0),
			result: row.result,
			bytes: null,
			addedBytes: row.bytesAdded,
			keptBytes: row.keptBytes,
			snapshotId: row.snapshotId,
			consistency: null,
			verifiedAt: null,
			error: row.error,
			pruned: false,
			jobId: row.jobId === "none" ? null : row.jobId,
		};
	};

	return {
		kind: "stack",
		config: StackConfig as unknown as z.ZodType<ItemConfig>,

		list() {
			return d.docker.backedUpStacks().map((row): DriverItem => {
				const eff = d.docker.effective(row);
				const gone = d.docker.missingGoneParts(row.id);
				return {
					id: stackItemId(row.id),
					name: row.name,
					group: "stacks",
					enabled: eff.enabled,
					own: eff.own
						? { at: eff.at, days: eff.days, retention: eff.retention }
						: null,
					savedAt: eff.savedAt,
					links: { app: `/docker/${encodeURIComponent(row.name)}` },
					// a bind mount (or a volume) that is switched on but not in the newest backup: the item is incomplete
					missing: d.docker.missingParts(row.id).slice(0, 50),
					// an unnamed volume the app does not have now: no next backup takes that one
					...(gone.length > 0 ? { missingGone: gone.slice(0, 50) } : {}),
				};
			});
		},

		runs(q: RunQuery) {
			d.docker.settle();
			const where: SQL[] = [];
			if (q.itemId) where.push(eq(dockerBackupRun.stackId, idOf(q.itemId)));
			const kinds = (q.kinds ?? ["backup", "restore"]).filter(
				(k): k is "backup" | "restore" => k === "backup" || k === "restore",
			);
			if (kinds.length === 0) return [];
			where.push(inArray(dockerBackupRun.kind, kinds));
			if (q.results?.length)
				where.push(inArray(dockerBackupRun.result, q.results as never[]));
			if (q.before !== undefined) where.push(lt(dockerBackupRun.at, q.before));
			if (q.since !== undefined) where.push(gte(dockerBackupRun.at, q.since));
			const known = new Set(d.docker.backedUpStacks().map((s) => s.id));
			return d.db
				.select()
				.from(dockerBackupRun)
				.where(and(...where))
				.orderBy(desc(dockerBackupRun.at), desc(dockerBackupRun.id))
				.limit(q.limit * 2)
				.all()
				.filter((r) => r.stackId !== null && known.has(r.stackId))
				.map(runOf)
				.filter((r): r is BackupRunView => r !== null)
				.slice(0, q.limit);
		},

		// every snapshot of a stack carries `stack:<name>` (the item's own tag is on the newer ones only)
		spaceTag(itemId) {
			return d.stacks.byId(idOf(itemId)) ? stackTag(stack(itemId).name) : null;
		},

		setRunKept(runId, bytes) {
			d.db
				.update(dockerBackupRun)
				.set({ keptBytes: bytes })
				.where(eq(dockerBackupRun.id, runId))
				.run();
		},

		async points(itemId, opts): Promise<RestorePointView[]> {
			const row = stack(itemId);
			if (!d.docker.configured()) return [];
			const snapshots = await d.docker.snapshotsWithTag(stackTag(row.name));
			const judged = opts?.forSheet
				? await d.docker.judgeRestores(row.name, snapshots).catch((error) => {
						// without Docker nothing can be judged: the list is still shown, and a restore judges again
						d.onError?.("the restore points could not be judged", error);
						return undefined;
					})
				: undefined;
			return snapshots.map((s) => ({
				pointId: s.id,
				at: s.time,
				bytes: s.bytes,
				consistency: null,
				verifiedAt: null,
				snapshotId: s.id,
				folder: null,
				...pointRun(s.tags),
				...DumpsService.pointInfo(s.tags),
				volumes: s.tags
					.filter((t) => t.startsWith("volume:"))
					.map((t) => t.slice("volume:".length))
					.filter((name) => !ANONYMOUS_VOLUME.test(name))
					.slice(0, 400),
				projectDir: s.tags.includes("project"),
				...(bindKeysOfTags(s.tags).length > 0
					? { binds: bindKeysOfTags(s.tags) }
					: {}),
				...(heldUnnamed(s.tags).length > 0
					? { unnamed: heldUnnamed(s.tags).slice(0, 400) }
					: {}),
				...judged?.get(s.id),
			}));
		},

		// The scheduler starts a stack's scheduled backup through `subjectKind` of the Docker service; this is the owner's.
		async start(itemId) {
			return d.docker.runNow(stack(itemId).name);
		},

		async restore(req: RestoreRequest) {
			const row = stack(req.itemId);
			if (typeof req.where !== "string")
				throw new NeoError("INVALID", "Restore a stack as a copy or in place");
			if (req.what.kind === "paths")
				throw new NeoError(
					"UNAVAILABLE",
					"Restoring single files is not available yet",
				);
			const target = req.where;
			const confirm = req.confirm ?? "";
			// a database dump: as a file into the restore area, or loaded into the database (the service's name typed)
			const dumpStep = (service: string, mode: "file" | "load") =>
				d.docker.restoreDump({
					stack: row.name,
					snapshotId: req.pointId,
					service,
					mode,
					confirm: mode === "load" ? service : undefined,
					destRoot: d.restoredRoot,
					freeName: d.freeName,
				});
			if (req.what.kind === "dump")
				return dumpStep(
					req.what.service,
					target === "in-place" ? "load" : "file",
				);
			const one = (
				item: DockerRestoreInput["item"],
				where: "copy" | "in-place" = target,
			) =>
				d.docker.restore(
					{
						snapshotId: req.pointId,
						stack: row.name as StackName,
						item,
						target: where,
						confirm,
						opId: randomUUID(),
					},
					{
						destRoot: d.restoredRoot,
						...(d.freeName ? { freeName: d.freeName } : {}),
					},
				);
			if (req.what.kind === "bind")
				return one({ kind: "bind", key: req.what.key });
			if (req.what.kind === "volume")
				return one({ kind: "volume", name: req.what.name } as never);
			if (req.what.kind === "project-dir") return one({ kind: "projectDir" });
			// whole: the project folder and every volume the snapshot holds, one after the other (a restore stops the stack)
			const listed = (await d.docker.snapshotsWithTag(stackTag(row.name))).find(
				(s) =>
					s.id === req.pointId ||
					(req.pointId.length >= 8 && s.id.startsWith(req.pointId)),
			);
			if (!listed)
				throw new NeoError(
					"NOT_FOUND",
					"That backup is not part of this stack",
				);
			const items: DockerRestoreInput["item"][] = [
				...listed.tags
					.filter((t) => t.startsWith("volume:"))
					.map((t) => ({ kind: "volume" as const, name: t.slice(7) }) as never),
				...(listed.tags.includes("project")
					? [{ kind: "projectDir" as const }]
					: []),
			];
			// the bind mounts of the backup: in place only the ones the stack still binds (and that are folders a restore may write
			// over); the others come back as a copy in neo's restore area, which the sheet says
			const binds = bindKeysOfTags(listed.tags);
			const bound =
				target === "in-place" && binds.length > 0
					? await d.docker.bindsOf(row.name)
					: [];
			const bindHere = (key: string) => {
				const mine = bound.find((b) => b.key === key);
				return target === "in-place" && mine && !mine.problem && !mine.file;
			};
			const bindStep = (key: string) => () =>
				one({ kind: "bind", key }, bindHere(key) ? "in-place" : "copy");
			// every volume must have somewhere to go before the first step stops or moves anything
			if (target === "in-place")
				await d.docker.checkVolumeRestores(
					row.name,
					listed.id,
					listed.tags
						.filter((t) => t.startsWith("volume:"))
						.map((t) => t.slice(7)),
					undefined,
					listed.tags.includes("project") ? listed.tags : undefined,
				);
			// the bind mounts that come back as a copy (all of them for a copy, the ones the stack cannot take back for in place) are
			// written into neo's restore area: together they must fit beside the reserve before the first step stops or moves anything
			const copied = binds.filter((key) => !bindHere(key));
			if (copied.length > 0)
				await d.docker.assertCopyRoom(
					listed.id,
					copied.map((key) => bindSnapshotPath(key)),
					d.restoredRoot,
				);
			// a volume that has moved to the NAS since: judged here, not when its part comes up
			await d.docker.assertNasVolumes(
				row.name,
				listed.id,
				listed.tags
					.filter((t) => t.startsWith("volume:"))
					.map((t) => t.slice(7)),
				target,
				copied.map((key) => bindSnapshotPath(key)),
			);
			const steps: (() => Promise<{ jobId: string }>)[] = [
				...items.map((item) => () => one(item)),
				...binds.map(bindStep),
			];
			// the dumps are loaded after the files (a backup that was taken without stopping the stack has files that are only as
			// good as a database that crashed: the dump is what is consistent)
			if (req.what.loadDumps) {
				if (target !== "in-place")
					throw new NeoError(
						"INVALID",
						"The dumps are loaded after the files only when the stack is restored in place",
					);
				for (const service of DumpsService.pointInfo(listed.tags).dumps)
					steps.push(() => dumpStep(service, "load"));
			}
			const first = steps.shift();
			if (!first)
				throw new NeoError("INVALID", "That backup holds nothing to restore");
			const started = await first();
			if (steps.length === 0) return started;
			// the rest follow when the one before has succeeded; each has its own run. The chain is named, so that the sheet
			// can tell when the last part has ended (or which part failed) instead of when the first has.
			const id = `chain-${randomUUID()}`;
			const record: RestoreChainView = {
				state: "running",
				jobIds: [started.jobId],
				total: steps.length + 1,
				message: null,
			};
			chains.set(id, record);
			for (const old of [...chains.keys()].slice(0, -MAX_CHAINS))
				chains.delete(old);
			let restored = false;
			const fail = (message: string) => {
				record.state = "failed";
				// true of one refused part, not of the whole restore once a part before it has written
				record.message = (
					restored
						? message
								.replace(" Nothing was changed.", "")
								.replace("; nothing was touched", "")
						: message
				).slice(0, 500);
			};
			const follow = (jobId: string, rest: (typeof steps)[number][]) => {
				const unwatch = d.jobs.watch(jobId, (view) => {
					if (!isFinal(view.state)) return;
					queueMicrotask(() => unwatch());
					if (view.state !== "succeeded") {
						fail(view.message || "A part of the restore failed");
						return;
					}
					restored = true;
					const next = rest[0];
					if (!next) {
						record.state = "succeeded";
						return;
					}
					void next()
						.then((n) => {
							record.jobIds.push(n.jobId);
							follow(n.jobId, rest.slice(1));
						})
						.catch((e) => {
							fail(
								e instanceof Error
									? e.message
									: "The restore could not continue",
							);
							d.onError?.("a restore of the stack could not continue", e);
						});
				});
			};
			follow(started.jobId, steps);
			return { ...started, chain: id };
		},

		restoreChain(chain) {
			const record = chains.get(chain);
			return record ? { ...record, jobIds: [...record.jobIds] } : null;
		},

		async deletePoint(itemId, pointId) {
			await d.docker.forgetOfItem(stackTag(stack(itemId).name), [pointId]);
		},

		// A stack's backups are checked with the repository (restic checks packs, not one snapshot).
		async verify() {
			return d.docker.verify();
		},

		async getConfig(itemId): Promise<ItemConfig> {
			const row = stack(itemId);
			const base = await d.docker.stackConfig(row.name);
			const binds = await d.docker.bindsOfHealed(row.name);
			return {
				kind: "stack",
				...base,
				bindMounts: binds.map((b) => ({
					source: b.source,
					enabled: b.enabled,
					problem: b.problem,
					file: b.file,
				})),
				dumps: await d.docker.dumps.view(row),
			};
		},

		async setConfig(itemId, config) {
			const row = stack(itemId);
			if (config.kind !== "stack")
				throw new NeoError(
					"INVALID",
					"That is not the configuration of a stack",
				);
			if (config.stack !== row.name)
				throw new NeoError(
					"INVALID",
					"That configuration is for another stack",
				);
			// each switch is for a bind mount of this stack, and one a backup may take (the rule runs again at every backup)
			const switches = config.bindMounts.map((b) => ({
				source: b.source,
				enabled: b.enabled,
			}));
			await d.docker.checkBinds(row.name, switches);
			const { kind: _kind, bindMounts: _binds, dumps, ...base } = config;
			// the dumps are saved first: a switch that cannot be turned on is refused before anything else is changed
			if (dumps) await d.docker.dumps.set(row, dumps);
			await d.docker.setStackConfig(base);
			d.docker.setBindMounts(row.id, switches);
			// what the next backup is meant to take changed: the item says so at once
			await d.docker.refreshParts(row.name);
		},

		async setEnabled(itemId, enabled) {
			const row = stack(itemId);
			if (enabled && !d.docker.configured())
				throw new NeoError(
					"INVALID",
					"Set up the backup repository first (Backups › Storage)",
				);
			items.setOverlay(row.id, row.name, { enabled }, d.clock());
		},

		async setSchedule(itemId, schedule: GroupSchedule | null) {
			const row = stack(itemId);
			// no row and nothing to say: the stack already follows the defaults
			if (schedule === null && !items.overlay(row.id)) return;
			// a row made only to hold the schedule keeps the switch as it is now
			if (!items.overlay(row.id))
				items.setOverlay(
					row.id,
					row.name,
					{ enabled: d.docker.effective(row).enabled },
					d.clock(),
				);
			items.setOverlay(row.id, row.name, { schedule }, d.clock());
		},
	};
}
