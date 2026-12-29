import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DockerDriver, HelperClient } from "@neo/host";
import { type AutoUpdateOutcome, type Machine, NeoError } from "@neo/shared";
import { writeAudit } from "../auth/audit.js";
import type { DockerBackupService } from "../backups/docker/service.js";
import { hostZone } from "../backups/time.js";
import type { Db } from "../db/open.js";
import type { ImageProjectService } from "../docker/image-projects/service.js";
import type { DockerServices } from "../docker/services.js";
import { createAutoUpdateRunJob } from "../jobs/kinds/autoupdate-run.js";
import { vmUpgradeStarted } from "../jobs/kinds/vm-apt-upgrade.js";
import type { JobService } from "../jobs/service.js";
import { isFinal } from "../jobs/store.js";
import { type WaitResult, waitForJob } from "../jobs/wait.js";
import type { Maintenance } from "../maintenance/wiring.js";
import type { StackService } from "../stacks/service.js";
import type { UpdatesServices } from "../updates/wiring.js";
import { backupDatabaseCopy } from "./db-copy.js";
import { watchHealth } from "./health.js";
import { createHostPipeline, createHostSettle } from "./host-pipeline.js";
import { createImageProjectPipeline } from "./image-project-pipeline.js";
import { buildInventory, looseOf } from "./inventory.js";
import { choicesOf, migrateLegacy } from "./legacy.js";
import {
	forgetLocalPins,
	pinLocalImages,
	restoreLocalPins,
} from "./local-pin.js";
import { AutoUpdateService } from "./service.js";
import { createStackPipeline, createStackSettle } from "./stack-pipeline.js";
import { AutoUpdateStore } from "./store.js";
import {
	createVmPipeline,
	createVmSettle,
	runUpgradeStarted,
	vmBlocked,
} from "./vm-pipeline.js";
import { createVmSafety, type VmSafetyDeps } from "./vm-safety.js";
import { checkVmSudo, type VmExec, vmAutoPrecondition } from "./vm-sudo.js";

export interface AutoUpdateWiringOptions {
	db: Db;
	clock: () => number;
	jobs: JobService;
	updates: UpdatesServices;
	maintenance?: Maintenance;
	/** The machines: the host run lists them and shuts them down before a reboot. */
	machines?: {
		list(): Machine[];
		/**
		 * False while the list was never read from libvirt: it is empty then because it is unknown, not because there are no
		 * machines. Absent: the list is known.
		 */
		readonly loaded?: boolean;
		power?(
			name: string,
			action: "shutdown" | "forceOff" | "start" | "resume",
			opId: string,
		): Promise<void>;
		/** Takes a machine for the time its safety snapshot is made. */
		hold?(name: string, op: "snapshot"): Promise<() => void>;
	};
	/** The VMs: the ssh account neo is enrolled with (`user`) and one command in a VM over it (`exec`). Absent: no VM sudo card. */
	vm?: {
		user(machineId: string): string | null;
		exec: VmExec["exec"];
		/** The libvirt side of the safety snapshot; with it (and `machines.power`) a VM item can be set to `auto`. */
		safety?: {
			driver: VmSafetyDeps["driver"];
			/** VM backups, for the machines that cannot have a snapshot. Absent: no fallback. */
			backups?: VmSafetyDeps["backups"];
			/** neo's data key; the UEFI and TPM state is copied only with it. */
			dataKey: Buffer | null;
			/** Where the saved definitions and sealed firmware of the runs go (default: beside the database file). */
			stateDir?: string;
		};
	};
	/** The root helper: the host run asks for the bundle (`autoupdate.bundle.*`). */
	helper: Pick<HelperClient, "call">;
	/** Whether neo's own update is running (the host run does not start meanwhile). */
	neoUpdateRunning?: () => Promise<boolean>;
	/** The state lock is configured: the host run never reboots by itself (the owner unlocks after a reboot). Absent: as before. */
	stateLocked?: () => boolean;
	/** `stateLocked`, read from the source right now (right before a reboot by the host run). Absent: `stateLocked` decides. */
	stateLockedFresh?: () => Promise<boolean>;
	/** False: not yet (the catch-up gate after neo started). Absent: the schedule runs as soon as an item is due. */
	gate?: () => boolean;
	/** Where the copies of neo's database go (default: `auto-update/db` beside the database file). */
	dbCopyDir?: string;
	stacks?: StackService;
	docker?: {
		driver: Pick<
			DockerDriver,
			"containers" | "images" | "tagImage" | "removeImageTag"
		>;
		services: Pick<DockerServices, "updates" | "images">;
	};
	dockerBackups?: DockerBackupService;
	imageProjects?: ImageProjectService;
	/** The host's time zone (tests). */
	zone?: () => string;
	onError: (what: string, error: unknown) => void;
}

