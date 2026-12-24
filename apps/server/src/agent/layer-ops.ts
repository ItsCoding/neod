import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	BACKUP_RUN_ID,
	holdingsOf,
	type JobSpec,
	machineFiles,
	onBackupLayer,
	overlayIdOf,
	parseDomainXml,
} from "@neo/host";
import {
	JobId,
	type LAYER_OPS,
	type LayerEndWire,
	NeoError,
} from "@neo/shared";
import {
	cutReason,
	END_FILE,
	endOf,
	LAYER_KIND,
	mergeUnitId,
	noPaths,
	PARAMS_FILE,
	RENEW_FILE,
	readLayerParams,
	readLayerState,
	STOP_SECONDS,
	type VmLayerParams,
	writeAtomic,
	writeDurable,
	writeLayerState,
} from "./layer-files.js";
import type { AgentVm } from "./safe-write.js";
import type { AgentContext, AgentHandlers } from "./session.js";
import type { BoxUnits } from "./stack-ops.js";
import { LOCK_DIR, type VolumeLocks, volumeKey } from "./volume-locks.js";

// The `vm.layer.*` operations of the agent: the layer in front of a machine's disks while box 1 reads them in place. The layer's life
// belongs to a unit of this box (`neo-job-<id>`, `jobs/kinds/vm-layer.ts`), which goes on when the connection to box 1 does not; the
// agent only starts it, renews its lease, asks it to merge and reads what it wrote (`layer-files.ts`). Nothing here takes or returns
// a path, and no operation makes or merges a layer itself.
//
// One unit works on a machine's layer at a time: a start looks for another one under the machine's start lock, and the unit holds the
// machine's layer lock for as long as it lives. The layer itself is libvirt's (the driver of `libvirt/backup-snapshot.ts`).

export interface LayerOpsDeps {
	/** `/var/lib/neo/jobs` */
	jobsRoot: string;
	units: BoxUnits;
	/** argv prefix of a job process (`node .../jobs/entry.js`). */
	entry: string[];
	/** The environment of the unit. */
	env?: Record<string, string>;
	/** The lock folder of agents of earlier releases: a unit cannot see it, so it is held here while a unit starts. */
	oldLocks: VolumeLocks;
	/** The box's lock folder, which the unit writes into (the default; a test has its own). */
	lockDir?: string;
	clock?: () => number;
	/** How often a unit's state is looked at while an operation waits for it. */
	pollMs?: number;
}

export const NOT_OFFERED_TEXT =
	"Direct backups are not offered on this computer";
export const OTHER_LAYER_TEXT =
	"Another backup of this machine holds its layer on this computer; try again when it is done";
export const ENDED_TEXT =
	"The layer of this backup run has ended; run the backup again";
export const ON_LAYER_TEXT =
	"This machine runs on the working layer of a backup, so it is not changed now; neod merges it first. Try again in a few minutes";
const NO_VM = "Virtual machines are not available on this box";
const NOT_STARTED = "The layer could not be started on this computer";
const NOT_HELD =
	"The unit that was to hold the layer stopped before it was in place";
const OTHER_RUN_TEXT = "This backup run is another one on this computer";
const UNIT_GONE =
	"The unit that held the layer stopped before the disks were merged. neod merges them later";

/** Folders of units that ended go after this long, as those of deploys. */
const KEEP_MS = 14 * 24 * 3_600_000;
const POLL_MS = 200;
const MARKER = ".neo-bk-";

const startKey = (name: string): string => `layer-start/${name}`;
const sameList = (a: readonly string[], b: readonly string[]): boolean =>
	a.length === b.length && a.every((value, i) => value === b[i]);

