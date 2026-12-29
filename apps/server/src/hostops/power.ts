import { randomUUID } from "node:crypto";
import type { HelperClient } from "@neo/host";
import {
	type AttentionItem,
	appsOfJob,
	BoxId,
	type BoxView,
	HostPowerAction,
	hostStopOf,
	type JobView,
	jobWords,
	NeoError,
	type PowerImpact,
	type PowerJob,
	type PowerNote,
	PowerPhase,
	type PowerRun,
	type PowerStartInput,
	type PowerStatus,
} from "@neo/shared";
import { z } from "zod";
import { mismatchRefusal } from "../boxes/mismatch.js";
import type { Db } from "../db/open.js";
import type { RestartGate, Sees } from "../host-settings/gate.js";
import type { JobService } from "../jobs/service.js";
import {
	type StopMachines,
	startAgain,
	stopAll,
} from "../machines/stop-all.js";
import { messageOf } from "../message-of.js";
import type { BoxExpectations } from "./expect.js";
import type { HostFacts } from "./facts.js";
import { kept } from "./kept.js";
import { type LockFacts, type PowerNetwork, powerRules } from "./rules.js";

// Restarts and switches off this server or a second box. The server drives it, not the browser: a closed tab never leaves half of the
// machines stopped. In this order: backups end cleanly, machines shut down, the host is told. Until the last step it can be cancelled,
// and when it fails exactly the machines it stopped are started again. One run at a time, for all computers together.
//
// What root is doing is judged by the root helper of the computer itself, at the moment it is told; what is said here before is for the
// owner to know early.

/** How long a backup has to end after it was cancelled (one of a machine merges its disk back first). */
const JOBS_MS = 2 * 60_000;
/** So long is waited for a short piece of work on a machine that has just gone off (the CD of its first start is taken out). */
const WORK_MS = 20_000;
const WORK_POLL_MS = 500;
/** After the helper took it the host is gone within seconds. This long without: it did not happen. */
const GONE_MS = 10 * 60_000;
/** A box that was restarted is back by then, or something is wrong. */
const BACK_MS = 10 * 60_000;
/** The connection was lost with the order on its way: this long until it is said that nobody knows. */
const UNKNOWN_MS = 60_000;

/** What was asked of the root helper of this server got no answer: too slow, or it ended in the middle. */
const unsure = (error: unknown) => {
	const text =
		error instanceof NeoError && error.code === "UNAVAILABLE"
			? error.message
			: "";
	return {
		late: / did not answer in time$/.test(text),
		gone: /^neo-helper is not running/.test(text),
	};
};

const endedText = (jobs: readonly string[]): string =>
	jobs.length === 0
		? ""
		: `Already ended, and not finished: ${jobs.join(", ")}.`;

const LOST = /(?:did not answer in time|closed the connection|is offline)$/;

/** Who asks, and from where. */
export interface PowerWho {
	network: PowerNetwork;
	address: string;
	sees: Sees;
	audit(
		action: string,
		target: string,
		detail: Record<string, unknown>,
		box: BoxId,
	): void;
}

export interface PowerDeps {
	db: Db;
	clock: () => number;
	/** All computers, this server ("local") first. */
	boxes(): BoxView[];
	facts: Pick<HostFacts, "read" | "known">;
	helper(box: BoxId): Pick<HelperClient, "call">;
	jobs: Pick<
		JobService,
		"list" | "activeOn" | "remoteRows" | "cancel" | "ended" | "addStartGuard"
	>;
	gate: Pick<RestartGate, "hold" | "holding" | "work">;
	/** Without machines: null. */
	machines(box: BoxId): StopMachines | null;
	containers(box: BoxId): Promise<number | null>;
	/** What else is under way on a computer that a stop would cut, a sentence each. `again`: right before the host is told. */
	work(box: BoxId, sees: Sees, again: boolean): string[];
	/** An operation on a machine there. Many are over in a moment, so the run waits a little for it at the end. */
	machineWork(box: BoxId, sees: Sees): string | null;
	/** This server only. */
	lock(): Promise<LockFacts | null>;
	unlockProblem(): Promise<string | null>;
	notes(action: HostPowerAction): Promise<PowerNote[]>;
	expect: BoxExpectations;
	onError(what: string, error: unknown): void;
	timing?: Partial<
		Record<
			"jobsMs" | "workMs" | "goneMs" | "backMs" | "unknownMs" | "pollMs",
			number
		>
	>;
}