/** Digits only, and only on the mock host: the e2e tests shorten the tick and the health watch with these. */
export function testMs(name: string): number | undefined {
	if (process.env.NEO_HOST !== "mock") return undefined;
	const value = process.env[name] ?? "";
	return /^\d{1,7}$/.test(value) ? Number(value) : undefined;
}

const WATCH_MS = 5 * 60_000;
const BACKUP_JOBS = [
	"volume.backup",
	"volume.restore",
	"dump.restore",
	"files.restore",
	"backup.maintain",
];
/** Jobs that a reboot would cut off in the middle (the reboot waits for them: the owner reboots when they are over). */
const REBOOT_BLOCKING_JOBS = new Set([
	"volume.backup",
	"volume.restore",
	"dump.restore",
	"folder.backup",
	"folder.restore",
	"server.backup",
	"server.restore",
	"files.restore",
	"neo.backup",
	"neo.restore",
	"backup.maintain",
	"vm.backup",
	"vm.backup.folder",
	"vm.export.remove",
	"vm.backup.prune",
	"vm.backup.verify",
	"vm.restore",
	"image.build",
	"image.pull",
	"image.update",
	"stack.deploy",
	"stack.action",
	"stack.delete",
	"stack.data-move",
	"stack.data-delete",
	"machine.create",
	"machine.disk-move",
	"docker.images-move",
	"disk.export",
	"image.from-disk",
	"maintenance.vm.upgrade",
]);

/**
 * Cancels the job when it still runs and waits until it is over. A backup job is a runner job: cancelling returns when its
 * unit has stopped, and the job then has undone what it did (or tried to).
 */
async function endJob(
	jobs: Pick<JobService, "get" | "cancel" | "watch">,
	jobId: string,
	timeoutMs: number,
): Promise<WaitResult> {
	const job = jobs.get(jobId);
	if (!job) return "failed";
	if (!isFinal(job.state)) {
		try {
			await jobs.cancel(jobId);
		} catch {
			// it ended meanwhile (CONFLICT), or it cannot be cancelled: the wait below tells how it ended
		}
	}
	return waitForJob(jobs, jobId, { timeoutMs });
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => {
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});

/** Turns the automatic security updates off and waits for the run that does it; throws when it did not work. */
async function turnSecurityOff(
	apt: Pick<UpdatesServices["apt"], "setSecurityUpdates" | "run">,
): Promise<void> {
	const started = await apt.setSecurityUpdates(null, false);
	for (let i = 0; i < 90; i++) {
		const run = await apt.run(started.id);
		if (run.state === "succeeded") return;
		if (run.state !== "running")
			throw new Error(run.summary || "Turning the security updates off failed");
		await new Promise((resolve) => setTimeout(resolve, 2000));
	}
	throw new Error("Turning the security updates off did not finish in time");
}

const HOST_STOP_POLL_MS = 2000;

