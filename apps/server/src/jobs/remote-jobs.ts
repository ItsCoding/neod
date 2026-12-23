import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BoxStacks } from "@neo/host";
import {
	type AttentionItem,
	type BoxJobStatus,
	type JobStep,
	NeoError,
	type StackApplyResult,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import { DEPLOY_STEPS } from "../stacks/apply.js";
import { stackHref } from "../stacks/attention.js";
import { boxRefusalFrom, boxRefusalText } from "../stacks/box-rules.js";
import { boxOf, type StackBox, type StackBoxes } from "../stacks/boxes.js";
import { finishRevision } from "../stacks/revisions.js";
import { codesOf } from "../stacks/risk.js";
import { settleDeploy } from "../stacks/settle.js";
import { type StackRow, StackStore } from "../stacks/store.js";
import { redact, ValueRedactor } from "./redact.js";
import type { JobService } from "./service.js";
import { isFinal } from "./store.js";

// The server's side of a deploy that a unit on another box does (second-box phase 3). It follows the unit by the job's id over
// any number of connections and restarts, copies its steps and log into the job here, and ends the revision and the job from
// the box's word only (I1). The box decides nothing else: what was checked and approved is this server's record (I10).

const POLL_MS = 1000;
/** A box's log is kept here up to this much. */
const LOG_LIMIT = 8 * 1024 * 1024;
/** Pieces of the log read in one round (a box that always says "more" does not hold the loop). */
const PIECES = 32;
/** The byte of the box's log that was copied last, in the job's folder here. */
const OFFSET = "remote-offset";

type Row = NonNullable<ReturnType<JobService["row"]>>;

export interface RemoteJobsOptions {
	db: Db;
	jobs: JobService;
	boxes: StackBoxes;
	/** The stack's secret values as this server holds them: the box's log goes through them again. */
	secretsOf(stack: StackRow): string[];
	clock(): number;
	pollMs?: number;
	onError?(error: unknown): void;
}

const plain = (text: string): string =>
	// biome-ignore lint/suspicious/noControlCharactersInRegex: the box's text is shown to the owner
	text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ");

const paramsOf = (row: Row) =>
	row.params as { stack: string; stackId: string; rev: number };

/** A deploy (and a rollback) has a revision to end; a start, stop or removal is its job alone. */
const isDeploy = (row: Row): boolean => row.kind === "stack.deploy";

const labelsOf = (row: Row): string[] =>
	row.steps?.map((s) => s.label) ?? [...DEPLOY_STEPS];

export class RemoteJobs {
	private readonly following = new Set<string>();
	private readonly store: StackStore;
	private readonly timers = new Map<
		ReturnType<typeof setTimeout>,
		() => void
	>();
	private stopped = false;
	private readonly links = new Map<string, string>();

	constructor(private readonly o: RemoteJobsOptions) {
		this.store = new StackStore(o.db);
	}

	/** At the server's start, after `jobs.startup()`: every handed-over job is asked for again. */
	startup(): void {
		this.stopped = false;
		for (const row of this.o.jobs.remoteRows()) this.follow(row.id);
	}

	/** A box came or went: what it holds of finished jobs goes (I11). */
	async boxChanged(id: string): Promise<void> {
		const link = this.o.boxes.find(id)?.link ?? "gone";
		if (this.links.get(id) === link) return;
		this.links.set(id, link);
		if (link !== "online") return;
		for (const row of this.o.jobs.remoteRows())
			if (row.box === id) this.follow(row.id);
		try {
			const stacks = this.o.boxes.docker.stacksOf(id as never);
			for (const held of await stacks.list()) {
				const row = this.o.jobs.row(held.id);
				if (row && isFinal(row.state as never) && held.state !== "running")
					await stacks.forget(held.id);
			}
		} catch (error) {
			// asked again at the next change
			this.links.delete(id);
			if (!(error instanceof NeoError)) this.o.onError?.(error);
		}
	}

	stop(): void {
		this.stopped = true;
		for (const [timer, wake] of this.timers) {
			clearTimeout(timer);
			wake();
		}
		this.timers.clear();
	}

	follow(jobId: string): void {
		if (this.stopped || this.following.has(jobId)) return;
		this.following.add(jobId);
		void this.run(jobId)
			.catch((error) => this.o.onError?.(error))
			.finally(() => this.following.delete(jobId));
	}

	private pause(): Promise<void> {
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.timers.delete(timer);
				resolve();
			}, this.o.pollMs ?? POLL_MS);
			timer.unref?.();
			this.timers.set(timer, resolve);
		});
	}

	private async run(id: string): Promise<void> {
		while (!this.stopped) {
			const row = this.o.jobs.row(id);
			if (!row?.remote || !row.box || isFinal(row.state as never)) return;
			const box = this.o.boxes.find(row.box);
			if (!box) {
				this.end(
					row,
					"interrupted",
					"The computer it ran on was removed",
					null,
				);
				return;
			}
			// `job.*` are answered by a box on another release too, so a box that is being updated is still followed
			const reachable = box.link === "online" || box.link === "mismatch";
			try {
				if (reachable && (await this.look(row, box))) return;
				if (!reachable) this.waiting(row, box);
			} catch (error) {
				if (this.stopped) return;
				this.waiting(row, box);
				if (!(error instanceof NeoError)) this.o.onError?.(error);
			}
			await this.pause();
		}
	}

	/** One look at the box's job; true when it is settled. */
	private async look(row: Row, box: StackBox): Promise<boolean> {
		const stacks = this.o.boxes.docker.stacksOf(box.id);
		const cancel = row.remote === "cancel";
		// a box that has nothing it can stop under this id is still asked how the job stands
		const stop = () =>
			stacks.cancel(row.id).catch((error) => {
				if (!(error instanceof NeoError && error.code === "NOT_FOUND"))
					throw error;
			});
		if (cancel) await stop();
		let status = await stacks.status(row.id);
		if (status.state === "unknown") {
			// this server's job may still be sending it
			if (await this.o.jobs.working(row.id)) return false;
			// The box never heard of it. A cancel leaves its word there, so a start that is still under way cannot run later.
			await stop();
			status = await stacks.status(row.id);
			if (status.state === "unknown") return false;
			if (status.state === "cancelled" && !cancel)
				status = { ...status, state: "interrupted", step: null };
		}
		if (this.stopped) return false;
		try {
			await this.copyLog(row, stacks);
		} catch (error) {
			// a log this server cannot read does not keep the job from ending
			if (!(error instanceof NeoError && error.code === "INTERNAL"))
				throw error;
		}
		if (status.state === "running") {
			this.progress(row, status);
			return false;
		}
		this.settle(row, box, status);
		await stacks.forget(row.id).catch(() => {});
		return true;
	}

	/** The job's own steps here, filled up to where the box's unit is. */
	private stepsAt(
		row: Row,
		step: number | null,
		state: JobStep["state"],
	): JobStep[] {
		return labelsOf(row).map((label, i) => ({
			label,
			state: step === null || i > step ? "pending" : i < step ? "done" : state,
		}));
	}

	/** What the box says, with the values this server holds for the stack and what looks like a secret taken out. */
	private redactorOf(row: Row): (text: string) => string {
		const stack = this.store.byId(paramsOf(row).stackId);
		const values = new ValueRedactor();
		if (stack) values.learn(this.o.secretsOf(stack));
		return (text) => redact(values.apply(plain(text)));
	}

	/**
	 * For the names of images, which a rollback pins later: only the stack's values, and not one the compose file itself
	 * says (a password `postgres` would take the name out of `postgres:16`; what the file says is no secret to it).
	 */
	private imageRedactorOf(row: Row, composeText: string) {
		const stack = this.store.byId(paramsOf(row).stackId);
		const values = new ValueRedactor();
		if (stack)
			values.learn(
				this.o.secretsOf(stack).filter((v) => !composeText.includes(v)),
			);
		return (text: string) => values.apply(text);
	}

	private progress(row: Row, status: BoxJobStatus): void {
		const next = {
			state: "running" as const,
			progress: status.percent === null ? null : Math.round(status.percent),
			message:
				row.remote === "cancel"
					? "Cancelling"
					: this.redactorOf(row)(status.message),
			steps: this.stepsAt(row, status.step, "running"),
		};
		if (
			row.state === "running" &&
			row.progress === next.progress &&
			row.message === next.message &&
			JSON.stringify(row.steps) === JSON.stringify(next.steps)
		)
			return;
		this.o.jobs.followed(row.id, next);
	}

	private waiting(row: Row, box: StackBox): void {
		const message = `Waiting for ${box.name}`;
		if (row.message !== message)
			this.o.jobs.followed(row.id, { state: "running", message });
	}

	private async copyLog(row: Row, stacks: BoxStacks): Promise<void> {
		const path = join(this.o.jobs.dirOf(row.id), OFFSET);
		let from = 0;
		try {
			from = Number(readFileSync(path, "utf8")) || 0;
		} catch {
			// nothing was copied yet
		}
		const clean = this.redactorOf(row);
		for (let piece = 0; piece < PIECES && from < LOG_LIMIT; piece++) {
			const got = await stacks.log(row.id, from);
			// an offset that does not move forward ends it
			if (got.next <= from) return;
			const lines = clean(got.text).split("\n");
			if (lines.at(-1) === "") lines.pop();
			for (const line of lines) this.o.jobs.appendLog(row.id, line);
			from = got.next;
			if (from >= LOG_LIMIT)
				this.o.jobs.appendLog(row.id, "The rest of the log is not kept here.");
			writeFileSync(path, String(from), { mode: 0o600 });
			if (!got.more) return;
		}
	}

	/** Ends the revision, then the job: from here on a second look changes nothing. */
	private settle(row: Row, box: StackBox, status: BoxJobStatus): void {
		if (status.state === "succeeded") {
			if (isDeploy(row)) this.succeeded(row, status.result ?? null);
			else this.done(row, status.result ?? null);
			return;
		}
		if (status.state === "cancelled") {
			this.end(row, "cancelled", "Cancelled", status.step);
			return;
		}
		const p = paramsOf(row);
		if (status.state === "failed") {
			const refusal = boxRefusalFrom(status.message);
			const message = refusal
				? boxRefusalText(refusal, {
						box: box.name,
						thisName: this.o.boxes.thisName(),
					})
				: this.redactorOf(row)(status.message) || "It failed on that computer";
			this.end(row, "failed", message, status.step);
			return;
		}
		const where =
			status.step === null
				? "before it started there"
				: `at «${labelsOf(row)[status.step] ?? "a step"}»`;
		this.end(
			row,
			"interrupted",
			isDeploy(row)
				? `The deploy of ${p.stack} on ${box.name} was cut off ${where}. Deploy again or roll back.`
				: row.kind === "stack.delete"
					? `The removal of ${p.stack} from ${box.name} was cut off ${where}. Delete it again.`
					: `«${labelsOf(row)[0]}» of ${p.stack} on ${box.name} was cut off ${where}. Try it again.`,
			status.step,
		);
	}

	/** A start, stop or removal that the box says is done. Nothing of its answer but its note is used. */
	private done(row: Row, result: BoxJobStatus["result"] | null): void {
		const params = row.params as { stack: string; action?: string };
		this.o.jobs.followed(row.id, {
			state: "succeeded",
			progress: 100,
			message: result?.note ? this.redactorOf(row)(result.note) : "",
			steps: labelsOf(row).map((label) => ({ label, state: "done" as const })),
			result: {
				stack: params.stack,
				...(params.action ? { action: params.action } : {}),
			},
		});
	}

	private succeeded(row: Row, result: BoxJobStatus["result"] | null): void {
		const p = paramsOf(row);
		const revision = this.store.revision(p.stackId, p.rev);
		const riskKeys = revision?.riskKeys ?? [];
		const clean = this.redactorOf(row);
		const image = this.imageRedactorOf(row, revision?.composeText ?? "");
		const done: StackApplyResult = (result && {
			...result,
			images: result.images.map((i) => ({
				service: image(i.service),
				image: image(i.image),
				digest: i.digest === null ? null : image(i.digest),
			})),
			filesChanged: result.filesChanged && {
				...result.filesChanged,
				entries: result.filesChanged.entries.map((entry) => ({
					...entry,
					path: clean(entry.path),
				})),
			},
			filesNote: result.filesNote === null ? null : clean(result.filesNote),
			note: result.note === null ? null : clean(result.note),
		}) ?? {
			images: [],
			filesCommit: null,
			filesChanged: null,
			filesNote: null,
			note: null,
			durationMs: Math.max(0, this.o.clock() - (revision?.at ?? row.createdAt)),
			step: "Verify",
		};
		// what was checked and approved is this server's record from the plan, never the box's answer
		settleDeploy(
			this.o.db,
			p,
			{
				result: done,
				plan: {
					risks: codesOf(riskKeys),
					riskKeys,
					overrideText: revision?.overrideText ?? "",
					commit: revision?.commit ?? null,
				},
			},
			this.o.clock(),
		);
		this.o.jobs.followed(row.id, {
			state: "succeeded",
			progress: 100,
			message: "",
			steps: DEPLOY_STEPS.map((label) => ({ label, state: "done" as const })),
			result: {
				rev: p.rev,
				result: "succeeded",
				images: done.images,
				risks: codesOf(riskKeys),
				riskKeys,
				durationMs: done.durationMs,
				...(done.note ? { note: done.note } : {}),
			},
		});
	}

	private end(
		row: Row,
		state: "failed" | "cancelled" | "interrupted",
		message: string,
		step: number | null,
	): void {
		const p = paramsOf(row);
		const stack = isDeploy(row) ? this.store.byId(p.stackId) : null;
		if (stack)
			finishRevision(
				this.store,
				stack,
				p.rev,
				{ result: state, note: message.slice(0, 500) },
				this.o.clock(),
			);
		this.o.jobs.followed(row.id, {
			state,
			message: message.slice(0, 500),
			steps: this.stepsAt(row, step, "failed"),
		});
	}

	/** I7: a deploy on another box that was cut off and not done again since. */
	attention(): AttentionItem[] {
		const items: AttentionItem[] = [];
		for (const stack of this.store.list()) {
			if (boxOf(stack) === "local") continue;
			const last = this.store.latestRevision(stack.id);
			if (last?.result !== "interrupted") continue;
			items.push({
				id: `stack-cut-off:${stack.name}`,
				level: "error",
				title: `The last deploy of ${stack.name} was cut off`,
				detail: last.note ?? "Deploy again or roll back.",
				href: stackHref(stack.name, "deployments"),
			});
		}
		return items;
	}
}
