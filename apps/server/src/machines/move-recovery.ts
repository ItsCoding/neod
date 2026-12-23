import type { VmDriver } from "@neo/host";
import {
	type AttentionItem,
	type BoxId,
	type Machine,
	NeoError,
} from "@neo/shared";
import {
	AskAgainError,
	askAgain,
	deleteOriginal,
	finishMove,
	goBack,
	LastCopyError,
	type MoveEnv,
	machineThere,
	noteOff,
	onlyOnTarget,
	onNeither,
	originalNow,
	sayAsked,
	undoMove,
	whyStopped,
} from "./move-ops.js";
import { goneText, sayOriginal } from "./move-says.js";
import { carryOut } from "./move-settle.js";
import type { OriginalRow, OriginalStore } from "./originals.js";

// What happens to a move whose job is not there any more: the panel was killed, the box was away for longer than the job waited, the power
// went. The row of the original says how far the move got; the two boxes say what is true now. The rule is the one of the job: the machine ends
// up defined on exactly one box. It never starts a machine while the other box cannot be asked, and it never deletes anything it cannot tell
// is the move's own.
//
//   copying/moving, the target has the machine and the first box does not  → the move is finished (firmware, autostart, row `kept`)
//   copying/moving, the target has no machine                              → the move is undone (the original is defined again)
//   both boxes define the machine                                          → left alone and told (somebody defined it by hand)
//   undoing                                                                → carried on from where it stood (each step is idempotent)
//   going-back, deleting (the panel died in the middle)                    → carried on when both boxes answer and the copy is off and
//                                                                            as it was (going back), or there (deleting the original)
//
// What the owner asked for is never done later by itself: when a box does not answer, or neod cannot tell what happened to the copy since,
// the request is over, nothing more is deleted, and Home asks again by what neod sees now (`MoveFacts.asked`).
//
// Before all of these: a choice the owner made in "Settle this move" that was not carried out to its end (`MoveFacts.chosen`). It is
// carried out when the chosen box alone defines the machine; otherwise, and when files would be left on box 2 that the owner has to
// know about, nothing is done and the owner is asked again.
//
// An undo that box 2 held up is finished also when the machine has run on box 1 meanwhile and neod is certain that nothing is only on
// box 2 (`ownEnd` and `NEOD_ENDS_SUCH_A_MOVE` in move-ops, the owner's decision); otherwise such a move stays a question for the owner.

const EVERY_MS = 5 * 60_000;

export interface MoveRecoveryDeps {
	originals: OriginalStore;
	/** The ids of the jobs that run now: a move whose job still runs is not recovered. */
	activeJobs(): string[];
	/** The two sides of a move. */
	env(row: OriginalRow): MoveEnv;
	/**
	 * The hold of the machine (`MachineService.hold`, the same one a restore takes): taken for the pass over a row. It fails while a
	 * restore, a backup, a job or a panel action has the machine; that pass is then `busy`.
	 */
	hold?(name: string): Promise<() => void>;
	/** A resync of the boxes (a box came back): the recovery looks again. */
	watch(listener: (event: { type: string }) => void): () => void;
	log(line: string): void;
	intervalMs?: number;
	/** Reads the list of machines again, so that whoever looks after a pass sees where they are (the events may be late). */
	relist?(): Promise<void>;
	/** The state of a machine by name as the panel knows it (null: not known any more). A note about a machine that runs is dropped. */
	stateOf?(name: string): string | null;
	/** Whether a box is offline now: a kept original whose box is away is told on Home, with the way out. */
	offline?(box: BoxId): boolean;
	/** How long a box that is offline has been away (ms; null when not known): a box that is off for the night is not a way out yet. */
	awayMs?(box: BoxId): number | null;
	/** Every machine of every box with its box (a box that is away by its last list): a machine that two boxes define is told on Home. */
	machinesAll?(): Promise<Machine[]>;
	/** The name of a box for the owner. */
	label?(box: BoxId): string;
}