/** The pipeline of the host (spec 3.5), with what it needs from the rest of neo. */
export function registerHost(
	o: AutoUpdateWiringOptions,
	store: AutoUpdateStore,
	service: AutoUpdateService,
): void {
	const { apt } = o.updates;
	const machines = o.machines;
	/** Powers these machines one by one; answers the ones that worked (none without the machine service). */
	const powerAll = async (
		names: string[],
		action: "start" | "resume",
	): Promise<string[]> => {
		const power = machines?.power;
		if (!power) return [];
		const done: string[] = [];
		for (const name of names)
			try {
				await power.call(machines, name, action, randomUUID());
				done.push(name);
			} catch (error) {
				o.onError(
					`${action === "start" ? "starting" : "resuming"} ${name} again after a reboot that did not happen`,
					error,
				);
			}
		return done;
	};
	const live = (): Machine[] =>
		(machines?.list() ?? []).filter(
			(m) => m.state === "running" || m.state === "paused",
		);
	// The copy of neo's database goes beside the database file (`/var/lib/neo/auto-update/db`); an in-memory database
	// (tests, the mock host) gets a temporary folder.
	const dbCopyDir = () => {
		if (o.dbCopyDir) return o.dbCopyDir;
		const file = o.db.$client.name;
		return file && file !== ":memory:"
			? join(dirname(file), "auto-update", "db")
			: join(tmpdir(), `neo-auto-update-${process.pid}`, "db");
	};
	service.registerPipeline(
		"host",
		createHostPipeline({
			apt,
			helper: o.helper,
			backupDb: (runId) => backupDatabaseCopy(o.db.$client, dbCopyDir(), runId),
			priorBundles: () => {
				const host = store.items().find((i) => i.kind === "host");
				return host
					? store
							.runs({ itemId: host.id, limit: 50 })
							.filter((r) => r.safety?.kind === "host-bundle")
							.map((r) => r.id)
					: [];
			},
			machines: {
				running: () => live().map((m) => m.name),
				power: async (name, action) => {
					if (!machines?.power) return;
					await machines.power(name, action, randomUUID());
				},
			},
			rebootBlocker: async () => {
				if (apt.busy()) return "An apt run is going";
				if (await o.neoUpdateRunning?.()) return "neod is being updated";
				const active = o.jobs
					?.list({ active: true })
					.find((j) => REBOOT_BLOCKING_JOBS.has(j.kind));
				return active
					? `A job is running (${active.kind}); a reboot would cut it off`
					: null;
			},
			waitStopped: async (name, timeoutMs, signal) => {
				const deadline = Date.now() + timeoutMs;
				while (!signal.aborted && Date.now() < deadline) {
					if (!live().some((m) => m.name === name)) return true;
					await sleep(HOST_STOP_POLL_MS, signal);
				}
				return !live().some((m) => m.name === name);
			},
			sleep,
			reboot: () => apt.reboot(),
			bootId: () => apt.bootId(),
			kernelRelease: () => apt.kernelRelease(),
			kernelHold: () => apt.kernelHold(),
			rebootRequired: () => apt.rebootRequired(),
			...(o.stateLocked ? { stateLocked: o.stateLocked } : {}),
			...(o.stateLockedFresh ? { stateLockedFresh: o.stateLockedFresh } : {}),
			audit: (action, target) =>
				writeAudit(o.db, o.clock(), { actor: "autoupdate", action, target }),
		}),
		{
			blocked: async () => {
				if (apt.busy()) return "An apt run is going";
				if (await o.neoUpdateRunning?.()) return "neod is being updated";
				return null;
			},
			settleOpenRun: createHostSettle({
				machineState: (name) =>
					machines?.list().find((m) => m.name === name)?.state ?? null,
				startMachines: (names) => powerAll(names, "start"),
				resumeMachines: (names) => powerAll(names, "resume"),
				bootedAt: () => apt.bootedAt(),
				bootId: () => apt.bootId(),
				kernelRelease: () => apt.kernelRelease(),
				setSteps: (runId, steps) => store.updateRun(runId, { steps }),
				clock: o.clock,
			}),
		},
	);
}