export interface Layers {
	handlers: AgentHandlers<typeof LAYER_OPS>;
	/**
	 * Runs a change of a machine (a redefinition, a bigger disk, a snapshot) only while no unit holds a layer of it and no
	 * definition of it names one; no unit starts meanwhile. `removal`: only a unit keeps it out. The driver's own rule holds for a
	 * machine on a left-over layer, as on box 1: it goes together with its disks (the owner's way out of a layer that cannot be
	 * merged) and not without them.
	 */
	changing<T>(
		name: string,
		work: () => Promise<T>,
		opts?: { removal?: boolean },
	): Promise<T>;
}

export function createLayers(
	vm: AgentVm | undefined,
	locks: VolumeLocks,
	deps: LayerOpsDeps | undefined,
): Layers {
	const driver = (): AgentVm => {
		if (!vm) throw new NeoError("UNAVAILABLE", NO_VM);
		return vm;
	};
	const the = (): LayerOpsDeps => {
		if (!deps) throw new NeoError("UNAVAILABLE", NOT_OFFERED_TEXT);
		return deps;
	};
	const now = (): number => the().clock?.() ?? Date.now();
	const dirOf = (id: string): string => join(the().jobsRoot, JobId.parse(id));
	const sleep = () =>
		new Promise<void>((done) => setTimeout(done, the().pollMs ?? POLL_MS));

	/** The job folders of this box that are a layer's. */
	const folders = (): { id: string; params: VmLayerParams }[] => {
		let names: string[] = [];
		try {
			names = readdirSync(the().jobsRoot);
		} catch {
			return [];
		}
		return names.flatMap((id) => {
			if (!JobId.safeParse(id).success) return [];
			const params = readLayerParams(dirOf(id));
			return params ? [{ id, params }] : [];
		});
	};

	/** The units that work on a layer of this machine now (one that wrote its end is on its way out). */
	async function liveOf(name: string): Promise<string[]> {
		const live: string[] = [];
		for (const { id, params } of folders())
			if (
				params.name === name &&
				readLayerState(dirOf(id))?.phase !== "ended" &&
				(await the().units.active(id))
			)
				live.push(id);
		return live;
	}

	async function sweep(): Promise<void> {
		for (const { id } of folders()) {
			let age = 0;
			try {
				age = now() - statSync(dirOf(id)).mtimeMs;
			} catch {
				continue;
			}
			if (age > KEEP_MS && !(await the().units.active(id)))
				rmSync(dirOf(id), { recursive: true, force: true });
		}
	}

	/** The machine of that name, when it is the one of that uuid. */
	async function machineOf(name: string, uuid: string) {
		const machine = await driver().get(name);
		if (!machine)
			throw new NeoError("NOT_FOUND", `No machine named ${name} is here`);
		if (machine.id !== uuid)
			throw new NeoError("CONFLICT", `${name} is a different machine now`);
		return machine;
	}

	async function targetsOf(
		name: string,
		uuid: string,
		targets: readonly string[],
	) {
		const machine = await machineOf(name, uuid);
		for (const target of targets)
			if (!machine.disks.some((d) => d.target === target))
				throw new NeoError("NOT_FOUND", `${name} has no disk ${target}`);
	}

	/** Holds the machine's disks in the old lock folder: an agent of an earlier release that works on one of them refuses `work`. */
	async function whileOldAgentsAreOut<T>(
		name: string,
		work: () => Promise<T>,
	): Promise<T> {
		const { disks } = machineFiles(await driver().definitions(name));
		return await the().oldLocks.hold(
			disks.map((d) => volumeKey("neo-vms", d.volume)),
			() => work(),
		);
	}

	/** The claim of a job folder, its parameters and its unit. A unit that could not be started is said so in the folder. */
	async function startUnit(id: string, params: VmLayerParams): Promise<void> {
		const d = the();
		const dir = dirOf(id);
		mkdirSync(d.jobsRoot, { recursive: true, mode: 0o700 });
		try {
			mkdirSync(dir, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			throw new NeoError("CONFLICT", OTHER_RUN_TEXT);
		}
		writeDurable(join(dir, PARAMS_FILE), JSON.stringify(params));
		const spec: JobSpec = {
			id,
			argv: [...d.entry, LAYER_KIND, id],
			env: d.env ?? {},
			// its own folder and the locks; nothing else of neod's state, no network
			readWritePaths: [dir, d.lockDir ?? LOCK_DIR],
			stateReadOnly: true,
			offline: true,
			// a virsh that switches or merges a disk is never cut off: the unit gets the stop and ends what it started
			signalMainOnly: true,
			stopTimeoutSec: STOP_SECONDS,
			// At a shutdown a unit is stopped before what it is ordered after: before libvirt, which the merge of the stop needs,
			// and before libvirt-guests, which would save or shut down the machine in the middle of that merge.
			after: ["libvirtd.service", "libvirt-guests.service"],
		};
		try {
			await d.units.start(spec);
		} catch {
			writeLayerState(dir, {
				phase: "ended",
				cause: "stopped",
				result: "failed",
				disks: null,
				overlayBytes: 0,
				freeBytes: 0,
				message: NOT_STARTED,
				ownerStep: "",
			});
		}
	}

	/** Waits until the unit's layer is in place, or says why it will not be. Leaving (the call was cut) does not stop the unit. */
	async function untilHeld(id: string, signal: AbortSignal) {
		const dir = dirOf(id);
		for (;;) {
			signal.throwIfAborted();
			// asked first: a unit that ended has written its last word by now
			const active = await the().units.active(id);
			const state = readLayerState(dir);
			if (active && state?.phase === "held" && state.disks)
				return { ok: true as const, disks: state.disks };
			// a refusal that passes is answered once the unit is gone, so that asking again starts a new one
			if (!active || (state && state.phase !== "starting" && !passing(id)))
				return {
					ok: false as const,
					reason: cutReason(state?.ownerStep || state?.message || NOT_HELD),
					...(passing(id) ? { busy: true as const } : {}),
				};
			await sleep();
		}
	}

	/** A unit that made no layer for a reason that passes: nothing is left of its run, so the run may be asked for again. */
	function passing(id: string): boolean {
		const state = readLayerState(dirOf(id));
		return state?.phase === "ended" && !state.disks && state.busy === true;
	}

	/** Waits for the unit's final word. Leaving (the call was cut) does not stop the merge. */
	async function untilEnded(
		id: string,
		signal: AbortSignal,
	): Promise<LayerEndWire> {
		const dir = dirOf(id);
		for (;;) {
			signal.throwIfAborted();
			const active = await the().units.active(id);
			const state = readLayerState(dir);
			if (state?.phase === "ended") return endOf(state);
			if (!active)
				return {
					result: "failed",
					cause: state?.cause ?? "stopped",
					message: UNIT_GONE,
					ownerStep: "",
				};
			await sleep();
		}
	}

	/** The parameters of the unit of a backup run. */
	function backupRun(id: string): VmLayerParams {
		the();
		const params = readLayerParams(dirOf(id));
		if (params?.mode !== "backup")
			throw new NeoError("NOT_FOUND", "There is no such backup run here");
		return params;
	}

	const handlers: AgentHandlers<typeof LAYER_OPS> = {
		"vm.layer.support": async ({ name, uuid, targets }) => {
			await targetsOf(name, uuid, targets);
			if (!deps) return { ok: false, reason: NOT_OFFERED_TEXT };
			const [live] = await liveOf(name);
			if (live) {
				const run = readLayerParams(dirOf(live))?.run;
				return {
					ok: false,
					reason: OTHER_LAYER_TEXT,
					...(run ? { leftoverId: run } : {}),
				};
			}
			const found = await driver().backupSnapshotSupport(name, targets);
			return found.ok
				? { ok: true }
				: {
						ok: false,
						reason: cutReason(found.reason),
						...(found.leftoverId ? { leftoverId: found.leftoverId } : {}),
					};
		},

		"vm.layer.begin": async (args, ctx: AgentContext) => {
			const { id, name, uuid, targets, floorBytes } = args;
			the();
			await targetsOf(name, uuid, targets);
			const start = () =>
				locks.hold([startKey(name)], async () => {
					const params = readLayerParams(dirOf(id));
					if (params) {
						if (
							params.mode !== "backup" ||
							params.name !== name ||
							params.uuid !== uuid ||
							!sameList(params.targets, targets)
						)
							throw new NeoError("CONFLICT", OTHER_RUN_TEXT);
						const state = readLayerState(dirOf(id));
						// a unit that gave up before its layer was there: `untilHeld` says why, also to a call asked again. One
						// that gave up for a reason that passes is started again (nothing of the run was made)
						if (state?.phase === "ended" && !state.disks) {
							if (!passing(id) || (await the().units.active(id))) return;
							rmSync(dirOf(id), { recursive: true, force: true });
						} else {
							if (
								state?.phase === "ended" ||
								state?.phase === "merging" ||
								!(await the().units.active(id))
							)
								throw new NeoError("CONFLICT", ENDED_TEXT);
							return;
						}
					}
					if ((await liveOf(name)).length > 0)
						throw new NeoError("CONFLICT", OTHER_LAYER_TEXT);
					await sweep();
					await startUnit(id, {
						kind: LAYER_KIND,
						mode: "backup",
						run: id,
						name,
						uuid,
						targets,
						floorBytes,
					});
				});
			const begin = async () => {
				await start();
				return await untilHeld(id, ctx.signal);
			};
			// a repeated call finds the unit; only a start needs the old sessions out
			if (readLayerParams(dirOf(id)) && !passing(id)) return await begin();
			// said before the disks are asked for: the start of the other run may hold them in the old folder right now
			if ((await liveOf(name)).length > 0)
				throw new NeoError("CONFLICT", OTHER_LAYER_TEXT);
			// Here (and in `merge`) the old-folder disk locks come before the start lock, in `changing` with `opening` after it. Run
			// in the same instant, one of the two is told "busy" after the locks' wait; neither hangs. The other order would keep
			// the start lock for as long as a unit takes, and a change would be told "busy" instead of "on a layer".
			return await whileOldAgentsAreOut(name, begin);
		},

		"vm.layer.keep": async ({ id }) => {
			backupRun(id);
			const dir = dirOf(id);
			writeAtomic(join(dir, RENEW_FILE), randomUUID());
			const active = await the().units.active(id);
			const state = readLayerState(dir);
			if (active && (!state || state.phase === "starting"))
				throw new NeoError("CONFLICT", "The layer is not in place yet");
			const bytes = {
				overlayBytes: state?.overlayBytes ?? 0,
				freeBytes: state?.freeBytes ?? 0,
			};
			// a unit that is gone holds nothing any more, whatever it wrote last: box 1 stops reading
			if (!active || !state || state.phase === "starting")
				return { phase: "ended", cause: state?.cause ?? "stopped", ...bytes };
			return { phase: state.phase, cause: state.cause, ...bytes };
		},

		"vm.layer.end": async ({ id }, ctx: AgentContext) => {
			backupRun(id);
			writeDurable(join(dirOf(id), END_FILE), "");
			return await untilEnded(id, ctx.signal);
		},

		"vm.layer.list": async () => {
			// without units nothing can hold a layer: what is there is listed all the same
			const units = deps?.units;
			const { layers, unread } = await driver().backupLayers();
			return {
				layers: await Promise.all(
					layers.slice(0, 2000).map(async ({ id, volume, machine }) => ({
						id,
						volume,
						machine,
						held: units
							? (await units.active(id)) ||
								(await units.active(mergeUnitId(id)))
							: false,
					})),
				),
				unread: unread.slice(0, 2000),
			};
		},

		"vm.layer.merge": async ({ id, name, uuid }, ctx: AgentContext) => {
			const d = the();
			await machineOf(name, uuid);
			const unit = mergeUnitId(id);
			const mine = async (): Promise<boolean> => {
				if (!(await d.units.active(unit))) return false;
				const params = readLayerParams(dirOf(unit));
				if (params?.name !== name || params.uuid !== uuid)
					throw new NeoError("CONFLICT", OTHER_LAYER_TEXT);
				return true;
			};
			// asked again while it runs: its answer, not a second merge
			if (await mine()) return await untilEnded(unit, ctx.signal);
			const alone = async (): Promise<void> => {
				if ((await liveOf(name)).length > 0 || (await d.units.active(id)))
					throw new NeoError("CONFLICT", OTHER_LAYER_TEXT);
			};
			await alone();
			return await whileOldAgentsAreOut(name, async () => {
				await locks.hold([startKey(name)], async () => {
					if (await mine()) return;
					await alone();
					await sweep();
					rmSync(dirOf(unit), { recursive: true, force: true });
					await startUnit(unit, {
						kind: LAYER_KIND,
						mode: "merge",
						run: id,
						name,
						uuid,
						targets: [],
						floorBytes: 0,
					});
				});
				return await untilEnded(unit, ctx.signal);
			});
		},

		"vm.layer.remove": async ({ volume, remove }) => {
			const layer = overlayIdOf(volume);
			if (layer?.marker !== MARKER || !BACKUP_RUN_ID.test(layer.id))
				throw new NeoError("INVALID", "That is not the layer of a backup");
			const d = the();
			const free = async (): Promise<void> => {
				if (
					(await d.units.active(layer.id)) ||
					(await d.units.active(mergeUnitId(layer.id)))
				)
					throw new NeoError(
						"CONFLICT",
						"A backup or a merge works on this layer now",
					);
			};
			await free();
			return await locks.hold([volumeKey("neo-vms", volume)], async () => {
				await free();
				let outcome = await driver().removeBackupLayer(volume, {
					remove: false,
				});
				if (outcome === "empty" && remove) {
					// the box's rule on top of the driver's: what a snapshot or a saved state names stays too (HOLDINGS)
					const holdings = await holdingsOf(driver());
					if (holdings.vms.has(volume)) outcome = "used";
					else if (holdings.unreadable.size > 0)
						outcome = { unread: [...holdings.unreadable.keys()] };
					else
						outcome = await driver().removeBackupLayer(volume, {
							remove: true,
						});
				}
				return typeof outcome === "string"
					? { outcome, machines: [] }
					: { outcome: "unread", machines: outcome.unread.slice(0, 2000) };
			});
		},
	};

	/** A driver's words may hold a path: box 1 gets none. */
	const pathless = <A, C, R>(
		handler: (args: A, ctx: C) => Promise<R>,
	): ((args: A, ctx: C) => Promise<R>) => {
		return async (args, ctx) => {
			try {
				return await handler(args, ctx);
			} catch (error) {
				if (error instanceof NeoError)
					throw new NeoError(error.code, noPaths(error.message));
				throw error;
			}
		};
	};

	return {
		handlers: Object.fromEntries(
			Object.entries(handlers).map(([op, handler]) => [
				op,
				pathless(handler as (args: unknown, ctx: unknown) => Promise<unknown>),
			]),
		) as unknown as AgentHandlers<typeof LAYER_OPS>,

		async changing(name, work, opts = {}) {
			if (!vm) return await work();
			return await locks.hold([startKey(name)], async () => {
				const held = deps ? (await liveOf(name)).length > 0 : false;
				let layered = false;
				if (!opts.removal)
					try {
						layered = (await vm.definitions(name)).some(
							(def) =>
								def.kind !== "snapshot" &&
								onBackupLayer(parseDomainXml(def.xml).disks),
						);
					} catch (error) {
						// a machine that is not there is the driver's to refuse
						if (!(error instanceof NeoError && error.code === "NOT_FOUND"))
							throw error;
					}
				if (held || layered) throw new NeoError("CONFLICT", ON_LAYER_TEXT);
				return await work();
			});
		},
	};
}
