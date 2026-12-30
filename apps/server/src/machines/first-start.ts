import { randomUUID } from "node:crypto";
import { vmOn } from "@neo/host";
import {
	type AttentionItem,
	BoxId,
	type FirstStart,
	type JobView,
	type Machine,
	type MachinesEvent,
	MachineUuid,
	NeoError,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { machineFirstStart } from "../db/schema.js";
import {
	identityCommands,
	NO_SYSTEMD,
	ownIdentityRequest,
	type Probed,
	probeRequest,
	readProbe,
	WINDOWS_REASON,
} from "../images/identity.js";
import { identitySeed, quietSeed } from "../images/seed.js";
import {
	dropSeed,
	putSeed,
	seedImage,
	seedName,
	seedOf,
} from "../images/seed-volumes.js";
import { RestoredFirstStart } from "../jobs/kinds/vm-restore.js";
import type { MachineService } from "./service.js";

// Follows the first start of the machines that neod set up (`images/seed.ts`).
//
// A new system reads its user from a CD that holds the hash of a password. As soon as the machine cannot need it any more, the quiet CD takes
// its place and it is deleted: when cloud-init says it is done, when the machine has run for a while, or when it is off after a run. Only
// time in which neod saw the machine running counts, so a CD is never taken from one that was paused or not seen. The owner can end it at
// any time, and a machine that never stays on ends it by itself after a number of starts.
//
// A copy gets its own name, machine ID and host keys from cloud-init, else from neod's script through the guest agent, else the owner is told
// what to run. neod never opens a machine's disk for it. Nothing here ever keeps a machine from working.

/** In the drive this long while the machine runs, the CD was read. */
const READ_MS = 15 * 60_000;
/** A run this long is enough when the machine is off again. */
const SHORT_RUN_MS = 2 * 60_000;
/** A machine that went off that often before it was on for `SHORT_RUN_MS` will not get further with its CD either. */
const MAX_RUNS = 10;
const DAY_MS = 24 * 3_600_000;
/** A CD whose machine is on no list is left alone this long: its machine may be being made. */
const ORPHAN_MS = 3_600_000;
/** How long the restart neod asked for may take before a machine ID that is still empty means that nothing fills it. */
const RESTART_MS = 3 * 60_000;
const TICK_MS = 30_000;
const SWEEP_MS = 3_600_000;

const JobMachine = z.object({ uuid: MachineUuid, box: BoxId.optional() });
const RestoreResult = z.object({ firstStart: RestoredFirstStart });
const OFF = new Set(["stopped", "crashed"]);

export type FirstStartRow = typeof machineFirstStart.$inferSelect;

export interface FirstStartDeps {
	db: Db;
	clock: () => number;
	machines: Pick<
		MachineService,
		| "list"
		| "listed"
		| "driver"
		| "run"
		| "events"
		| "loaded"
		| "isReserved"
		| "originals"
		| "record"
	>;
	/** The boxes besides this server. */
	boxes?: () => readonly BoxId[];
	/** Whether a job is making, restoring or moving a machine now (its CDs are then not looked at). */
	working?: () => boolean;
	onError?: (what: string, error: unknown) => void;
}

const NO_SYSTEMD_REASON =
	"There is no systemd in it, which would make it a new machine ID, so neod changed nothing";
const IN_USE_REASON =
	"cloud-init in it did not do it, and neod could ask only after its first start. It may be in use by now, so neod changed nothing";

/** The guest agent runs, and does not let anybody run a command (the default of RHEL and its relatives). */
const forbidden = (error: unknown): boolean =>
	error instanceof NeoError &&
	/could not run guest-exec|refused the command/.test(error.message);

export class FirstStarts {
	/** When a machine was last seen running, by its UUID; not there while it is paused, off or away. */
	private readonly seenRunning = new Map<string, number>();
	private readonly states = new Map<string, string>();
	private readonly looking = new Map<string, Promise<void>>();
	/** Machines whose drive was found right since they last changed. */
	private readonly fitted = new Map<string, string>();
	private swept = false;
	private timers: ReturnType<typeof setInterval>[] = [];
	private readonly onChange = (event: MachinesEvent) => {
		if (event.kind !== "upsert") return;
		const { machine } = event;
		// new numbers of a machine are an event too: only a start or a stop is worth a look at once
		if (this.states.get(machine.id) === machine.state) return;
		this.states.set(machine.id, machine.state);
		if (this.row(machine.id)) void this.look(machine);
	};

	constructor(private readonly d: FirstStartDeps) {}

	start(): void {
		this.d.machines.events.on("change", this.onChange);
		this.timers = [
			setInterval(() => void this.tick(), TICK_MS),
			setInterval(() => void this.sweep(), SWEEP_MS),
		];
		for (const timer of this.timers) timer.unref?.();
		void this.tick();
	}

	stop(): void {
		this.d.machines.events.off("change", this.onChange);
		for (const timer of this.timers) clearInterval(timer);
		this.timers = [];
	}

	row(uuid: string): FirstStartRow | undefined {
		return this.d.db
			.select()
			.from(machineFirstStart)
			.where(eq(machineFirstStart.machineUuid, uuid))
			.get();
	}

	/** Written down before the machine is made, so that a restart of neod in between knows of its CDs. */
	expect(
		row: Pick<FirstStartRow, "machineUuid" | "box" | "kind" | "way"> &
			Partial<
				Pick<
					FirstStartRow,
					"source" | "user" | "instance" | "state" | "reason" | "cdMissing"
				>
			>,
	): void {
		const now = this.d.clock();
		const values = {
			state: "waiting" as const,
			source: null,
			user: null,
			reason: null,
			instance: row.machineUuid,
			ranMs: 0,
			runs: 0,
			restartedAt: null,
			cdMissing: false,
			...row,
			createdAt: now,
			givenAt: null,
			doneAt: row.state && row.state !== "waiting" ? now : null,
		};
		this.d.db
			.insert(machineFirstStart)
			.values(values)
			.onConflictDoUpdate({
				target: machineFirstStart.machineUuid,
				set: values,
			})
			.run();
	}

	/** A job that makes a machine has ended: one that did not make it takes back what was written down, and what may lie about. */
	afterJob(
		view: Pick<JobView, "kind" | "state" | "result">,
		params: unknown,
	): void {
		const job = JobMachine.safeParse(params);
		if (!job.success) return;
		if (view.kind === "vm.restore") this.restored(view, job.data);
		if (view.kind !== "machine.create" || !this.row(job.data.uuid)) return;
		const { uuid: id, box = "local" } = job.data;
		const machine = this.d.machines.list().find((m) => m.id === id);
		if (view.state !== "succeeded" && !machine) void this.gone({ id, box });
		else void this.tick();
	}

	/** A restore over a machine changes nothing here; a new machine is written down with what the job did for it. */
	private restored(
		view: Pick<JobView, "state" | "result">,
		{ uuid, box = "local" }: z.infer<typeof JobMachine>,
	): void {
		const made = RestoreResult.safeParse(view.result);
		if (view.state !== "succeeded" || !made.success) return;
		const { own, instance, source, windows, cd } = made.data.firstStart;
		this.expect({
			machineUuid: uuid,
			box,
			kind: "identity",
			instance,
			source,
			cdMissing: !cd,
			...(!own
				? { way: "cloud-init", state: "confirmed" }
				: windows
					? { way: "by-hand", state: "by-hand", reason: WINDOWS_REASON }
					: { way: "agent" }),
		});
		void this.tick();
	}

	/** The machine was not made after all. */
	unexpect(uuid: string): void {
		this.d.db
			.delete(machineFirstStart)
			.where(eq(machineFirstStart.machineUuid, uuid))
			.run();
		this.seenRunning.delete(uuid);
		this.states.delete(uuid);
		this.fitted.delete(uuid);
	}

	view(machine: Pick<Machine, "id" | "name" | "os">): FirstStart | null {
		const row = this.row(machine.id);
		if (!row) return null;
		const byHand =
			row.kind === "identity" &&
			(row.state === "by-hand" || row.state === "failed");
		return {
			kind: row.kind,
			way: row.way,
			state: row.state,
			source: row.source,
			user: row.user,
			givenAt: row.givenAt,
			doneAt: row.doneAt,
			reason: row.reason,
			commands: byHand ? identityCommands(machine.name, machine.os.family) : [],
		};
	}

	/**
	 * The owner ends it: the commands were run, or are not wanted; or the machine does not get past its first start. The CD with the hash is
	 * taken out and deleted before that is written down. Not a copy that is waiting: cloud-init would read its CD all the same at the next
	 * start, and a quiet CD does not help, as a new instance id alone makes new host keys.
	 */
	async done(
		machine: Pick<Machine, "id" | "name" | "box" | "offline">,
	): Promise<void> {
		await this.looking.get(machine.id);
		const row = this.row(machine.id);
		if (!row || row.state === "given" || row.state === "confirmed")
			throw new NeoError(
				"CONFLICT",
				"There is nothing left to do for the first start of this machine",
			);
		if (row.kind === "identity" && row.state === "waiting")
			throw new NeoError(
				"CONFLICT",
				`${machine.name} is still to get its own name and host keys. That ends by itself, at the latest when the machine has run for 15 minutes`,
			);
		if (row.state !== "waiting") {
			this.set(machine.id, {
				state: "confirmed",
				way: "by-hand",
				reason: null,
			});
			return;
		}
		try {
			await this.takeOut(machine, row);
		} catch (error) {
			if (!(error instanceof NeoError)) throw error;
			throw new NeoError(
				error.code,
				`The CD of the first start could not be taken out of ${machine.name} (${error.message}). ${
					machine.offline
						? "Try again when its box is back"
						: "Shut the machine down, and try again"
				}`,
			);
		}
		this.set(machine.id, { state: "given", way: "by-hand" });
		this.d.machines.record(
			machine.name,
			"info",
			"neo",
			"The first start was ended by the owner; its CD is deleted",
		);
	}

	/**
	 * Refuses to copy or keep a machine whose first set-up is not over, once it was tried to end it: a snapshot would hold on to the CD with
	 * the password's hash, and a copy would be one of a system that has no user yet.
	 */
	async assertSettled(name: string, what: string): Promise<void> {
		// read from its box: the list may be a moment behind a machine that was just made
		const machine = await this.d.machines.listed(name);
		const waiting = () => {
			const row = machine && this.row(machine.id);
			return row?.kind === "first" && row.state === "waiting";
		};
		if (!machine || !waiting()) return;
		await this.look(machine, true);
		if (waiting())
			throw new NeoError(
				"CONFLICT",
				`${name} is still at its first start, so ${what} has to wait: start it, and try again when it has run for 15 minutes, or end the first start on its page`,
			);
	}

	/** A machine was deleted: its CDs go with it. What cannot be deleted now is left to the sweep. */
	async gone(machine: Pick<Machine, "id" | "box">): Promise<void> {
		this.unexpect(machine.id);
		const vm = vmOn(this.d.machines.driver, machine.box);
		for (const first of [true, false])
			await dropSeed(vm, seedName(machine.id, first)).catch((error) =>
				this.d.onError?.("a first-start CD was not deleted", error),
			);
	}

	/**
	 * A machine came to another box with nothing in its drives: its quiet CD is made there and put in, before it starts. Without it some
	 * systems take themselves for new ones and make new host keys.
	 */
	async arrived(uuid: string, name: string, box: BoxId): Promise<void> {
		const row = this.row(uuid);
		if (!row) return;
		await this.fit(box, row, name, (put) => put());
		this.set(uuid, { box, cdMissing: false });
	}

	attention(): AttentionItem[] {
		const now = this.d.clock();
		const machines = new Map(this.d.machines.list().map((m) => [m.id, m]));
		return this.d.db
			.select()
			.from(machineFirstStart)
			.all()
			.flatMap((row) => {
				const machine = machines.get(row.machineUuid);
				if (
					!machine ||
					row.kind !== "first" ||
					row.state !== "waiting" ||
					now - (row.givenAt ?? row.createdAt) < DAY_MS
				)
					return [];
				return [
					{
						id: `first-start:${row.machineUuid}`,
						level: "warn" as const,
						title: row.givenAt
							? `The first set-up is still in the CD drive of ${machine.name}`
							: `${machine.name} has not had its first start`,
						detail: `Its CD may hold the hash of the password you gave. neod takes it out when the machine has run for 15 minutes. ${
							row.givenAt
								? "If it has, the machine holds on to the drive: shut it down, and neod does it then."
								: "Start it, or delete it if you do not need it."
						} You can also end the first start on the page of the machine.`,
						href: `/machines/${encodeURIComponent(machine.name)}`,
					},
				];
			});
	}

	/** Nobody waits for these: what goes wrong is told, and tried again. */
	async tick(): Promise<void> {
		await this.lookAtAll().catch((error: unknown) =>
			this.d.onError?.("first starts could not be followed", error),
		);
	}

	async sweep(): Promise<void> {
		await this.sweepAll().catch((error: unknown) =>
			this.d.onError?.("old first-start CDs were not deleted", error),
		);
	}

	/** Looks at every machine that has something to follow. */
	private async lookAtAll(): Promise<void> {
		if (!this.d.machines.loaded) return;
		if (!this.swept) {
			this.swept = true;
			void this.sweep();
		}
		const rows = new Map(
			this.d.db
				.select({ uuid: machineFirstStart.machineUuid })
				.from(machineFirstStart)
				.all()
				.map((r) => [r.uuid, true]),
		);
		if (rows.size === 0) return;
		await Promise.all(
			this.d.machines
				.list()
				.filter((m) => rows.has(m.id))
				.map((m) => this.look(m)),
		);
	}

	/** One look at a time for each machine; `now` waits for the one that runs and looks again. */
	private async look(machine: Machine, now = false): Promise<void> {
		const running = this.looking.get(machine.id);
		if (running) {
			await running;
			if (!now) return;
		}
		const one = this.follow(machine)
			.catch((error: unknown) =>
				this.d.onError?.(
					`the first start of ${machine.name} could not be followed`,
					error,
				),
			)
			.finally(() => this.looking.delete(machine.id));
		this.looking.set(machine.id, one);
		await one;
	}

	private async follow(machine: Machine): Promise<void> {
		const { id, name } = machine;
		if (machine.offline) {
			this.seenRunning.delete(id);
			return;
		}
		const now = this.d.clock();
		const row = this.count(machine, now);
		if (!row) return;
		if (machine.busy || this.d.machines.isReserved(name)) return;
		const seen = { running: machine.state === "running", forMs: row.ranMs };
		if (row.state === "waiting" || this.mayConfirm(row, now)) {
			if (row.kind === "first") await this.first(machine, row, seen);
			else await this.identity(machine, row, seen);
		}
		// looked at, and still waiting: the next start is a new run
		if (OFF.has(machine.state) && row.ranMs > 0) this.set(id, { ranMs: 0 });
		// A settled one has its quiet CD in its drive, also after a move; looked at once after each start, stop or move.
		const settled = this.row(id);
		if (!settled || (settled.kind === "first" && settled.state === "waiting"))
			return;
		const shape = `${machine.box}/${machine.state}`;
		if (this.fitted.get(id) === shape) return;
		await this.fit(machine.box ?? "local", settled, name);
		if (settled.box !== (machine.box ?? "local") || settled.cdMissing)
			this.set(id, { box: machine.box ?? "local", cdMissing: false });
		this.fitted.set(id, shape);
	}

	/** Adds what was seen of the run that is on: never more than the time between two looks, whatever the clock says. */
	private count(machine: Machine, now: number): FirstStartRow | undefined {
		const { id } = machine;
		const row = this.row(id);
		if (row?.state !== "waiting") {
			this.seenRunning.delete(id);
			return row;
		}
		if (machine.state !== "running") {
			this.seenRunning.delete(id);
			return row;
		}
		const last = this.seenRunning.get(id) ?? now;
		this.seenRunning.set(id, now);
		const values = {
			// never 0 while a run is on: that is how a new one is told
			ranMs: Math.max(
				1,
				row.ranMs + Math.min(Math.max(now - last, 0), TICK_MS),
			),
			runs: row.ranMs === 0 ? row.runs + 1 : row.runs,
		};
		this.set(id, values);
		return { ...row, ...values };
	}

	/**
	 * A first start nobody could confirm yet is asked about a while longer, and so is a copy whose restart took too long. Not one that the
	 * owner ended: cloud-init is done with the quiet CD too, and made no user.
	 */
	private mayConfirm(row: FirstStartRow, now: number): boolean {
		if (now - (row.doneAt ?? 0) >= DAY_MS) return false;
		return row.state === "given"
			? row.way !== "by-hand"
			: row.state === "failed" &&
					row.way === "agent" &&
					row.restartedAt !== null;
	}

	private set(uuid: string, values: Partial<FirstStartRow>): void {
		this.d.db
			.update(machineFirstStart)
			.set({
				...values,
				...(values.state && values.state !== "waiting"
					? { doneAt: this.d.clock() }
					: {}),
			})
			.where(eq(machineFirstStart.machineUuid, uuid))
			.run();
	}

	/** What the machine says about itself: null when its agent does not answer, `forbidden` when it may not run a command. */
	private async probe(
		machine: Machine,
		row: FirstStartRow,
	): Promise<Probed | "forbidden" | null> {
		try {
			const answer = await this.d.machines.driver.guestExec(
				machine.name,
				probeRequest(),
			);
			return answer.exitCode === 0
				? readProbe(answer.stdout, row.instance)
				: null;
		} catch (error) {
			if (forbidden(error)) return "forbidden";
			if (error instanceof NeoError) return null;
			throw error;
		}
	}

	private async first(
		machine: Machine,
		row: FirstStartRow,
		seen: { running: boolean; forMs: number },
	): Promise<void> {
		const settle = async (
			state: "confirmed" | "given" | "failed",
			reason: string | null = null,
		) => {
			await this.takeOut(machine, row);
			this.set(row.machineUuid, { state, reason });
			this.d.machines.record(
				machine.name,
				state === "failed" ? "warn" : "info",
				"neo",
				state === "confirmed"
					? "First start is done"
					: state === "given"
						? "The first set-up was given to the machine, which has not confirmed it"
						: `The first start failed: ${reason}`,
			);
		};
		if (seen.running) {
			if (row.givenAt === null)
				this.set(row.machineUuid, { givenAt: this.d.clock() });
			const probed = await this.probe(machine, row);
			if (probed && probed !== "forbidden") {
				if (probed.cloudInit === "done")
					return probed.ours
						? settle("confirmed")
						: settle(
								"failed",
								"cloud-init in this system did not take the CD: it did not get the user",
							);
				if (probed.cloudInit === "error")
					return settle(
						"failed",
						probed.detail ?? "cloud-init reports an error in the machine",
					);
				if (probed.cloudInit === "absent")
					return settle(
						"failed",
						"There is no cloud-init in this system, or it is switched off: it did not get the user",
					);
			}
			if (row.state === "waiting" && seen.forMs >= READ_MS)
				return settle("given");
		} else if (
			OFF.has(machine.state) &&
			row.state === "waiting" &&
			seen.forMs > 0
		) {
			if (seen.forMs >= SHORT_RUN_MS) return settle("given");
			if (row.runs >= MAX_RUNS)
				return settle(
					"failed",
					`It was started ${row.runs} times and went off each time within two minutes: its user may be missing`,
				);
		}
	}

	/** Puts the quiet CD where the first one is, and deletes that one. Repeated until both are done. */
	private async takeOut(
		machine: Pick<Machine, "name" | "box">,
		row: FirstStartRow,
	): Promise<void> {
		const vm = vmOn(this.d.machines.driver, machine.box);
		await this.fit(machine.box ?? "local", row, machine.name);
		const first = seedName(row.machineUuid, true);
		const holders = await vm.volumeHolders("neo-iso", first);
		if (holders.length > 0)
			throw new NeoError("CONFLICT", `${machine.name} still holds ${first}`);
		await dropSeed(vm, first);
	}

	/**
	 * Makes the quiet CD when it is missing, and puts it into the drive that has another CD of neod's, or nothing after a move or a restore. It
	 * is written again each time it is put in: the file that is there may have been cut off.
	 */
	private async fit(
		box: BoxId,
		row: FirstStartRow,
		name: string,
		change: (put: () => Promise<void>) => Promise<unknown> = (put) =>
			this.d.machines.run(name, "cdrom", randomUUID(), put, { quiet: true }),
	): Promise<void> {
		const vm = vmOn(this.d.machines.driver, box);
		const detail = await vm.get(name);
		if (!detail || detail.id !== row.machineUuid) return;
		const quiet = seedName(row.machineUuid);
		const made = detail.cdroms.find(
			(cd) => cd.image && seedOf(cd.image.volume) !== null,
		);
		// neod makes such a machine with a free drive first, then its own; the owner may have emptied or used that one since
		const empty = row.box !== box || row.cdMissing;
		const free = empty
			? detail.cdroms.filter((cd) => !cd.image).at(-1)
			: undefined;
		const drive = made ?? free;
		// a drive can only be added to a machine that is off
		const add = empty && detail.cdroms.length === 0 && OFF.has(detail.state);
		if ((!drive && !add) || detail.os.family === "windows") return;
		const putIn = drive?.image?.volume !== quiet;
		if (putIn || !(await vm.volumes("neo-iso")).some((v) => v.name === quiet)) {
			// a machine that goes on as the one it was restored from keeps that one's host name too
			const host =
				row.instance === row.machineUuid ? name : (row.source ?? name);
			await putSeed(
				vm,
				quiet,
				row.kind === "identity" && row.state === "waiting"
					? identitySeed({ uuid: row.instance, name })
					: quietSeed({ uuid: row.instance, name: host }),
			);
		}
		if (putIn)
			await change(() =>
				vm.setCdrom(name, drive?.target ?? null, seedImage(row.machineUuid)),
			);
	}

	private async identity(
		machine: Machine,
		row: FirstStartRow,
		seen: { running: boolean; forMs: number },
	): Promise<void> {
		if (!seen.running) return;
		const { name } = machine;
		const uuid = row.machineUuid;
		const failed = (way: FirstStart["way"], reason: string) =>
			this.set(uuid, { state: "failed", way, reason: reason.slice(0, 300) });
		const confirmed = (
			way: FirstStart["way"],
			reason: string | null = null,
		) => {
			this.set(uuid, { state: "confirmed", way, reason });
			this.d.machines.record(
				name,
				"info",
				"neo",
				reason
					? `The machine has its own name and host keys. ${reason}`
					: "The machine has its own name, machine ID and host keys",
			);
		};
		const byHand = (reason: string) => {
			this.set(uuid, { state: "by-hand", way: "by-hand", reason });
			this.d.machines.record(
				name,
				"warn",
				"neo",
				`${name} still has the name, machine ID and host keys of ${row.source ?? "its source"}`,
			);
		};
		const probed = await this.probe(machine, row);
		if (probed === null || probed === "forbidden") {
			// a restart that neod asked for takes the agent away for a moment
			if (row.givenAt !== null) {
				const { restartedAt, state } = row;
				if (
					state === "waiting" &&
					restartedAt !== null &&
					this.d.clock() - restartedAt >= READ_MS
				)
					this.set(uuid, { state: "given" });
				return;
			}
			if (row.state !== "waiting" || seen.forMs < READ_MS) return;
			// `cloud-init` here: the machine it was made from was set up by it, so it is there and has read the CD by now
			if (row.way === "cloud-init") this.set(uuid, { state: "given" });
			else
				byHand(
					probed === "forbidden"
						? "Its guest agent does not let neod run a command"
						: "It has no guest agent that answers",
				);
			return;
		}
		// neod's script is through, only the restart is missing or just over
		if (row.way === "agent" && row.givenAt !== null) {
			if (probed.machineId !== "") return confirmed("agent");
			if (row.restartedAt === null) return this.restart(name, uuid);
			// said once: the day it is followed for begins then
			if (
				row.state !== "failed" &&
				this.d.clock() - row.restartedAt >= RESTART_MS
			)
				failed(
					"agent",
					"It has no machine ID after the restart neod asked for. Restart it once more yourself",
				);
			return;
		}
		if (probed.cloudInit === "running") {
			if (row.state === "waiting" && seen.forMs >= READ_MS)
				this.set(uuid, { state: "given" });
			return;
		}
		if (probed.cloudInit !== "absent" && probed.ours) {
			if (probed.cloudInit === "error")
				return failed(
					"cloud-init",
					probed.detail ?? "cloud-init reports an error in the machine",
				);
			if (!probed.systemd)
				return confirmed(
					"cloud-init",
					"It keeps the machine ID it had: there is no systemd, which would make a new one",
				);
			if (probed.machineId !== "") return confirmed("cloud-init");
			// empty until the restart that cloud-init asks for at its end; neod does not ask for one on top
			if (seen.forMs >= READ_MS)
				failed(
					"cloud-init",
					"It was not restarted, so it has no machine ID yet. Restart it once",
				);
			return;
		}
		// no cloud-init, or one that does not take a CD
		if (!probed.systemd) return byHand(NO_SYSTEMD_REASON);
		// its agent came late: the script and its restart would hit a machine that may be hours into its work
		if (row.state !== "waiting") return byHand(IN_USE_REASON);
		if (row.way !== "agent") this.set(uuid, { way: "agent" });
		let answer: Awaited<ReturnType<MachineService["driver"]["guestExec"]>>;
		try {
			answer = await this.d.machines.driver.guestExec(
				name,
				ownIdentityRequest(name),
			);
		} catch (error) {
			if (!(error instanceof NeoError)) throw error;
			// not asked again: what it has done so far is not known
			return failed(
				"agent",
				`neod could not change it in the machine: ${error.message}`,
			);
		}
		if (answer.exitCode === NO_SYSTEMD) return byHand(NO_SYSTEMD_REASON);
		if (answer.exitCode !== 0)
			return failed(
				"agent",
				`neod could not change it in the machine: ${answer.stderr.trim().split("\n")[0] ?? ""}`,
			);
		this.set(uuid, { givenAt: this.d.clock() });
		await this.restart(name, uuid);
	}

	/** Once for each machine: written down first, so that neither a restart of neod nor an answer that is lost makes it a second one. */
	private async restart(name: string, uuid: string): Promise<void> {
		this.set(uuid, { restartedAt: this.d.clock() });
		await this.d.machines.run(
			name,
			"reboot",
			randomUUID(),
			() => this.d.machines.driver.power(name, "reboot"),
			{ quiet: true },
		);
	}

	/**
	 * Deletes the CDs and the notes of machines that are on no list: a job that was killed, a machine deleted without neod, the box a machine
	 * was moved away from. Never on a box that does not answer, and never while a machine is being made or moved.
	 */
	private async sweepAll(): Promise<void> {
		const { machines } = this.d;
		if (!machines.loaded || this.d.working?.()) return;
		const now = this.d.clock();
		const known = new Map(machines.list().map((m) => [m.id, m]));
		const rows = this.d.db.select().from(machineFirstStart).all();
		for (const box of ["local" as const, ...(this.d.boxes?.() ?? [])]) {
			try {
				const vm = vmOn(machines.driver, box);
				const volumes = await vm.volumes("neo-iso");
				// the box answers, so a machine of it that is on no list is gone
				for (const row of rows)
					if (
						row.box === box &&
						!known.has(row.machineUuid) &&
						!machines.originals.get(row.machineUuid) &&
						now - row.createdAt > ORPHAN_MS
					)
						this.unexpect(row.machineUuid);
				for (const volume of volumes) {
					const seed = seedOf(volume.name);
					if (!seed || now - (volume.mtime ?? now) < ORPHAN_MS) continue;
					const machine = known.get(seed.uuid);
					if (machine?.offline) continue;
					if (machine && (machine.box ?? "local") === box) {
						// nothing is known about it (an older database was put back): it is followed again
						if (seed.first && !this.row(seed.uuid))
							this.expect({
								machineUuid: seed.uuid,
								box,
								kind: "first",
								way: "cloud-init",
							});
						continue;
					}
					if ((await vm.volumeHolders("neo-iso", volume.name)).length > 0)
						continue;
					await dropSeed(vm, volume.name);
				}
			} catch (error) {
				// a box that is away: it is looked at again
				if (!(error instanceof NeoError && error.code === "UNAVAILABLE"))
					this.d.onError?.("old first-start CDs were not deleted", error);
			}
		}
	}
}