/** The pipeline of the Debian VMs (spec 3.4), with what it needs from the rest of neo. Registered only when it can work. */
export function registerVm(
	o: AutoUpdateWiringOptions,
	store: AutoUpdateStore,
	service: AutoUpdateService,
): void {
	const vm = o.vm;
	const machines = o.machines;
	const safetyOptions = vm?.safety;
	if (!vm || !safetyOptions || !machines?.power || !o.maintenance) return;
	const power = machines.power.bind(machines);
	const collector = o.maintenance.vmCollector;
	const stateDir =
		safetyOptions.stateDir ??
		(() => {
			const file = o.db.$client.name;
			return file && file !== ":memory:"
				? dirname(file)
				: join(tmpdir(), `neo-auto-update-${process.pid}`);
		})();
	const safety = createVmSafety({
		driver: safetyOptions.driver,
		machines: {
			list: () => machines.list(),
			power,
			...(machines.hold ? { hold: machines.hold.bind(machines) } : {}),
		},
		helper: o.helper,
		backups: safetyOptions.backups ?? {
			hasTarget: () => false,
			runBeforeUpdate: async () => {
				throw new Error("VM backups are not enabled on this host");
			},
			restoreOver: async () => {
				throw new Error("VM backups are not enabled on this host");
			},
		},
		dataKey: safetyOptions.dataKey,
		stateDir,
		wait: (jobId, timeoutMs, signal) =>
			waitForJob(o.jobs, jobId, { timeoutMs, signal }),
		sleep,
	});
	const machineOfItem = (itemId: string): Machine | null => {
		const item = store.item(itemId);
		return item
			? (machines.list().find((m) => m.id === item.ref) ?? null)
			: null;
	};
	service.registerPipeline(
		"vm",
		createVmPipeline({
			machines: () => machines.list(),
			safety,
			// the e2e tests shorten the poll of the boot (mock host only)
			pollMs: testMs("NEO_TEST_AUTOUPDATE_VM_POLL_MS"),
			exec: (name, argv, opts) => vm.exec(name, argv, opts),
			collect: (id) => collector.collect(id),
			startUpgrade: async (machineId) => {
				const job = await o.jobs.start("maintenance.vm.upgrade", {
					machineId,
					noPassword: true,
				});
				return { jobId: job.id };
			},
			wait: (jobId, timeoutMs, signal) =>
				waitForJob(o.jobs, jobId, { timeoutMs, signal }),
			endJob: (jobId, timeoutMs) => endJob(o.jobs, jobId, timeoutMs),
			jobMessage: (jobId) => o.jobs.get(jobId)?.message ?? "",
			upgradeStarted: (jobId) => {
				const steps = o.jobs.get(jobId)?.steps;
				return steps ? vmUpgradeStarted(steps) : "unknown";
			},
			sleep,
			now: o.clock,
			mergedLater: (runId) => store.mergedLater(runId),
			runOf: (runId) => {
				const run = store.run(runId);
				return run ? { outcome: run.outcome, safety: run.safety } : null;
			},
		}),
		{
			autoPrecondition: vmAutoPrecondition,
			blocked: vmBlocked({
				machine: (item) => {
					const m = machines.list().find((x) => x.id === item.ref);
					return m ? { name: m.name, busy: m.busy?.op ?? null } : null;
				},
				activeJobs: () => o.jobs.list({ active: true }),
			}),
			settleOpenRun: createVmSettle({
				now: o.clock,
				upgradeStarted: (run) =>
					runUpgradeStarted(run, (jobId) => o.jobs.get(jobId)?.steps ?? null),
				loaded: () => machines.loaded !== false,
				machineOf: machineOfItem,
				safety,
			}),
		},
	);
}