/** A kept move whose box has been away this long is offered "Settle" on Home; before that it is told calmly (a box off for the night). */
export const AWAY_BEFORE_SETTLE_MS = 24 * 3_600_000;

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
	/** Moves told on Home; `calm` ones get no button (a box that has not been away long). `away`: a finished move whose box is offline. */
	private readonly stuck = new Map<
		string,
		{
			why: string;
			calm?: boolean;
			away?: boolean;
			asked?: "back" | "delete";
			/** A finished move whose machine no box defines, or may not define. */
			neither?: boolean;
		}
	>();
	/** Machines that two boxes define (by UUID), as the last pass saw them. */
	private twins = new Map<string, Machine[]>();

	constructor(private readonly d: MoveRecoveryDeps) {}

	private twinsText(uuid: string, label: (box: BoxId) => string): string {
		const row = this.d.originals.get(uuid);
		const gone = this.d.originals.facts(uuid)?.gone ?? [];
		// the owner has to choose one of the two: which of them has lost its files is said with it
		const lost =
			row && gone.length > 0
				? `. ${goneText(gone, label(row.fromBox), label(row.toBox))}`
				: "";
		const same = `Both are the same machine (UUID ${uuid}). neod starts neither while both are defined, and deletes neither by its name${lost}`;
		return `${same}. Settle it: choose the one to keep; the other's definition is removed and no disk is deleted.`;
	}

	/** Whether the move is told on Home as one that cannot finish by itself (what "Settle" acts on). */
	isStuck(uuid: string): boolean {
		if (this.back(uuid)) return true;
		const item = this.told(uuid);
		return item !== undefined && !item.calm;
	}

	/** What Home says of a move; nothing for a request that the owner took up again or called off since the last pass. */
	private told(uuid: string) {
		const item = this.stuck.get(uuid);
		return (item?.asked && !this.d.originals.facts(uuid)?.asked) ||
			(item?.neither && this.d.originals.get(uuid)?.state !== "kept")
			? undefined
			: item;
	}

	/** The note of a going back that was refused after a restart, while its move is there ("on neither box" says more). */
	private back(uuid: string) {
		if (this.told(uuid)?.neither) return undefined;
		return this.d.originals
			.notes()
			.find((n) => n.kind === "back" && n.uuid === uuid);
	}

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

	/**
	 * Moves that are not finished and have no job: told on Home until they are, each with "Settle this move" (it shows what is on which
	 * box and deletes nothing). A machine the recovery did not start is told too, until it runs or is gone.
	 */
	attention(): AttentionItem[] {
		const label = (box: BoxId) =>
			this.d.label?.(box) ?? (box === "local" ? "box 1" : "a box");
		// A machine on two boxes comes first and replaces the item of its move: it is what the owner has to settle.
		const twins: AttentionItem[] = [...this.twins.entries()].map(
			([uuid, copies]) => {
				const name = copies[0]?.name ?? uuid;
				const running = copies
					.filter((c) => c.state !== "stopped")
					.map((c) => label(c.box ?? "local"));
				const where = copies.map((c) => label(c.box ?? "local")).join(" and ");
				return {
					id: `machine-move:${uuid}`,
					level: running.length > 0 ? ("error" as const) : ("warn" as const),
					title: `${name} is defined on ${where}`,
					detail:
						`${running.length > 0 ? `It runs on ${running.join(" and ")}. ` : ""}${this.twinsText(uuid, label)}`.slice(
							0,
							500,
						),
					href: "/machines",
					action: "settle-move" as const,
				};
			},
		);
		const moves = [...this.stuck.keys()].flatMap((uuid) => {
			const row = this.d.originals.get(uuid);
			const item = this.told(uuid);
			if (!row || !item || this.twins.has(uuid) || this.back(uuid)) return [];
			return [
				{
					id: `machine-move:${uuid}`,
					level: "warn" as const,
					title:
						row.state !== "kept"
							? `The move of ${row.name} is not finished`
							: item.asked === "back"
								? `${row.name} did not go back to ${label(row.fromBox)}`
								: item.asked === "delete"
									? `The original of ${row.name} is not deleted`
									: item.neither
										? `${row.name} ${/ may be on neither box/.test(item.why) ? "may be" : "is"} on neither box`
										: item.away
											? `${row.name} was moved, and a box does not answer`
											: `The choice for ${row.name} is not carried out`,
					detail: item.why.slice(0, 500),
					href: "/machines",
					...(item.calm ? {} : { action: "settle-move" as const }),
				},
			];
		});
		const ran = this.d.originals
			.notes()
			.filter((n) => n.kind === "ran" && this.d.originals.get(n.uuid))
			.map((n) => ({
				id: `machine-move-ran:${n.uuid}`,
				level: "warn" as const,
				title: `Check ${n.name} before you delete its original`,
				detail: n.text.slice(0, 500),
				href: "/machines",
			}));
		const off = this.d.originals
			.notes()
			.filter((n) => n.kind === "off")
			.filter((n) => this.d.stateOf?.(n.name) === "stopped" || !this.d.stateOf)
			.map((n) => ({
				id: `machine-move-off:${n.uuid}`,
				level: "warn" as const,
				title: `${n.name} is off after a move`,
				detail: n.text.slice(0, 500),
				href: "/machines",
			}));
		const back = this.d.originals
			.notes()
			.filter(
				(n) =>
					n.kind === "back" &&
					this.back(n.uuid) &&
					this.d.originals.get(n.uuid) &&
					!this.twins.has(n.uuid),
			)
			.map((n) => ({
				id: `machine-move:${n.uuid}`,
				action: "settle-move" as const,
				level: "warn" as const,
				title: `${n.name} did not go back to ${label(this.d.originals.get(n.uuid)?.fromBox ?? "local")}`,
				detail: n.text.slice(0, 500),
				href: "/machines",
			}));
		return [...twins, ...moves, ...ran, ...back, ...off];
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
				// a choice of the owner on a finished move that was cut off
				if (this.d.originals.facts(row.uuid)?.chosen) {
					await this.tryToRecover(row);
					if (!this.d.originals.get(row.uuid)) continue;
				}
				const asked = this.d.originals.facts(row.uuid)?.asked;
				if (asked) {
					await this.ask(row, asked);
					continue;
				}
				// Whatever led there: a machine that no box defines is told until one does, also while a box is away.
				if (!this.d.originals.facts(row.uuid)?.chosen) {
					const before = this.stuck.get(row.uuid);
					const why = await onNeither(this.d.env(row), row).catch(() =>
						before?.neither ? before.why : null,
					);
					if (why) {
						this.stuck.set(row.uuid, { why, neither: true });
						continue;
					}
				}
				// A finished move whose box does not answer: going back and deleting the original need both boxes, and a box that is
				// gone for good would hold the original and the name for ever. Told on Home, with the way out.
				const away = [row.fromBox, row.toBox].filter((b) =>
					this.d.offline?.(b),
				);
				const env = away.length > 0 ? this.d.env(row) : null;
				if (env) {
					const names = away
						.map((b) => (b === row.fromBox ? env.from.label : env.to.label))
						.join(" and ");
					// a box that is off for the night is no reason to offer a way out yet
					const gone = away.find((b) => this.awayLong(b));
					const moved = `${row.name} was moved from ${env.from.label} to ${env.to.label} and its original is kept`;
					this.stuck.set(row.uuid, {
						why: gone
							? `${names} does not answer. ${moved}; going back or deleting it needs both boxes. If a box is gone for good, settle the move`
							: `${names} is offline. ${moved}; going back or deleting it waits until both boxes answer. Nothing needs doing; if the box stays away for a day, Home offers to settle the move`,
						calm: !gone,
						away: true,
					});
				}
				// a choice that could not be carried out stays told, also while both boxes answer
				else if (!this.d.originals.facts(row.uuid)?.chosen)
					this.stuck.delete(row.uuid);
				continue;
			}
			if (row.jobId && active.has(row.jobId)) continue;
			await this.tryToRecover(row);
		}
		for (const uuid of [...this.stuck.keys()])
			if (!this.d.originals.get(uuid)) this.stuck.delete(uuid);
		// Machines that two boxes define, by UUID (a box that is away by its last list)
		if (this.d.machinesAll) {
			const byId = new Map<string, Machine[]>();
			for (const m of await this.d.machinesAll().catch(() => [])) {
				const all = byId.get(m.id) ?? [];
				all.push(m);
				byId.set(m.id, all);
			}
			this.twins = new Map(
				[...byId].filter(
					([, all]) => new Set(all.map((m) => m.box ?? "local")).size > 1,
				),
			);
		}
		// A machine that runs again (or is gone from a box that answers) needs no note; a box that is away says nothing about it
		if (this.d.stateOf)
			for (const n of this.d.originals.notes()) {
				if (n.kind !== "off") continue;
				const state = this.d.stateOf(n.name);
				if (state === "stopped") continue;
				if (state === null && this.d.offline?.(n.box)) continue;
				this.d.originals.dropNote(n.uuid);
			}
	}

	/** Something the owner asked for that is not done: Home asks again, by what the boxes show now. */
	private async ask(
		row: OriginalRow,
		asked: { what: "back" | "delete"; why: string },
	): Promise<void> {
		const why = await sayAsked(this.d.env(row), row, asked).catch(
			(error: unknown) =>
				`You asked to ${asked.what === "back" ? "go back" : "delete the original"}, and ${asked.why}. neod does not do it later by itself, and cannot look now: ${error instanceof Error ? error.message : "?"}`,
		);
		this.stuck.set(row.uuid, { why, asked: asked.what });
	}

	private async tryToRecover(row: OriginalRow): Promise<void> {
		try {
			await this.recover(row);
		} catch (error) {
			this.d.log(
				`the move of ${row.name} could not be taken further: ${error instanceof Error ? error.message : "?"}`,
			);
		}
	}

	/** Whether a box has been away so long that it may be gone for good. */
	private awayLong(box: BoxId): boolean {
		return (
			this.d.offline?.(box) === true &&
			(this.d.awayMs?.(box) ?? 0) >= AWAY_BEFORE_SETTLE_MS
		);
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
			if (
				!row ||
				(row.state === "kept" && !this.d.originals.facts(row.uuid)?.chosen)
			)
				return "carried-on";
			// The machine's own hold, the one a restore and its sweep take too: the recovery and a restore of the machine never work on it
			// at the same time (both act on its disks, definition and UEFI and TPM files). A busy machine is looked at again next time.
			let held: (() => void) | null = null;
			if (this.d.hold) {
				held = await this.d.hold(row.name).catch(() => null);
				if (!held) return "busy";
			}
			try {
				return await this.recoverClaimed(row);
			} finally {
				await this.d
					.relist?.()
					.catch((error: unknown) =>
						this.d.log(
							`the list of machines could not be read: ${error instanceof Error ? error.message : "?"}`,
						),
					);
				held?.();
			}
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
			const now = this.d.originals.get(row.uuid);
			// What the owner asked for is over when a box does not answer, or when neod cannot tell what happened since.
			const asks = now?.state === "going-back" || now?.state === "deleting";
			const silent = error instanceof NeoError && error.code === "UNAVAILABLE";
			if (asks && silent && !this.d.originals.facts(row.uuid)?.chosen)
				askAgain(
					env,
					row,
					now.state === "deleting" ? "delete" : "back",
					await whyStopped(env, row, error),
				);
			const asked = this.d.originals.facts(row.uuid)?.asked;
			if (asked && (silent || error instanceof AskAgainError)) {
				this.d.log(`what was asked for ${row.name} is not done: ${asked.why}`);
				await this.ask(row, asked);
				return "left";
			}
			if (silent && /did not answer in time/.test(error.message)) {
				const why = await whyStopped(env, row, error);
				if (!/ did not answer$/.test(why)) {
					this.stuck.set(row.uuid, {
						why: `${row.name}: ${why}. neod tries that again. "Settle this move" shows what is where and deletes nothing`,
					});
					return "waiting";
				}
			}
			if (silent) {
				const off =
					row.startAfter &&
					(this.d.stateOf?.(row.name) ?? "stopped") === "stopped";
				this.stuck.set(row.uuid, {
					why: `A box is away. neod finishes the move when both boxes answer and decides nothing on a guess. ${row.name} is defined on at most one of them meanwhile${off ? ", and it is off because neod cannot tell where it may run" : ""}. If the box is gone for good, settle the move`,
				});
				return "waiting";
			}
			// not shortened here: what the owner has to do is in the message, and the item cuts its own end
			const said = error instanceof Error ? error.message : "It failed";
			this.stuck.set(row.uuid, {
				// (nothing is said here about what is kept: a step that failed half way may have removed the copy, and the dialog looks.
				// A message that names the button needs no second sentence, which the item would only cut off.)
				why: said.includes('"Settle this move"')
					? said
					: `${said}. "Settle this move" shows what is where and deletes nothing`,
			});
			throw error;
		}
	}

	private async decide(env: MoveEnv, row: OriginalRow): Promise<Recovered> {
		// Both boxes are asked first: with one of them away nothing is decided, nothing is started.
		const there = {
			// (while the move is open, a state that says trouble is written down, also when the other box does not answer)
			from: await (["kept", "going-back", "deleting"].includes(row.state)
				? machineThere(env, env.from, row)
				: originalNow(env, row)),
			to: await machineThere(env, env.to, row),
		};
		const chosen = this.d.originals.facts(row.uuid)?.chosen;
		if (chosen) {
			const [kept, other] =
				chosen === row.fromBox
					? [there.from, there.to]
					: [there.to, there.from];
			if (kept && other) return this.onBoth(env, row);
			if (kept) {
				// The first box was chosen, but it lacks what is on the other box. "Settle this move" says that in its answer, which
				// the owner never got: asked again, not ended here without a word.
				const only =
					chosen === row.fromBox && row.state !== "kept"
						? await onlyOnTarget(env, row)
						: null;
				if (only)
					throw new LastCopyError(
						sayOriginal(
							{
								name: row.name,
								from: env.from.label,
								to: env.to.label,
								state: kept.state,
							},
							only,
						),
					);
				await carryOut(env, row, chosen, null);
				return "finished";
			}
			const label = chosen === row.fromBox ? env.from.label : env.to.label;
			this.stuck.set(row.uuid, {
				why: `You chose to have ${row.name} on ${label}, and it is not defined there, so neod does nothing by itself. "Settle this move" shows what is where and deletes nothing`,
			});
			return "left";
		}
		switch (row.state) {
			case "going-back": {
				// a copy that was shut down before the restart is not told apart from one that was off: say it, as after a move
				try {
					const back = await goBack(env, row, { resumed: true });
					if (!back.started && !back.told)
						noteOff(
							this.d.originals,
							row,
							row.fromBox,
							env.from.label,
							back.stay
								? `Its UEFI and TPM files stay on ${env.to.label} where they were`
								: back.kept
									? `Older UEFI and TPM files are kept on ${env.to.label} in ${back.kept}`
									: "",
						);
					return "carried-on";
				} catch (error) {
					// Refused before anything was deleted: the move is as it was, and no pass takes this up again. No job says why.
					// (Asking the owner again is no refusal, see `recoverClaimed`.)
					if (
						this.d.originals.get(row.uuid)?.state !== "kept" ||
						this.d.originals.facts(row.uuid)?.asked
					)
						throw error;
					const why = error instanceof Error ? error.message : "it failed";
					// it may have been shut down for going back, before the restart or now
					const copy = await machineThere(env, env.to, row).catch(() => null);
					const off =
						copy?.state === "stopped" && !/switched off/.test(why)
							? ". It is switched off there"
							: "";
					this.d.originals.addNote({
						kind: "back",
						uuid: row.uuid,
						name: row.name,
						box: row.toBox,
						text: `${`${why}${/Nothing was deleted/.test(why) ? "" : `. Nothing was deleted, ${row.name} stays on ${env.to.label}`}`.slice(0, 400 - off.length)}${off}`,
					});
					this.stuck.delete(row.uuid);
					this.d.log(`${row.name} did not go back: ${why}`);
					return "left";
				}
			}
			case "deleting":
				await deleteOriginal(env, row);
				return "carried-on";
			case "undoing":
				if ((await undoMove(env, row)) === "restored")
					noteOff(this.d.originals, row, row.fromBox, env.from.label);
				return "undone";
			case "kept":
				return "carried-on";
			default:
				break;
		}
		if (there.to && there.from) return this.onBoth(env, row);
		if (there.to) {
			await finishMove(env, row);
			// the job that was killed after the target started is not seen through: the machine is not started here either
			const target = await machineThere(env, env.to, row);
			if (target?.state === "stopped")
				noteOff(this.d.originals, row, row.toBox, env.to.label);
			return "finished";
		}
		if (!there.from && !row.xml) {
			// The machine is on neither box and the row holds no definition (a row that did not survive a power cut, or a write that was
			// lost). Nothing is deleted on a guess: the disks of the original and of the copy stay, and the owner is told where they are.
			const disks = row.volumes.map((v) => v.volume).join(", ");
			this.stuck.set(row.uuid, {
				why: `The definition of ${row.name} was not kept. neod deleted nothing: its disks${disks ? ` (${disks})` : ""} are on ${env.from.label}${row.targetCreated.length > 0 ? `, and a copy of them is on ${env.to.label}` : ""}. "Settle this move" shows what is on each box and what can be done, and deletes nothing`,
			});
			return "left";
		}
		if ((await undoMove(env, row)) === "restored")
			noteOff(this.d.originals, row, row.fromBox, env.from.label);
		return "undone";
	}

	/** Both boxes define the machine: left alone and told. */
	private async onBoth(env: MoveEnv, row: OriginalRow): Promise<Recovered> {
		// What the first box lacks is written down while both define it: a start there hides it, and the owner may then remove the copy.
		await onlyOnTarget(env, row);
		this.stuck.set(row.uuid, {
			why: `${row.name} is defined on both ${env.from.label} and ${env.to.label}. neod starts neither. Settle it and choose the one to keep`,
		});
		return "left";
	}
}

/** The driver the recovery watches (`vm.watch` sends `resync` when a box comes back). */
export const watchOf =
	(vm: Pick<VmDriver, "watch">) =>
	(listener: (event: { type: string }) => void): (() => void) =>
		vm.watch((event) => listener(event));
