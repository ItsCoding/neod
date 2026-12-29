import type { HostDrivers } from "@neo/host";
import type { AttentionItem, BoxId } from "@neo/shared";
import type { BackupService } from "../backups/engine.js";
import type { BoxService } from "../boxes/service.js";
import type { Db } from "../db/open.js";
import {
	createMachineMoveBackJob,
	createMachineMoveJob,
	type MoveJobDeps,
} from "../jobs/kinds/machine-move.js";
import type { JobImpl, JobService } from "../jobs/service.js";
import type { FirstStarts } from "./first-start.js";
import { MoveRecovery, watchOf } from "./move-recovery.js";
import { readMoveSpeed, writeMoveSpeed } from "./move-speed.js";
import { envFor, type MoveStartDeps } from "./move-start.js";
import type { MachineService } from "./service.js";

// The parts of moving a machine that need the whole server: the two job kinds, the start deps the router uses, and the recovery of a move
// whose job is gone.

export interface MovesOptions {
	db: Db;
	clock: () => number;
	host: Pick<HostDrivers, "vm" | "helper">;
	machines: MachineService;
	jobs: JobService;
	boxes?: Pick<BoxService, "list">;
	backups?: Pick<
		BackupService,
		"whyNotBackedUp" | "runForMove" | "hasOpenFirmware"
	>;
	firstStarts?: Pick<FirstStarts, "arrived"> | undefined;
	log(line: string): void;
}

export interface Moves {
	deps: MoveStartDeps;
	recovery: MoveRecovery;
	attention(): AttentionItem[];
}

export function createMoves(o: MovesOptions): Moves {
	const info = (id: BoxId) => {
		const view = o.boxes?.list().find((b) => b.id === id);
		if (!view)
			return id === "local"
				? { name: "this server", online: true, release: null }
				: null;
		return {
			name: view.name,
			online: view.link === "online",
			release: view.release ?? null,
		};
	};
	const boxLabel = (id: BoxId) => info(id)?.name ?? "a box";
	const jobDeps: MoveJobDeps = {
		originals: o.machines.originals,
		relist: () => o.machines.refresh(),
		backup: async (name) => {
			if (!o.backups)
				throw new Error("Backups of machines are not switched on");
			return o.backups.runForMove(name);
		},
		waitJob: async (id) => {
			await o.jobs.ended(id);
			const view = o.jobs.get(id);
			return { state: view?.state ?? "unknown", message: view?.message ?? "" };
		},
		cancelJob: (id) => o.jobs.cancel(id),
		roomOn: async (box) => (await o.machines.capacity(box)).pool.availableBytes,
		boxLabel,
		arrived: async ({ uuid, name }, box) =>
			o.firstStarts?.arrived(uuid, name, box),
		rememberSpeed: (from, to, bytesPerSecond) =>
			writeMoveSpeed(o.db, from, to, bytesPerSecond, o.clock()),
	};
	o.jobs.register(createMachineMoveJob(() => jobDeps) as JobImpl<unknown>);
	o.jobs.register(createMachineMoveBackJob(() => jobDeps) as JobImpl<unknown>);

	const deps: MoveStartDeps = {
		machines: o.machines,
		jobs: o.jobs,
		vm: o.host.vm,
		helper: o.host.helper,
		boxLabel,
		log: o.log,
		box: info,
		jobOn: (name) =>
			o.jobs.list({ active: true }).find((j) => j.target === name)?.kind ??
			null,
		speed: (from, to) => readMoveSpeed(o.db, from, to),
		restoreOpen: (uuid) => o.backups?.hasOpenFirmware(uuid) ?? false,
		backupBlocked: async (uuid) =>
			o.backups
				? o.backups.whyNotBackedUp(uuid)
				: "Backups of machines are not switched on",
	};
	const recovery = new MoveRecovery({
		originals: o.machines.originals,
		activeJobs: () => o.jobs.list({ active: true }).map((j) => j.id),
		hold: (name) => o.machines.hold(name, "move"),
		relist: () => o.machines.refresh(),
		env: (row) => envFor(deps, row),
		watch: watchOf(o.host.vm),
		log: o.log,
		stateOf: (name) =>
			o.machines.list().find((m) => m.name === name)?.state ?? null,
		offline: (box) => box !== "local" && !info(box)?.online,
		awayMs: (box) => {
			const view = o.boxes?.list().find((b) => b.id === box);
			return view && view.link !== "online" ? o.clock() - view.since : null;
		},
		// the driver's own list: every box apart (the machine service keeps one entry per name)
		machinesAll: () => o.host.vm.list(),
		label: boxLabel,
	});
	deps.stuck = (uuid) => recovery.isStuck(uuid);
	deps.lookAgain = () => void recovery.sweep();
	return { deps, recovery, attention: () => recovery.attention() };
}
