import type { VmDriver } from "@neo/host";
import { type AttentionItem, NeoError } from "@neo/shared";
import {
	deleteOriginal,
	finishMove,
	goBack,
	type MoveEnv,
	machineThere,
	onSide,
	undoMove,
} from "./move-ops.js";
import type { OriginalRow, OriginalStore } from "./originals.js";

// What happens to a move whose job is not there any more: the panel was killed, the box was away for longer than the job waited, the power
// went. The row of the original says how far the move got; the two boxes say what is true now. The rule is the one of the job: the machine ends
// up defined on exactly one box. It never starts a machine while the other box cannot be asked, and it never deletes anything it cannot tell
// is the move's own.
//
//   copying/moving, the target has the machine and the first box does not  → the move is finished (firmware, autostart, row `kept`)
//   copying/moving, the target has no machine                              → the move is undone (the original is defined again)
//   both boxes define the machine                                          → left alone and told (somebody defined it by hand)
//   undoing, going-back, deleting                                          → carried on from where it stood (each step is idempotent)

const EVERY_MS = 5 * 60_000;

export interface MoveRecoveryDeps {
	originals: OriginalStore;
	/** The ids of the jobs that run now: a move whose job still runs is not recovered. */
	activeJobs(): string[];
	/** The two sides of a move. */
	env(row: OriginalRow): MoveEnv;
	/** A resync of the boxes (a box came back): the recovery looks again. */
	watch(listener: (event: { type: string }) => void): () => void;
	log(line: string): void;
	intervalMs?: number;
}

export type Recovered =
	| "finished"
	| "undone"
	| "left"
	| "waiting"
	| "carried-on"
	/** Another party of this process acts on the move now: nothing was done. */
	| "busy";

export class MoveRecovery {
	private timer: NodeJS.Timeout | null = null;
	private off: (() => void) | null = null;
	private sweeping: Promise<void> | null = null;
	private again = false;
	private readonly stuck = new Map<string, string>();

	constructor(private readonly d: MoveRecoveryDeps) {}

	start(): void {
		this.off = this.d.watch((event) => {
			if (event.type === "resync") void this.sweep();
		});
		this.timer = setInterval(
			() => void this.sweep(),
			this.d.intervalMs ?? EVERY_MS,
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

	/** Moves that are not finished and have no job: told on Home until they are. */
	attention(): AttentionItem[] {
		return [...this.stuck.entries()].map(([uuid, why]) => {
			const row = this.d.originals.get(uuid);
			return {
				id: `machine-move:${uuid}`,
				level: "warn" as const,
				title: `The move of ${row?.name ?? "a machine"} is not finished`,
				detail: why.slice(0, 500),
				href: "/machines",
			};
		});
	}

	/** One pass over every move that is not finished; a pass asked for while one runs makes it go round again. */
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

	private async pass(): Promise<void> {
		const active = new Set(this.d.activeJobs());
		for (const row of this.d.originals.list()) {
			if (row.state === "kept") {
				this.stuck.delete(row.uuid);
				continue;
			}
			if (row.jobId && active.has(row.jobId)) continue;
			try {
				await this.recover(row);
			} catch (error) {
				this.d.log(
					`the move of ${row.name} could not be taken further: ${error instanceof Error ? error.message : "?"}`,
				);
			}
		}
		for (const uuid of [...this.stuck.keys()])
			if (!this.d.originals.get(uuid)) this.stuck.delete(uuid);
	}

	/**
	 * Decides by the facts of both boxes. Public for the tests. The recovery acts on a move only when no other party of this process does
	 * (`OriginalStore.claim`): a job that is cancelled but still undoes, a job that is between two steps, a deletion of the original. The
	 * row is read again once the claim is held, so a decision is never taken on a picture that a job has changed since.
	 */
	async recover(first: OriginalRow): Promise<Recovered> {
		const release = this.d.originals.claim(first.uuid);
		if (!release) return "busy";
		try {
			const row = this.d.originals.get(first.uuid);
			if (!row || row.state === "kept") return "carried-on";
			return await this.recoverClaimed(row);
		} finally {
			release();
		}
	}

	private async recoverClaimed(row: OriginalRow): Promise<Recovered> {
		const env = this.d.env(row);
		try {
			const result = await this.decide(env, row);
			if (result === "left" || result === "waiting") return result;
			this.stuck.delete(row.uuid);
			return result;
		} catch (error) {
			if (error instanceof NeoError && error.code === "UNAVAILABLE") {
				this.stuck.set(
					row.uuid,
					`A box is away. neod finishes it when both boxes answer. ${row.name} is defined on at most one of them meanwhile`,
				);
				return "waiting";
			}
			this.stuck.set(
				row.uuid,
				`${error instanceof Error ? error.message : "It failed"}. The original of ${row.name} and its copy are kept`,
			);
			throw error;
		}
	}

	private async decide(env: MoveEnv, row: OriginalRow): Promise<Recovered> {
		// Both boxes are asked first: with one of them away nothing is decided, nothing is started.
		const there = {
			from: await machineThere(env, env.from, row),
			to: await machineThere(env, env.to, row),
		};
		switch (row.state) {
			case "going-back":
				await goBack(env, row);
				return "carried-on";
			case "deleting":
				await deleteOriginal(env, row);
				return "carried-on";
			case "undoing":
				await undoMove(env, row);
				return "undone";
			case "kept":
				return "carried-on";
			default:
				break;
		}
		if (there.to && there.from) {
			this.stuck.set(
				row.uuid,
				`${row.name} is defined on both ${env.from.label} and ${env.to.label}. neod leaves both alone: delete one of them yourself`,
			);
			return "left";
		}
		if (there.to) {
			await finishMove(env, row);
			const target = await machineThere(env, env.to, row);
			if (row.startAfter && target?.state === "stopped")
				await onSide(env, env.to, () =>
					env.to.vm.power(target.name, "start"),
				).catch((error: unknown) =>
					this.d.log(
						`${row.name} could not be started on ${env.to.label}: ${error instanceof Error ? error.message : "?"}`,
					),
				);
			return "finished";
		}
		if (!there.from && !row.xml) {
			// The machine is on neither box and the row holds no definition (a row that did not survive a power cut, or a write that was
			// lost). Nothing is deleted on a guess: the disks of the original and of the copy stay, and the owner is told where they are.
			const disks = row.volumes.map((v) => v.volume).join(", ");
			this.stuck.set(
				row.uuid,
				`The definition of ${row.name} was not kept. neod deleted nothing: its disks${disks ? ` (${disks})` : ""} are on ${env.from.label}${row.targetCreated.length > 0 ? `, and a copy of them is on ${env.to.label}` : ""}. Create the machine again from these disks, or restore it from a backup`,
			);
			return "left";
		}
		await undoMove(env, row);
		return "undone";
	}
}

/** The driver the recovery watches (`vm.watch` sends `resync` when a box comes back). */
export const watchOf =
	(vm: Pick<VmDriver, "watch">) =>
	(listener: (event: { type: string }) => void): (() => void) =>
		vm.watch((event) => listener(event));