/** What the database keeps while a run is going: enough to say after a crash what was stopped. */
const KeptRun = z.strictObject({
	id: z.string(),
	box: BoxId,
	name: z.string(),
	action: HostPowerAction,
	phase: PowerPhase,
	startedAt: z.number(),
	stopped: z.array(z.string()),
	bootId: z.string().nullable(),
});

interface Run extends z.infer<typeof KeptRun> {
	state: PowerRun["state"];
	endedAt: number | null;
	text: string;
	/** neod ended in the middle of it. */
	interrupted: boolean;
	cancel: AbortController;
	force: AbortController;
	/** An unlock environment that is not in order was known at the start, and the owner has a keyboard for it. */
	keyboard: boolean;
	/** The jobs that were ended for it, in the owner's words. */
	ended: string[];
	audit: PowerWho["audit"];
}

class Cancelled extends Error {}

const sentence = (text: string): string =>
	/[.!?]$/.test(text) ? text : `${text}.`;
const WORDS: Record<HostPowerAction, { noun: string; done: string }> = {
	reboot: { noun: "restart", done: "restarted" },
	poweroff: { noun: "switch-off", done: "switched off" },
};
const minutes = (ms: number): string => {
	const n = Math.max(1, Math.round(ms / 60_000));
	return n === 1 ? "1 minute" : `${n} minutes`;
};
const sameName = (a: string, b: string): boolean =>
	a.trim().toLowerCase() === b.trim().toLowerCase();

export class PowerService {
	private run: Run | null = null;
	/** A single order that is not a run (`direct`) is on its way. */
	private ordering = false;
	private readonly store;

	constructor(private readonly d: PowerDeps) {
		this.store = kept(d.db, d.clock, "ops.power.run", KeptRun);
	}

