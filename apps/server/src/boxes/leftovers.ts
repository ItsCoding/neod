import { readdirSync } from "node:fs";
import { type VmDriver, vmOn } from "@neo/host";
import { type AttentionItem, type BoxId, JobId, NeoError } from "@neo/shared";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { boxLeftover } from "../db/schema.js";
import { touchedRecently } from "../jobs/files.js";
import {
	dropLeftovers,
	type Leftover,
	machinePicture,
	readLeftovers,
	sameLeftover,
	volumePicture,
} from "../jobs/leftovers.js";
import { keptText } from "../machines/firmware-kept.js";

// What a job left on a box other than this server (I-3): a half-copied volume, a machine whose undo could not run. A job writes each such
// thing into `leftovers.json` of its folder before it makes it and strikes it out when it has removed it (`jobs/leftovers.ts`), and strikes
// everything out when its work is done (a kill after that leaves nothing). When the job is over, what is still in the file moves into the
// table `box_leftover` (it survives a restart of neod), and this service removes it from the box as soon as the box answers: when the
// link comes back, when the job has ended, at the start, and every few minutes.
//
// It removes only what is provably the job's own and unused, and keeps everything else (the rule is: in doubt, keep the data and say so):
// - only a job that is over hands its leftovers in; what a running job has written down is skipped;
// - a volume that a machine of the box holds is left alone (unless that machine is itself on the list, which goes first): the box answers
//   by every definition it keeps (snapshots and a managed save included) and with the bases of qcow2 chains (`volumeHolders`);
// - a machine whose disk another machine holds as well (the base of its overlay, a disk of its snapshot) is kept;
// - a volume goes only if it still looks as the job left it: the job noted what the box said about the volume (its modification time and
//   size) when it had made or filled it, and the box says the same now (no clock of this server is compared with one of the box);
// - a machine goes only when its UUID is the one the job gave it (a row without a UUID is dropped, the machine is not touched), it is
//   stopped, and the box says the same about its definition and each of its disks as it did when the job left it (the job's stamp);
// - what a folder without a job row left (a restored database) is never removed: it is held;
// - what is not removed for one of these reasons is "held": it stays, the owner is told (log, attention list), and the row (with its
//   notice) stays until the thing is gone from the box. A thing that keeps failing for another reason is held the same way after a
//   number of passes, and so is one that is still not removed after two weeks: nothing is left on a small box without a notice.

const SWEEP_EVERY_MS = 5 * 60_000;
/** A row that is still not done this long after it was made is held (the thing stays, the owner is told). */
export const LEFTOVER_EXPIRY_MS = 14 * 86_400_000;
/** Passes that failed with an error of the box (not "away") before the thing is held and shown to the owner. */
export const LEFTOVER_FAILURES_BEFORE_HOLD = 6;

