import { readdirSync } from "node:fs";
import { type VmDriver, vmOn } from "@neo/host";
import { type BoxId, JobId, NeoError } from "@neo/shared";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { boxLeftover } from "../db/schema.js";
import {
	dropLeftovers,
	type Leftover,
	readLeftovers,
	sameLeftover,
} from "../jobs/leftovers.js";

// What a job left on a box other than this server (I-3): a half-copied volume, a machine whose undo could not run. A job writes each such
// thing into `leftovers.json` of its folder before it makes it and strikes it out when it has removed it (`jobs/leftovers.ts`). When the
// job is over, what is still in the file moves into the table `box_leftover` (it survives a restart of neod), and this service removes
// it from the box as soon as the box answers: when the link comes back, when the job has ended, at the start, and every few minutes.
//
// It never removes what belongs to somebody else:
// - only a job that is over hands its leftovers in; what a running job has written down is skipped;
// - a volume that a machine of the box uses is left alone (unless that machine is itself on the list, which goes first);
// - a machine goes only when its UUID is the one the job gave it, and only when it is stopped.

const SWEEP_EVERY_MS = 5 * 60_000;

export interface BoxLeftoversDeps {
	db: Db;
	clock: () => number;
	/** The VM driver of the host (the composite): `vmOn(vm, box)` is the driver of one box. */
	vm: VmDriver;
	/** The jobs directory. */
	jobsRoot: string;
	jobs: {
		activeIds(): string[];
		dirOf(id: string): string;
		get(id: string): { state: string } | null;
	};
	/** Whether the box is still stored: a removed box has nothing to clean. */
	boxExists(id: BoxId): boolean;
	log(message: string): void;
	intervalMs?: number;
}

export class BoxLeftovers {
	private timer: NodeJS.Timeout | null = null;
	private off: (() => void) | null = null;
	private sweeping: Promise<void> | null = null;
	private again = false;
	private told = new Set<number>();

	constructor(private readonly d: BoxLeftoversDeps) {}

	/** Takes what jobs that are over left, at the start and then whenever a job settles; works the table off when boxes answer. */
	start(): void {
		// a tick later: the folders of the jobs are walked after the start hook has returned
		setImmediate(() => this.collectAll());
		this.off = this.d.vm.watch((event) => {
			if (event.type === "resync") void this.sweep();
		});
		this.timer = setInterval(
			() => void this.sweep(),
			this.d.intervalMs ?? SWEEP_EVERY_MS,
		);
		this.timer.unref();
		void this.sweep();
	}