export function createAutoUpdate(
	o: AutoUpdateWiringOptions,
): AutoUpdateService {
	const store = new AutoUpdateStore(o.db, o.clock);
	// read before the server answers: the move of the old settings runs later and leaves what was chosen since
	const atStart = choicesOf({ db: o.db, store });
	let service!: AutoUpdateService;
	const machines = () => o.machines?.list() ?? [];
	// libvirt not read yet: the VMs are unknown, so no VM item is removed (and no VM run is settled as "gone")
	const machinesKnown = () => o.machines?.loaded !== false;
	const tickMs = testMs("NEO_TEST_AUTOUPDATE_TICK_MS");
	service = new AutoUpdateService({
		store,
		jobs: o.jobs,
		clock: o.clock,
		zone: o.zone ?? hostZone,
		...(o.stateLocked ? { stateLocked: o.stateLocked } : {}),
		kernelHeld: () => o.updates.apt.kernelHold() !== null,
		...(o.gate ? { gate: o.gate } : {}),
		inventory: () =>
			buildInventory({
				stacks: async () => (await o.stacks?.list()) ?? [],
				machines: () => (o.maintenance ? machines() : []),
				// The machine itself decides, not its state: a VM that is off, has no lease yet or is booting keeps its item (with the
				// settings and the history); it goes only when the VM is deleted, not enrolled any more, or a Windows guest.
				isDebianEnrolled: (m) =>
					o.maintenance?.vmCollector.enrolled(m) ?? false,
				looseContainers: async () =>
					o.docker
						? looseOf(
								await o.docker.driver.containers({ all: true }),
								new Set((await o.stacks?.list())?.map((s) => s.name) ?? []),
							)
						: [],
				imageStatus: (ref) => o.docker?.services.updates.status(ref) ?? null,
				...(o.imageProjects
					? {
							imageProjects: async () =>
								(await o.imageProjects?.list())?.map((p) => ({
									id: p.id,
									name: p.name,
								})) ?? [],
						}
					: {}),
				hostWaiting: () => o.updates.apt.waiting(),
				vmWaiting: (id) => {
					const m = machines().find((x) => x.id === id);
					// a VM that is off (or has no address) has no list now: unknown, not "no updates"
					return m && o.maintenance?.vmCollector.coverage(m).covered
						? o.maintenance.vmCollector.view(m).updates.length
						: null;
				},
			}),
		unknownKinds: () => (machinesKnown() ? [] : ["vm"]),
		audit: (actor, action, target) =>
			writeAudit(o.db, o.clock(), {
				...(actor ? { actor } : {}),
				action,
				target,
			}),
		onError: o.onError,
		...(o.vm
			? {
					vm: {
						user: (ref: string) => o.vm?.user(ref) ?? null,
						check: async (ref: string) => {
							const m = machines().find((x) => x.id === ref);
							if (!m) throw new NeoError("NOT_FOUND", "No such machine");
							return checkVmSudo(
								{
									exec: (n, argv) =>
										(o.vm as NonNullable<typeof o.vm>).exec(n, argv),
								},
								m,
							);
						},
					},
				}
			: {}),
		legacy: () =>
			migrateLegacy(
				{
					db: o.db,
					store,
					clock: o.clock,
					// no stack service (Docker is off at this start): the old per-stack modes are moved at a start that has it
					stacks: async () => (o.stacks ? await o.stacks.list() : null),
					securityEnabled: async () =>
						(await o.updates.apt.status()).securityUpdates.enabled,
					hostAutoSupported: () => service.hasPipeline("host"),
					turnSecurityOff: () => turnSecurityOff(o.updates.apt),
					audit: (action, target) =>
						writeAudit(o.db, o.clock(), {
							actor: "autoupdate",
							action,
							target,
						}),
				},
				atStart,
			),
		...(tickMs !== undefined ? { tickMs } : {}),
	});
	o.jobs.register(
		createAutoUpdateRunJob(() => ({
			service,
			itemName: (id) => store.item(id)?.name ?? null,
			audit: (action, target, runId) =>
				writeAudit(o.db, o.clock(), {
					actor: "autoupdate",
					action,
					target,
					detail: { runId },
				}),
		})) as never,
	);

	const { stacks, docker } = o;
	if (stacks && docker) {
		const backups = o.dockerBackups;
		const watchMs = testMs("NEO_TEST_AUTOUPDATE_WATCH_MS") ?? WATCH_MS;
		service.registerPipeline(
			"stack",
			createStackPipeline({
				stacks: {
					async find(id) {
						const row = stacks.store.byId(id);
						if (!row) return null;
						const view = (await stacks.list()).find((s) => s.id === id);
						return {
							name: row.name,
							images: view?.images ?? [],
							git: row.source.kind === "git",
							deployedRev: row.deployedRev,
							stopped: view?.state === "stopped",
						};
					},
					deployImageUpdate: (name) => stacks.deployImageUpdate(name),
					rollback: (name, rev) =>
						stacks.rollback({ name, rev, opId: randomUUID() }),
					action: (name, action) =>
						stacks.action({ name, action, opId: randomUUID() }, "automation"),
					revision: (name, rev) => stacks.revision(name, rev),
				},
				images: {
					check: (ref) => docker.services.updates.check(ref),
					pull: (ref) =>
						docker.services.images.update({
							ref,
							redeploy: false,
							opId: randomUUID(),
						}),
				},
				backups: backups ?? {
					ready: () => ({
						ok: false,
						reason: "Docker backups are not enabled on this host",
					}),
					mountsOf: async () => [],
					backupBeforeUpdate: async () => {
						throw new Error("Docker backups are not enabled on this host");
					},
					restore: async () => {
						throw new Error("Docker backups are not enabled on this host");
					},
					forgetPreUpdate: async () => 0,
				},
				wait: (jobId, timeoutMs, signal) =>
					waitForJob(o.jobs, jobId, { timeoutMs, signal }),
				jobResult: (jobId) => o.jobs.get(jobId)?.result ?? null,
				endJob: (jobId, timeoutMs) => endJob(o.jobs, jobId, timeoutMs),
				localImages: {
					pin: (name, refs, runId) =>
						pinLocalImages(
							{
								containers: () =>
									docker.driver.containers({ project: name, all: false }),
								images: () => docker.driver.images(),
								tagImage: (source, target) =>
									docker.driver.tagImage(source, target),
								removeImageTag: (ref) => docker.driver.removeImageTag(ref),
							},
							name,
							refs,
							runId,
						),
					restore: (pins) => restoreLocalPins(docker.driver, pins),
					forget: (pins) => forgetLocalPins(docker.driver, pins),
				},
				oneShotServices: async (project) => [
					...new Set(
						(await docker.driver.containers({ project, all: true }))
							.filter(
								(c) =>
									(c.state === "exited" || c.state === "dead") &&
									c.exitCode === 0 &&
									c.service !== null,
							)
							.map((c) => c.service as string),
					),
				],
				watch: (project, signal, oneShot) =>
					watchHealth(
						{
							containers: (p) =>
								docker.driver.containers({ project: p, all: true }),
							sleep,
							now: o.clock,
						},
						project,
						{
							durationMs: watchMs,
							pollMs: Math.min(10_000, Math.max(100, Math.floor(watchMs / 5))),
							signal,
							...(oneShot ? { oneShot } : {}),
						},
					),
				priorSafety: (itemId) =>
					store
						.runs({ itemId, limit: 50 })
						.filter((r) => r.outcome !== null)
						.map((r) => ({
							runId: r.id,
							outcome: r.outcome as AutoUpdateOutcome,
							safety: r.safety ?? null,
						})),
			}),
			{
				blocked: async (item) => {
					if (stacks.busyByName().has(item.name))
						return `${item.name} is busy with another operation`;
					const backing = o.jobs
						.list({ active: true })
						.some(
							(j) =>
								BACKUP_JOBS.includes(j.kind) &&
								(j.kind === "backup.maintain" || j.target === item.name),
						);
					return backing
						? `${item.name} has a backup or restore running`
						: null;
				},
				// neo stopped in the middle of an update: the backup job may have left the stack stopped
				settleOpenRun: createStackSettle({
					stackName: (itemId) => store.item(itemId)?.name ?? null,
					endJob: (jobId, timeoutMs) => endJob(o.jobs, jobId, timeoutMs),
					start: async (name) => {
						const { jobId } = await stacks.action(
							{ name, action: "start", opId: randomUUID() },
							"automation",
						);
						const state = await waitForJob(o.jobs, jobId, {
							timeoutMs: 10 * 60_000,
						});
						if (state !== "succeeded") throw new Error(`the start ${state}`);
					},
					defer: (work) => {
						work.catch((error) =>
							o.onError("settling an interrupted stack update failed", error),
						);
					},
					onError: o.onError,
				}),
			},
		);
	}
	registerHost(o, store, service);
	registerVm(o, store, service);
	const { imageProjects } = o;
	if (imageProjects && docker)
		service.registerPipeline(
			"image-project",
			createImageProjectPipeline({
				find: async (id) => {
					const p = (await imageProjects.list()).find((x) => x.id === id);
					return p ? { name: p.name, baseRef: p.baseImage?.ref ?? null } : null;
				},
				images: {
					check: (ref) => docker.services.updates.check(ref),
					pull: (ref) =>
						docker.services.images.update({
							ref,
							redeploy: false,
							opId: randomUUID(),
						}),
				},
				wait: (jobId, timeoutMs, signal) =>
					waitForJob(o.jobs, jobId, { timeoutMs, signal }),
				build: async (name) => {
					const b = await imageProjects.build(name);
					return { id: b.id, number: b.number };
				},
				buildState: async (name, buildId) => {
					const b = (await imageProjects.builds(name)).find(
						(x) => x.id === buildId,
					);
					return b
						? { state: b.state, error: b.error, number: b.number }
						: null;
				},
				sleep,
				now: o.clock,
			}),
		);
	return service;
}