	private wait(ms: number, signal?: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			const timer = setTimeout(done, ms);
			timer.unref?.();
			function done() {
				clearTimeout(timer);
				signal?.removeEventListener("abort", done);
				resolve();
			}
			signal?.addEventListener("abort", done, { once: true });
			if (signal?.aborted) done();
		});
	}
	private ms(name: keyof NonNullable<PowerDeps["timing"]>, usual: number) {
		return this.d.timing?.[name] ?? usual;
	}

	/** A run is going, or an order was just given. */
	busy(): boolean {
		return this.ordering || this.run?.state === "running";
	}
	/** Whether a computer is on its way down or up by the owner's word: what is missing there is no fault. */
	covers(box: BoxId): boolean {
		return (
			(this.run?.state === "running" && this.run.box === box) ||
			this.d.expect.get(box) !== null
		);
	}

	/**
	 * Why nothing is started on a box now: its machines are being shut down, or it was told to go. While jobs still end there, a backup
	 * may have to start its machine again. On this server the gate holds every change back.
	 */
	goingDown(box: BoxId): string | null {
		const { run } = this;
		return run?.state === "running" &&
			run.box === box &&
			box !== "local" &&
			run.phase !== "jobs"
			? `${run.name} is about to be restarted or switched off`
			: null;
	}

	private boxOf(id: BoxId): BoxView {
		const box = this.d.boxes().find((b) => b.id === id);
		if (!box) throw new NeoError("NOT_FOUND", "There is no such box");
		return box;
	}

	/** The jobs a stop of this computer ends. One that works on two computers counts for both. */
	private jobsOf(box: BoxId): JobView[] {
		if (box !== "local") return this.d.jobs.activeOn(box);
		// what a box does in a unit of its own goes on there
		const elsewhere = new Set(this.d.jobs.remoteRows().map((row) => row.id));
		return this.d.jobs
			.list({ active: true })
			.filter((job) => !elsewhere.has(job.id));
	}

	/** What the root helper there has begun and not finished. A helper that does not say it is asked again at the order itself. */
	private async rootWork(box: BoxId) {
		const pong = await this.d
			.helper(box)
			.call("helper.ping", {})
			.catch(() => null);
		return pong?.atWork ?? [];
	}

	private jobText(job: JobView, sees: Sees): string {
		return job.target && appsOfJob(job.kind).every(sees)
			? `${jobWords(job.kind)}: ${job.target}`
			: jobWords(job.kind);
	}

	async impact(
		box: BoxId,
		action: HostPowerAction,
		who: Pick<PowerWho, "network" | "address" | "sees">,
	): Promise<PowerImpact> {
		const target = this.boxOf(box);
		const own = box === "local";
		const online = own || target.link === "online";
		const facts = online
			? await this.d.facts.read(box).catch(() => null)
			: this.d.facts.known(box);
		const [lock, unlockProblem, extra, containers, atWork] = await Promise.all([
			own ? this.d.lock() : null,
			own ? this.d.unlockProblem() : null,
			own ? this.d.notes(action) : [],
			online ? this.d.containers(box).catch(() => null) : null,
			online ? this.rootWork(box) : [],
		]);
		const others = this.d.boxes().filter((b) => b.id !== "local");
		const rules = powerRules({
			action,
			own,
			name: target.name,
			network: who.network,
			address: who.address,
			virtual: facts?.virtual ?? null,
			canWake: target.canWake,
			lock,
			unlockProblem,
			boxEncrypted: own ? false : (facts?.rootEncrypted ?? null),
			othersOn: own
				? others.filter((b) => b.link === "online").map((b) => b.name)
				: [],
		});

		const jobs = hostStopOf(this.jobsOf(box));
		const blockers: PowerImpact["blockers"] = [];
		const block = (text: string, href: string | null = null) => {
			if (!blockers.some((b) => b.text === text))
				blockers.push({ text: sentence(text), href });
		};
		if (this.busy()) block("A restart or a switch-off is already under way");
		else if (own && this.d.gate.holding())
			block("neod is about to restart. Try again in a moment");
		if (!own && target.link === "mismatch")
			block(mismatchRefusal(target), "/settings/boxes");
		else if (!online)
			block(`${target.name} does not answer`, "/settings/boxes");
		for (const text of rules.refused) block(text);
		for (const job of jobs.forbid)
			block(
				`${this.jobText(job, who.sees)}. A stop in the middle would leave it half done; wait until it is over`,
			);
		for (const run of facts?.runs ?? [])
			block(`${run.text}. Wait until it is over`);
		for (const text of this.d.work(box, who.sees, false)) block(text);
		const onMachine = this.d.machineWork(box, who.sees);
		if (onMachine) block(onMachine);
		// named only where nothing above says it in better words
		const busy = atWork.find((work) => !work.stuck);
		if (busy && blockers.length === 0)
			block(
				`The root helper is in the middle of a change to ${own ? "this server" : target.name} (${busy.op}). Wait until it is over`,
			);

		const machines = this.d.machines(box)?.running() ?? [];
		const line = (job: JobView): PowerJob => ({
			text: this.jobText(job, who.sees),
			percent: job.progress,
		});
		return {
			box,
			name: target.name,
			action,
			network: who.network,
			remote: who.network !== "lan",
			assumed: rules.assumed,
			notes: [
				// a start that would fail comes before everything else
				...extra.filter((note) => note.tone === "danger"),
				...rules.notes,
				...atWork
					.filter((work) => work.stuck)
					.map((work) => ({
						tone: "danger" as const,
						text: `The root helper has been in the middle of a change to ${own ? "this server" : target.name} for ${minutes(this.d.clock() - work.since)} (${work.op}) and does not seem to finish. A stop cuts it off.`,
					})),
				...extra.filter((note) => note.tone !== "danger"),
			],
			needs: rules.needs,
			blockers,
			machines: {
				count: machines.length,
				names: who.sees("machines") ? machines : null,
			},
			containers,
			terminals: facts?.terminals ?? null,
			stopFirst: jobs.stopFirst.map(line),
			cut: jobs.cut.map(line),
			unlock: lock && { page: lock.page, node: lock.node },
		};
	}

	/** Everything that can be refused is refused here, before the password is asked for. */
	async check(input: PowerStartInput, who: PowerWho): Promise<PowerImpact> {
		const impact = await this.impact(input.box, input.action, who);
		const [blocker] = impact.blockers;
		if (blocker) throw new NeoError("CONFLICT", blocker.text);
		if (!sameName(input.confirmName, impact.name))
			throw new NeoError(
				"INVALID",
				`Type the name of the computer to confirm: ${impact.name}`,
			);
		for (const need of impact.needs)
			if (!input.acks.includes(need.ack))
				throw new NeoError("INVALID", `Tick this first: ${need.text}`);
		return impact;
	}

	async start(input: PowerStartInput, who: PowerWho): Promise<PowerRun> {
		const impact = await this.check(input, who);
		const facts = this.d.facts.known(input.box);
		// nothing is waited for from here to the hold
		if (this.busy())
			throw new NeoError(
				"CONFLICT",
				"A restart or a switch-off is already under way",
			);
		const own = input.box === "local";
		const letGo = own
			? this.d.gate.hold(
					`This server is about to ${input.action === "reboot" ? "restart" : "be switched off"}. Nothing new starts now.`,
				)
			: this.holdBox(input.box, impact.name);
		const run: Run = {
			id: randomUUID(),
			box: input.box,
			name: impact.name,
			action: input.action,
			phase: "jobs",
			state: "running",
			startedAt: this.d.clock(),
			endedAt: null,
			text: "Getting ready.",
			stopped: [],
			bootId: facts?.bootId ?? null,
			interrupted: false,
			cancel: new AbortController(),
			force: new AbortController(),
			keyboard: impact.needs.some((need) => need.ack === "keyboard"),
			ended: [],
			audit: who.audit,
		};
		this.run = run;
		this.keep(run);
		this.note(run, "requested", {
			network: who.network,
			machines: impact.machines.count,
			containers: impact.containers,
		});
		void this.drive(run)
			.catch((error) => this.d.onError("a restart or switch-off", error))
			.finally(letGo);
		return this.view(run, who.sees);
	}

	/** Nothing new starts on a box that is about to go. */
	private holdBox(box: BoxId, name: string): () => void {
		return this.d.jobs.addStartGuard((_kind, boxes) =>
			boxes.includes(box)
				? `busy: ${name} is about to be restarted or switched off`
				: null,
		);
	}

	private keep(run: Run): void {
		const { id, box, name, action, phase, startedAt, stopped, bootId } = run;
		this.store.set({
			id,
			box,
			name,
			action,
			phase,
			startedAt,
			stopped,
			bootId,
		});
	}

	private note(
		run: Run,
		what: string,
		detail: Record<string, unknown> = {},
	): void {
		run.audit(
			`ops.power.${run.action}.${what}`,
			run.box === "local" ? "host" : run.name,
			detail,
			run.box,
		);
	}

	private end(run: Run, state: PowerRun["state"], text: string): void {
		run.state = state;
		run.text = text;
		run.endedAt = this.d.clock();
		this.store.clear();
	}

	private async drive(run: Run): Promise<void> {
		const machines = this.d.machines(run.box);
		try {
			await this.endJobs(run);
			if (machines) await this.stopMachines(run, machines);
			await this.lastLook(run);
			run.phase = "host";
			run.text = `${run.name} is told to ${run.action === "reboot" ? "restart" : "switch off"}.`;
			this.keep(run);
			if (run.box === "local") await this.tellHost(run);
			else await this.tellBox(run);
		} catch (error) {
			if (error instanceof Cancelled) {
				this.note(run, "cancelled");
				this.end(
					run,
					"cancelled",
					[
						run.stopped.length > 0
							? `Cancelled. ${run.name} stays on; the machines that were stopped are off.`
							: `Cancelled. ${run.name} stays on.`,
						endedText(run.ended),
					]
						.filter(Boolean)
						.join(" "),
				);
				return;
			}
			const why = sentence(messageOf(error));
			this.note(run, "failed", { why });
			run.text = why;
			const again = await this.bringBack(run, machines);
			this.end(run, "failed", again ? `${why} ${again}` : why);
		}
	}

	private async endJobs(run: Run): Promise<void> {
		const { stopFirst } = hostStopOf(this.jobsOf(run.box));
		if (stopFirst.length === 0) return;
		run.text =
			stopFirst.length === 1
				? "A job is being ended cleanly."
				: `${stopFirst.length} jobs are being ended cleanly.`;
		const until = this.wait(this.ms("jobsMs", JOBS_MS), run.cancel.signal);
		const left = new Set(stopFirst);
		const ended = Promise.all(
			stopFirst.map(async (job) => {
				// over by now (CONFLICT), or it cannot be cancelled: how it goes on is seen below
				const told = await this.d.jobs.cancel(job.id).then(
					() => true,
					() => false,
				);
				await this.d.jobs.ended(job.id);
				left.delete(job);
				if (told) run.ended.push(jobWords(job.kind));
			}),
		);
		await Promise.race([until, ended]);
		if (run.cancel.signal.aborted) throw new Cancelled();
		if (left.size > 0)
			throw new NeoError(
				"CONFLICT",
				[
					`A job did not end in time (${[...left].map((job) => jobWords(job.kind)).join(", ")}).`,
					endedText(run.ended),
					"No machine was stopped",
				]
					.filter(Boolean)
					.join(" "),
			);
	}

	private async stopMachines(run: Run, machines: StopMachines): Promise<void> {
		run.phase = "machines";
		run.text = "Looking at the machines.";
		this.keep(run);
		const off = new Set<string>();
		const progress = () => {
			const left = run.stopped.length - off.size;
			run.text = `Shutting down the machines: ${off.size} of ${run.stopped.length} ${left === 0 ? "are off." : "are off so far."}`;
		};
		const { forced } = await stopAll(machines, {
			signal: run.cancel.signal,
			force: run.force.signal,
			onStopping: (names) => {
				run.stopped = [...names];
				progress();
				// before anything is asked of them
				this.keep(run);
			},
			onStopped: (name) => {
				off.add(name);
				progress();
			},
			onError: (name, error) => this.d.onError(`shutting down ${name}`, error),
		});
		if (run.cancel.signal.aborted) throw new Cancelled();
		if (forced.length > 0)
			this.note(run, "forced", { machines: forced.length });
	}

	private async endMachineWork(run: Run): Promise<void> {
		const work = () => this.d.machineWork(run.box, () => false);
		const end = Date.now() + this.ms("workMs", WORK_MS);
		while (work() && Date.now() < end) {
			run.text = "Waiting until the work on a machine is over.";
			await this.wait(this.ms("pollMs", WORK_POLL_MS), run.cancel.signal);
			if (run.cancel.signal.aborted) throw new Cancelled();
		}
		const left = work();
		if (left) throw new NeoError("CONFLICT", left);
	}

	/** The machines took minutes: what may have begun meanwhile is looked for again. */
	private async lastLook(run: Run): Promise<void> {
		await this.endMachineWork(run);
		const jobs = hostStopOf(this.jobsOf(run.box));
		const [job] = [...jobs.forbid, ...jobs.stopFirst];
		if (job)
			throw new NeoError(
				"CONFLICT",
				`Meanwhile a job began (${jobWords(job.kind)})`,
			);
		const [work] = this.d.work(run.box, () => false, true);
		if (work) throw new NeoError("CONFLICT", work);
		// a new kernel may have come while the machines went down. What the owner has a keyboard ready for is no news
		if (run.box === "local" && !run.keyboard) {
			const problem = await this.d.unlockProblem();
			if (problem) throw new NeoError("CONFLICT", problem);
		}
		if (run.cancel.signal.aborted) throw new Cancelled();
	}

	private op(action: HostPowerAction) {
		return action === "reboot"
			? ("system.reboot" as const)
			: ("system.poweroff" as const);
	}

	private async tellHost(run: Run): Promise<void> {
		this.note(run, "sent");
		let wait = this.ms("goneMs", GONE_MS);
		run.text = await this.d
			.helper("local")
			.call(this.op(run.action), {})
			.then(
				() =>
					run.action === "reboot"
						? "This server is restarting."
						: "This server is switching off.",
				(error) => {
					// no answer is no refusal: the order may have been taken, and then no machine is started on a server that goes down
					const { late, gone } = unsure(error);
					if (!late && !gone) throw error;
					if (gone) wait = this.ms("unknownMs", UNKNOWN_MS);
					return `This server was told to ${run.action === "reboot" ? "restart" : "switch off"}, and no answer came. Waiting to see what it does.`;
				},
			);
		// neod ends with the host; the next start says how it went
		await this.wait(wait);
		throw new NeoError(
			"UNAVAILABLE",
			`This server was told to ${run.action === "reboot" ? "restart" : "switch off"}, but it is still on`,
		);
	}

	private async tellBox(run: Run): Promise<void> {
		const { box, name, action } = run;
		const facts = await this.d.facts.read(box).catch(() => null);
		run.bootId = facts?.bootId ?? run.bootId;
		this.note(run, "sent");
		this.d.expect.set(box, {
			action,
			bootId: run.bootId,
			asksPassword: (facts ?? this.d.facts.known(box))?.rootEncrypted ?? null,
		});
		try {
			await this.d.helper(box).call(this.op(action), {});
		} catch (error) {
			if (!this.lost(error, box)) {
				this.d.expect.clear(box);
				throw error;
			}
			run.text = `The connection to ${name} was lost in this moment. Waiting to see what it does.`;
			const seen = await this.awaitBack(run, this.ms("unknownMs", UNKNOWN_MS));
			if (seen === "back") return this.isBack(run);
			if (seen === "stayed" || this.boxOf(box).link === "online") {
				this.d.expect.clear(box);
				throw new NeoError(
					"UNAVAILABLE",
					`${name} did not take the ${WORDS[action].noun}`,
				);
			}
			this.note(run, "unknown");
			this.end(
				run,
				"unknown",
				`It is not known whether ${name} took the ${WORDS[action].noun}. It does not answer.`,
			);
			return;
		}
		if (action === "poweroff")
			return this.end(run, "done", `${name} was switched off.`);
		run.phase = "back";
		run.text = `${name} is restarting.`;
		this.keep(run);
		const seen = await this.awaitBack(run, this.ms("backMs", BACK_MS));
		if (seen === "back") return this.isBack(run);
		if (seen === "stayed")
			throw new NeoError("UNAVAILABLE", `${name} did not restart`);
		// the machines there cannot be started: nobody answers
		this.note(run, "failed", { why: "not back" });
		this.end(
			run,
			"failed",
			`${name} has not come back within ${Math.round(this.ms("backMs", BACK_MS) / 60_000)} minutes.`,
		);
	}

	private isBack(run: Run): void {
		const seconds = Math.round((this.d.clock() - run.startedAt) / 1000);
		this.note(run, "done", { seconds });
		this.end(
			run,
			"done",
			`${run.name} is back after ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.`,
		);
	}

	private lost(error: unknown, box: BoxId): boolean {
		return (
			error instanceof NeoError &&
			error.code === "UNAVAILABLE" &&
			(LOST.test(error.message) || this.boxOf(box).link !== "online")
		);
	}

	/** Waits for the box to answer from another start of its host. */
	private async awaitBack(
		run: Run,
		ms: number,
	): Promise<"back" | "stayed" | null> {
		const until = this.d.clock() + ms;
		while (this.d.clock() < until) {
			await this.wait(this.ms("pollMs", 2000));
			// removed meanwhile, or somebody else saw it first
			if (!this.d.boxes().some((b) => b.id === run.box)) return null;
			const before = this.d.expect.get(run.box);
			if (this.boxOf(run.box).link !== "online") continue;
			const facts = await this.d.facts.read(run.box).catch(() => null);
			if (!facts) continue;
			if (!before)
				return facts.bootId !== null && facts.bootId === run.bootId
					? "stayed"
					: "back";
			const seen = this.d.expect.seen(run.box, facts.bootId);
			if (seen) return seen;
		}
		return null;
	}

	/** Starts exactly the machines this run stopped. Answers what to say about it. */
	private async bringBack(
		run: Run,
		machines: StopMachines | null,
	): Promise<string> {
		if (!machines || run.stopped.length === 0) return "";
		const { started, failed, going } = await startAgain(
			machines,
			run.stopped,
			(name, error) => this.d.onError(`starting ${name} again`, error),
		);
		run.stopped = [...failed, ...going];
		const count = (n: number) => (n === 1 ? "1 machine" : `${n} machines`);
		return [
			started.length > 0 ? `${count(started.length)} started again.` : "",
			failed.length > 0
				? `${count(failed.length)} could not be started again.`
				: "",
			going.length > 0
				? `${count(going.length)} still shutting down and left alone.`
				: "",
		]
			.filter(Boolean)
			.join(" ");
	}

	private running(id: string): Run {
		const run = this.run;
		if (run?.id !== id) throw new NeoError("NOT_FOUND", "There is no such run");
		if (run.state !== "running")
			throw new NeoError("CONFLICT", "This run is over");
		return run;
	}

	cancel(id: string): void {
		const run = this.running(id);
		if (run.phase !== "jobs" && run.phase !== "machines")
			throw new NeoError(
				"CONFLICT",
				`It is too late to cancel: ${run.name} was told already`,
			);
		run.cancel.abort();
	}

	/** Does not wait for the machines any longer: their power is taken away. */
	forceMachines(id: string, who: PowerWho): void {
		const run = this.running(id);
		if (run.phase !== "machines")
			throw new NeoError("CONFLICT", "No machine is being shut down now");
		who.audit(
			`ops.power.${run.action}.force`,
			run.box === "local" ? "host" : run.name,
			{},
			run.box,
		);
		run.force.abort();
	}

	/**
	 * After a cancel, or a neod that ended in the middle: the machines of the run that is over. Answers at once; one that is still going
	 * down is waited for, which takes minutes.
	 */
	startMachines(id: string, who: PowerWho): PowerRun {
		const run = this.run;
		if (run?.id !== id) throw new NeoError("NOT_FOUND", "There is no such run");
		if (!this.canStartAgain(run) || this.ordering)
			throw new NeoError("CONFLICT", "There is nothing to start again");
		this.ordering = true;
		who.audit(
			"ops.power.machines.start",
			run.box === "local" ? "host" : run.name,
			{ machines: run.stopped.length },
			run.box,
		);
		run.text = "Starting the machines again.";
		void this.bringBack(run, this.d.machines(run.box))
			.then((text) => {
				run.text = text;
				run.interrupted = run.interrupted && run.stopped.length > 0;
				if (!run.interrupted) this.store.clear();
			})
			.catch((error) => this.d.onError("starting the machines again", error))
			.finally(() => {
				this.ordering = false;
			});
		return this.view(run, who.sees);
	}

	private canStartAgain(run: Run): boolean {
		return (
			run.state !== "running" &&
			run.state !== "done" &&
			run.state !== "unknown" &&
			run.stopped.length > 0
		);
	}

	/**
	 * One order without the steps before it: the restart in Updates and the buttons of Settings > Boxes. Nothing may be in the way, no
	 * backup either, and nothing may have to be ticked or typed. `order` gives it.
	 */
	async direct(
		box: BoxId,
		action: HostPowerAction,
		who: Pick<PowerWho, "network" | "address" | "sees">,
		order: () => Promise<void>,
	): Promise<void> {
		await this.checkDirect(box, action, who);
		if (this.busy())
			throw new NeoError(
				"CONFLICT",
				"A restart or a switch-off is already under way",
			);
		this.ordering = true;
		try {
			if (box !== "local") {
				const facts = this.d.facts.known(box);
				this.d.expect.set(box, {
					action,
					bootId: facts?.bootId ?? null,
					asksPassword: facts?.rootEncrypted ?? null,
				});
			}
			await order();
		} catch (error) {
			// an answer that got lost may have been a yes: what is expected stays then, and ends with the first answer
			if (box !== "local" && !this.lost(error, box)) this.d.expect.clear(box);
			throw error;
		} finally {
			this.ordering = false;
		}
	}

	async checkDirect(
		box: BoxId,
		action: HostPowerAction,
		who: Pick<PowerWho, "network" | "address" | "sees">,
	): Promise<void> {
		const impact = await this.impact(box, action, who);
		const [blocker] = impact.blockers;
		if (blocker) throw new NeoError("CONFLICT", blocker.text);
		const [job] = impact.stopFirst;
		if (job)
			throw new NeoError(
				"CONFLICT",
				`${job.text}. Wait until it is over, or use Settings > Power & services, where neod ends it cleanly first.`,
			);
		const [need] = impact.needs;
		if (need)
			throw new NeoError(
				"INVALID",
				`From here this is only possible in Settings > Power & services. ${need.text}`,
			);
	}

	private view(run: Run, sees: Sees): PowerRun {
		const running = run.state === "running";
		return {
			id: run.id,
			box: run.box,
			name: run.name,
			action: run.action,
			phase: run.phase,
			state: run.state,
			startedAt: run.startedAt,
			endedAt: run.endedAt,
			text: run.text.slice(0, 800),
			stopped: {
				count: run.stopped.length,
				names: sees("machines") ? run.stopped : null,
			},
			canCancel:
				running &&
				(run.phase === "jobs" || run.phase === "machines") &&
				!run.cancel.signal.aborted,
			canForce:
				running && run.phase === "machines" && !run.force.signal.aborted,
			canStartAgain: this.canStartAgain(run) && !this.ordering,
		};
	}

	status(sees: Sees): PowerStatus {
		return {
			run: this.run ? this.view(this.run, sees) : null,
			expected: this.d.expect.list().map(({ box, expected }) => ({
				box,
				action: expected.action,
				at: expected.at,
			})),
		};
	}

	/** Once, when neod starts: what became of the run the last one was in. */
	async recover(audit: PowerWho["audit"]): Promise<void> {
		const was = this.store.get();
		if (!was) return;
		const run: Run = {
			...was,
			state: "failed",
			endedAt: this.d.clock(),
			text: "",
			interrupted: false,
			cancel: new AbortController(),
			force: new AbortController(),
			keyboard: false,
			ended: [],
			audit,
		};
		this.run = run;
		const told = was.phase === "host" || was.phase === "back";
		if (told && was.box !== "local") {
			// its absence is still expected, and ends with its answer
			this.end(
				run,
				"unknown",
				`neod was restarted while it waited for ${was.name}.`,
			);
			return;
		}
		if (told) {
			const now = (await this.d.facts.read("local").catch(() => null))?.bootId;
			if (now && was.bootId && now !== was.bootId) {
				const seconds = Math.round((this.d.clock() - was.startedAt) / 1000);
				this.note(run, "done", { seconds });
				run.stopped = [];
				this.end(run, "done", `This server was ${WORDS[was.action].done}.`);
				return;
			}
		}
		this.note(run, "failed", { why: "interrupted" });
		run.interrupted = run.stopped.length > 0;
		run.text = `A ${WORDS[was.action].noun} of ${was.name} was interrupted${run.stopped.length > 0 ? ", and machines it had stopped are off" : ""}.`;
		// kept as long as there is something to start again
		if (!run.interrupted) this.store.clear();
	}

	attention(): AttentionItem[] {
		const run = this.run;
		if (!run?.interrupted) return [];
		const on = new Set(this.d.machines(run.box)?.running() ?? []);
		const off = run.stopped.filter((name) => !on.has(name));
		if (off.length === 0) return [];
		return [
			{
				id: `power-interrupted:${run.box}`,
				level: "warn",
				title: `A ${WORDS[run.action].noun} was interrupted`,
				detail: `${off.length === 1 ? "1 machine was" : `${off.length} machines were`} stopped for it and ${off.length === 1 ? "is" : "are"} still off. Start them again in Settings > Power & services.`,
				href:
					run.box === "local"
						? "/settings/power"
						: `/settings/power?box=${run.box}`,
			},
		];
	}
}