type Row = typeof boxLeftover.$inferSelect;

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
		get(id: string): { state: string; updatedAt: number } | null;
	};
	/** Whether the box is still stored: a removed box has nothing to clean. */
	boxExists(id: BoxId): boolean;
	/** The name the owner knows the box by (for the attention list). */
	boxName?(id: BoxId): string | undefined;
	/** Whether a volume of a box is a disk of a kept original of a moved machine: held by no definition, and never removed here. */
	isKept?(box: BoxId, pool: string, volume: string): boolean;
	/**
	 * Copies a machine's UEFI and TPM files aside on its box, before it is deleted with them (`machines/firmware-kept.ts`); returns
	 * where. Throws when it cannot, and then the machine stays.
	 */
	keepFirmware(box: BoxId, name: string, uuid: string): Promise<string | null>;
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

	/** Works the table off whenever a box answers, and every few minutes. The folders of jobs are walked by `collectAll()` (`startup.ts`). */
	start(): void {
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

	/** What the server keeps and the owner should know about: one notice for each thing that is held. */
	attention(): AttentionItem[] {
		return this.d.db
			.select()
			.from(boxLeftover)
			.all()
			.filter((r) => r.held !== null)
			.map((r) => {
				const where = this.d.boxName?.(r.boxId as BoxId) ?? "another box";
				const what =
					r.kind === "machine"
						? `The machine ${r.name}`
						: `The volume ${r.name}`;
				return {
					id: `box-leftover:${r.id}`,
					level: "warn" as const,
					title: `${what} on ${where} was left by a job that failed`,
					detail:
						`neod keeps it because it ${r.held ?? "may be yours"}. Look at it and delete it yourself when you do not need it. This notice goes when it is gone.`.slice(
							0,
							500,
						),
					href: "/settings/boxes",
				};
			});
	}

	/**
	 * A job is over (its process has ended): what it left goes into the table, whatever the way it ended, unless it succeeded (then
	 * nothing of it is left over and the file is just dropped).
	 */
	collect(jobId: string): void {
		try {
			const dir = this.d.jobs.dirOf(jobId);
			const items = readLeftovers(dir);
			if (items.length === 0) return;
			const view = this.d.jobs.get(jobId);
			if (view?.state !== "succeeded")
				this.adopt(
					jobId,
					items,
					// nothing is known about a job that has no row: whatever it left is kept
					view ? null : "belongs to a job this server has no record of",
				);
			dropLeftovers(dir);
			void this.sweep();
		} catch (error) {
			this.d.log(
				`what job ${jobId} left on a box could not be taken over: ${error instanceof Error ? error.name : "unknown error"}`,
			);
		}
	}

	/**
	 * At the start: every job folder with a list whose job is over (a job that is still active keeps its list; so does a folder whose
	 * row is missing, as after a restored database, and that was written to a moment ago: that job may still be working). Called by
	 * the server's start-up (`startup.ts`); it does not throw.
	 */
	collectAll(): void {
		try {
			const active = new Set(this.d.jobs.activeIds());
			// file times are the host's wall clock, whatever the clock of the service says
			const now = Date.now();
			for (const name of readdirSync(this.d.jobsRoot)) {
				if (!JobId.safeParse(name).success || active.has(name)) continue;
				if (
					!this.d.jobs.get(name) &&
					touchedRecently(this.d.jobsRoot, name, now)
				)
					continue;
				this.collect(name);
			}
		} catch (error) {
			this.d.log(
				`the job folders could not be looked through for what jobs left on a box: ${error instanceof Error ? error.name : "unknown error"}`,
			);
		}
	}

	private adopt(jobId: string, items: Leftover[], held: string | null): void {
		for (const item of items) {
			if (item.box === "local") continue;
			const made = this.d.db
				.insert(boxLeftover)
				.values({
					boxId: item.box,
					kind: item.kind,
					pool: item.pool ?? "",
					name: item.name,
					uuid: item.uuid ?? null,
					stamp: item.stamp ?? null,
					held,
					jobId,
					createdAt: this.d.clock(),
				})
				.onConflictDoNothing()
				.run();
			if (held !== null && made.changes > 0)
				this.d.log(
					`${item.kind} ${item.name} that a job left on a box is kept, not removed: it ${held}`.slice(
						0,
						300,
					),
				);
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

	private rows(): Row[] {
		return this.d.db.select().from(boxLeftover).all();
	}

	private remove(id: number): void {
		this.d.db.delete(boxLeftover).where(eq(boxLeftover.id, id)).run();
	}

	/** Keeps the thing: the row stays (until it expires), nothing on the box is touched, and the owner is told. */
	private hold(row: Row, reason: string): void {
		this.d.db
			.update(boxLeftover)
			.set({ held: reason.slice(0, 200) })
			.where(eq(boxLeftover.id, row.id))
			.run();
		// told when it starts to be held, not on every pass
		if (row.held === null)
			this.d.log(
				`${row.kind} ${row.name} that a job left on a box is kept, not removed: it ${reason}`.slice(
					0,
					300,
				),
			);
	}

	private tell(row: Row, message: string): void {
		if (this.told.has(row.id)) return;
		this.told.add(row.id);
		this.d.log(message.slice(0, 300));
	}

	private failed(row: Row, message: string): void {
		this.d.db
			.update(boxLeftover)
			.set({
				attempts: sql`${boxLeftover.attempts} + 1`,
				lastError: message.slice(0, 200),
			})
			.where(eq(boxLeftover.id, row.id))
			.run();
		if (row.attempts + 1 >= LEFTOVER_FAILURES_BEFORE_HOLD)
			this.hold(row, `could not be removed (${message.slice(0, 100)})`);
		else
			this.tell(
				row,
				`${row.kind} ${row.name} that a job left on a box could not be removed yet: ${message.slice(0, 120)}`,
			);
	}

	private async pass(): Promise<void> {
		const byBox = new Map<string, Row[]>();
		const now = this.d.clock();
		for (let row of this.rows()) {
			if (!this.d.boxExists(row.boxId as BoxId)) {
				this.remove(row.id);
				continue;
			}
			// two weeks on and still there: held (the thing stays, the owner is told); the row goes when the thing is gone
			if (row.held === null && now - row.createdAt > LEFTOVER_EXPIRY_MS) {
				const reason = "was still not removed two weeks after the job";
				this.hold(row, reason);
				row = { ...row, held: reason };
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
					this.failed(
						row,
						error instanceof NeoError ? error.message : "The operation failed",
					);
				}
			}
		}
	}

	/** Whether a job that is running has this thing on its own list: then it is not ours to remove. */
	private running(row: Row): boolean {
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

	private async one(driver: VmDriver, row: Row): Promise<void> {
		if (row.kind === "machine") return await this.machine(driver, row);
		return await this.volume(driver, row);
	}

	private async machine(driver: VmDriver, row: Row): Promise<void> {
		// without the UUID the job gave it nothing says the machine is the job's: never touched
		if (!row.uuid) {
			this.tell(
				row,
				`machine ${row.name} that a job left on a box has no UUID in its note, so it is not touched`,
			);
			return this.remove(row.id);
		}
		const found = await driver.get(row.name);
		if (!found) return this.remove(row.id);
		// not the machine the job made: it is somebody's, whatever its name
		if (found.id !== row.uuid) return this.remove(row.id);
		// from here on the machine is the job's by name and UUID, but it may have been used since
		if (found.state !== "stopped")
			return this.hold(row, "is running or paused, so it has been started");
		if (row.held !== null) return;
		if (!row.stamp)
			return this.hold(
				row,
				"cannot be told apart from a machine you made yourself (the job could not take its picture)",
			);
		// the box says the same about the definition and about every disk as when the job left it: nobody has used it since
		const picture = await machinePicture(driver, row.name);
		if (picture === null || picture !== row.stamp)
			return this.hold(row, "was changed after the job made it");
		// a disk of an original that was kept after a move is held by no definition: it is never the job's to remove
		for (const disk of found.disks)
			if (
				disk.pool &&
				disk.volume &&
				this.d.isKept?.(row.boxId as BoxId, disk.pool, disk.volume)
			)
				return this.hold(
					row,
					"has a disk that is the kept original of a moved machine",
				);
		// a disk that another machine holds as well (the base of its overlay, a disk of one of its snapshots) goes with no machine
		for (const disk of found.disks) {
			if (!disk.pool || !disk.volume) continue;
			const others = (
				await driver.volumeHolders(disk.pool, disk.volume)
			).filter((m) => m !== row.name);
			if (others.length > 0)
				return this.hold(
					row,
					`has a disk that machine ${others[0]} uses as well`,
				);
		}
		const aside = await this.d.keepFirmware(
			row.boxId as BoxId,
			row.name,
			row.uuid,
		);
		if (aside)
			this.d.log(
				keptText(
					row.name,
					this.d.boxName?.(row.boxId as BoxId) ?? "its box",
					aside,
				),
			);
		await driver.deleteMachine(row.name, { deleteDisks: true });
		return this.remove(row.id);
	}

	private async volume(driver: VmDriver, row: Row): Promise<void> {
		const pool = row.pool as "neo-vms" | "neo-iso";
		const volumes = await driver
			.volumes(pool, { refresh: true })
			.catch((error: unknown) => {
				if (error instanceof NeoError && error.code === "NOT_FOUND")
					return null;
				throw error;
			});
		const volume = volumes?.find((v) => v.name === row.name);
		if (!volume) return this.remove(row.id);
		if (this.d.isKept?.(row.boxId as BoxId, pool, row.name))
			return this.hold(
				row,
				"is the disk of the kept original of a moved machine",
			);
		// The machines that hold it, as the box sees them: a disk of any definition it keeps for them (snapshots and a managed save
		// included), a base below one of their qcow2 disks, a snapshot's memory file, an image in a drive. When each of them is a machine
		// the job left too, the volume waits for their rows; when one is not, the volume is not the job's.
		const holders = await driver.volumeHolders(pool, row.name);
		if (holders.length > 0) {
			const pending = (machine: string) =>
				this.d.db
					.select()
					.from(boxLeftover)
					.where(
						and(
							eq(boxLeftover.boxId, row.boxId),
							eq(boxLeftover.kind, "machine"),
							eq(boxLeftover.name, machine),
						),
					)
					.get() !== undefined;
			if (holders.every(pending)) return;
			return this.remove(row.id);
		}
		if (row.held !== null) return;
		// Identity: the job noted what the box said about the volume when it had made or filled it. A volume that the box describes
		// differently now has been written since (or is a fresh one under the same name): it may be the owner's.
		if (!row.stamp)
			return this.hold(
				row,
				"cannot be told apart from a volume you made yourself (the job could not take its picture)",
			);
		if ((await volumePicture(driver, pool, row.name)) !== row.stamp)
			return this.hold(
				row,
				"was written after the job left it, so it may be yours",
			);
		await driver.deleteVolume(pool, row.name);
		this.remove(row.id);
	}
}