	stop(): void {
		this.off?.();
		this.off = null;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	/** The rows still to be removed. */
	pending(): Array<{ box: string; kind: string; pool: string; name: string }> {
		return this.d.db
			.select()
			.from(boxLeftover)
			.all()
			.map((r) => ({
				box: r.boxId,
				kind: r.kind,
				pool: r.pool,
				name: r.name,
			}));
	}

	/**
	 * A job is over (its process has ended): what it left goes into the table, whatever the way it ended, unless it succeeded (then
	 * nothing of it is left over and the file is just dropped).
	 */
	collect(jobId: string): void {
		const dir = this.d.jobs.dirOf(jobId);
		const items = readLeftovers(dir);
		if (items.length === 0) return;
		const state = this.d.jobs.get(jobId)?.state;
		if (state !== "succeeded") this.adopt(jobId, items);
		dropLeftovers(dir);
		void this.sweep();
	}

	/** At the start: every job folder with a list whose job is over (a job that is still active keeps its list). */
	collectAll(): void {
		let names: string[] = [];
		try {
			names = readdirSync(this.d.jobsRoot);
		} catch {
			return;
		}
		const active = new Set(this.d.jobs.activeIds());
		for (const name of names)
			if (JobId.safeParse(name).success && !active.has(name))
				this.collect(name);
	}

	private adopt(jobId: string, items: Leftover[]): void {
		for (const item of items) {
			if (item.box === "local") continue;
			this.d.db
				.insert(boxLeftover)
				.values({
					boxId: item.box,
					kind: item.kind,
					pool: item.pool ?? "",
					name: item.name,
					uuid: item.uuid ?? null,
					jobId,
					createdAt: this.d.clock(),
				})
				.onConflictDoNothing()
				.run();
		}
	}

	/** One pass over the table; a pass that is asked for while one runs makes the running one go round again. */
	sweep(): Promise<void> {
		if (this.sweeping) {
			this.again = true;
			return this.sweeping;
		}
		const run = (async () => {
			do {
				this.again = false;
				await this.pass();
			} while (this.again);
		})()
			.catch(() => {})
			.finally(() => {
				this.sweeping = null;
			});
		this.sweeping = run;
		return run;
	}

	private rows() {
		return this.d.db.select().from(boxLeftover).all();
	}

	private remove(id: number): void {
		this.d.db.delete(boxLeftover).where(eq(boxLeftover.id, id)).run();
	}

	private failed(id: number, message: string): void {
		this.d.db
			.update(boxLeftover)
			.set({
				attempts: sql`${boxLeftover.attempts} + 1`,
				lastError: message.slice(0, 200),
			})
			.where(eq(boxLeftover.id, id))
			.run();
	}

	private async pass(): Promise<void> {
		const byBox = new Map<string, ReturnType<BoxLeftovers["rows"]>>();
		for (const row of this.rows()) {
			if (!this.d.boxExists(row.boxId as BoxId)) {
				this.remove(row.id);
				continue;
			}
			byBox.set(row.boxId, [...(byBox.get(row.boxId) ?? []), row]);
		}
		for (const [box, rows] of byBox) {
			let driver: VmDriver;
			try {
				driver = vmOn(this.d.vm, box as BoxId);
			} catch {
				continue; // not attached yet
			}
			// machines first (their disks go with them), then volumes
			const ordered = [
				...rows.filter((r) => r.kind === "machine"),
				...rows.filter((r) => r.kind !== "machine"),
			];
			for (const row of ordered) {
				if (this.running(row)) continue;
				try {
					await this.one(driver, row);
				} catch (error) {
					if (error instanceof NeoError && error.code === "UNAVAILABLE") break;
					const message =
						error instanceof NeoError ? error.message : "The operation failed";
					this.failed(row.id, message);
					if (!this.told.has(row.id)) {
						this.told.add(row.id);
						this.d.log(
							`${row.kind} ${row.name} that a job left on a box could not be removed yet: ${message.slice(0, 120)}`,
						);
					}
				}
			}
		}
	}

	/** Whether a job that is running has this thing on its own list: then it is not ours to remove. */
	private running(row: ReturnType<BoxLeftovers["rows"]>[number]): boolean {
		const thing = {
			box: row.boxId as BoxId,
			kind: row.kind as Leftover["kind"],
			pool: row.pool,
			name: row.name,
		};
		for (const id of this.d.jobs.activeIds())
			if (
				readLeftovers(this.d.jobs.dirOf(id)).some((i) => sameLeftover(i, thing))
			)
				return true;
		return false;
	}

	private async one(
		driver: VmDriver,
		row: ReturnType<BoxLeftovers["rows"]>[number],
	): Promise<void> {
		if (row.kind === "machine") {
			const found = await driver.get(row.name);
			if (!found) return this.remove(row.id);
			// not the machine the job made: it is somebody's, whatever its name
			if (row.uuid && found.id !== row.uuid) return this.remove(row.id);
			if (found.state !== "stopped")
				throw new NeoError("CONFLICT", "The machine is not stopped");
			await driver.deleteMachine(row.name, { deleteDisks: true });
			return this.remove(row.id);
		}
		const pool = row.pool as "neo-vms" | "neo-iso";
		const volumes = await driver
			.volumes(pool, { refresh: true })
			.catch((error: unknown) => {
				if (error instanceof NeoError && error.code === "NOT_FOUND")
					return null;
				throw error;
			});
		if (!volumes || !volumes.some((v) => v.name === row.name))
			return this.remove(row.id);
		// a machine that uses it: waits for the machine's own row when there is one, else the volume is not the job's
		for (const machine of await driver.list()) {
			const detail = await driver.get(machine.name);
			if (
				detail?.disks.some((d) => d.pool === pool && d.volume === row.name) ||
				detail?.cdroms.some(
					(c) => c.image?.pool === pool && c.image.volume === row.name,
				)
			) {
				const pendingMachine = this.d.db
					.select()
					.from(boxLeftover)
					.where(
						and(
							eq(boxLeftover.boxId, row.boxId),
							eq(boxLeftover.kind, "machine"),
							eq(boxLeftover.name, machine.name),
						),
					)
					.get();
				if (!pendingMachine) return this.remove(row.id);
				return;
			}
		}
		await driver.deleteVolume(pool, row.name);
		this.remove(row.id);
	}
}
