import { randomUUID } from "node:crypto";
import {
	AutoDeploy,
	type BoxId,
	ComposeFileName,
	ComposePath,
	ComposeText,
	type DockerVolume,
	EnvKey,
	EnvValue,
	GitRef,
	GitUrl,
	HostnameSpec,
	type JobState,
	type LogEvent,
	type LogLine,
	NeoError,
	NormalisedAbsolutePath,
	Port,
	RestartPolicy,
	RISK_TEXT,
	type RiskCode,
	SECRET_KEY_RE,
	ServiceName,
	type StackDetail,
	StackName,
	Tag,
	type ToolRisk,
	VolumeName,
} from "@neo/shared";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { redact } from "../../jobs/redact.js";
import { REMOVED_BOX } from "../../stacks/boxes.js";
import { hideComposeSecrets } from "../../stacks/compose-secrets.js";
import {
	type ToolCtx,
	ToolFailure,
	type ToolModule,
	type ToolRegistry,
	type ToolResult,
} from "../registry.js";
import { jobFacts, type Spoken, type ViewFacts } from "../views/index.js";
import { type TableRow, tabled, tableRow } from "../views/list.js";
import { GOES_ON } from "../views/spoken.js";
import { announceJob } from "./job-part.js";
import {
	boxIdOf,
	boxNames,
	namesOtherBox,
	PlaceByName,
	placeOf,
} from "./machines.js";

// The Assistant's Docker tools (spec 5, "Docker, full", milestone A3b). Every call goes through the owner's session
// (`ctx.caller`), so every guard of the stacks, containers, images and volumes routers stays in force: the
// risk acknowledgements, the typed confirmations. Nothing here reaches a service directly.
//
// Rules this file keeps:
//  - An env secret can be set and is never read back. The result of every tool passes `scrub`, which removes the values the
//    tools were given (and the stack's own secret values when the server supplies them) and what `redact` finds by shape.
//    `reveal` and `export` are not tools.
//  - The Assistant never acknowledges a risk. A deploy that needs the owner's approval is not started; the tool says the
//    revision waits for the owner in the panel and gives the stack's link.
//  - Text that came from a container, a job or a compose file is untrusted: it only ever travels in a result (which the
//    harness fences), never in a `ToolFailure` message.
//
// Containers, images, volumes and networks of the other boxes are listed with the others, each saying its box, and are acted on
// where they are. A call that changes or runs something names the box whenever the target is not on this server, so that the
// approval shows it: without one it is answered with which box the thing is on. Reading a log finds the box itself and says it.

export const MASK = "[redacted]";
/** A secret shorter than this is only found by its name (`KEY=value`), not by its value, which would shred other text. */
const MIN_VALUE_LENGTH = 4;
const MAX_LEARNED = 500;
const MAX_TEXT = 60_000;
const COMPOSE_MAX = 40_000;
const LOG_DEFAULT_LINES = 100;
const LOG_MAX_LINES = 500;
const LOG_LINE_CHARS = 300;
const LOG_MAX_CHARS = 20_000;
const LIST_MAX_ROWS = 200;
const JOB_LOG_LINES = 20;
const REVISIONS_SHOWN = 10;
const IDLE_WAIT_MS = 10_000;

export interface DockerToolOptions {
	/** How often a job is looked at while a tool waits for it (default 500 ms). */
	pollMs?: number;
	/** The longest a deploy, a stack action, a create-and-deploy or a delete waits for its job (default 3 min). */
	deployWaitMs?: number;
	/** The longest an image pull waits (default 5 min). */
	pullWaitMs?: number;
	/** The current secret values of a stack, so logs and compose text can be cleaned of them (`stacks.env.secretValues`). */
	secretValues?: (stack: string) => string[];
}

const stackLink = (name: string) => `/docker/${name}`;

/**
 * What `stack_rollback` answers instead of starting a rollback that would delete or replace files of the stack (final review
 * I-2): the files, and how to ask the owner.
 */
function restoreRefusal(
	name: string,
	rev: number,
	plan: {
		replace: string[];
		create: string[];
		delete: string[];
		total: number;
	},
): string {
	const listed = plan.replace.length + plan.create.length + plan.delete.length;
	const group = (title: string, paths: string[]) =>
		paths.length === 0 ? [] : [`${title}:`, ...paths.map((p) => `  ${p}`)];
	return [
		`Not rolled back: the rollback of ${name} to revision ${rev} replaces ${plan.replace.length}, creates ${plan.create.length} and deletes ${plan.delete.length} files of the stack ${name}${plan.total > listed ? `, and ${plan.total - listed} more` : ""}. Files made or changed since that revision are lost (a copy is kept for 7 days).`,
		...group("Replaced", plan.replace),
		...group("Created", plan.create),
		...group("Deleted", plan.delete),
		"Repeat the call with restoreFiles: true to ask the owner.",
	].join("\n");
}

// ---- masking ----

const marks = (text: string): number => text.split(MASK).length - 1;

/**
 * Refuses a save that would write `[redacted]` where `current` has something else: a value the model was not shown.
 * `instead` is what the model can do; a stack written in the panel is only saved whole, so there it is the owner's.
 */
export function assertNothingMasked(
	current: string,
	next: string,
	instead = "Ask the owner to make this change.",
): void {
	if (marks(next) > marks(current))
		throw new ToolFailure(
			`Not saved: the new text holds ${MASK} where you were not shown a value, and saving it would write that word over the real one. ${instead}`,
		);
}

const ASSIGNMENT =
	/^([ \t]*(?:-[ \t]+)?["']?)([A-Za-z_][\w.-]*)(["']?[ \t]*[:=][ \t]*)(.*)$/gm;

/**
 * Hides the value of every `KEY: value` and `KEY=value` line whose key names a secret (or is one of `keys`). A value that is a
 * reference (`${VAR}`) or a comment stays. A `..._FILE` key holds a path, not a secret. The passwords a compose file holds
 * elsewhere (mount options, shares, URLs, log addresses) go too.
 */
export function maskAssignments(
	text: string,
	keys: ReadonlySet<string> = new Set(),
): string {
	return hideComposeSecrets(text, keys).replace(
		ASSIGNMENT,
		(line, pre: string, key: string, sep: string, value: string) => {
			const secret =
				keys.has(key) || (SECRET_KEY_RE.test(key) && !/_FILE$/i.test(key));
			if (!secret) return line;
			const v = value.trim();
			if (v === "" || v.startsWith("$") || v.startsWith("#")) return line;
			return `${pre}${key}${sep}${MASK}`;
		},
	);
}

// ---- stopping ----

const STOPPED = Symbol("stopped");

/**
 * Resolves with `STOPPED` when `signal` fires before `promise` settles. A value that arrives after that goes to `late`, so a
 * stream opened by a call that was given up is still closed.
 */
function untilStopped<T>(
	signal: AbortSignal,
	promise: Promise<T>,
	late?: (value: T) => void,
): Promise<T | typeof STOPPED> {
	if (signal.aborted) {
		promise.then(late, () => undefined);
		return Promise.resolve(STOPPED);
	}
	return new Promise((resolve, reject) => {
		let over = false;
		const onAbort = () => {
			over = true;
			resolve(STOPPED);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				if (over) late?.(value);
				else resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				if (!over) reject(error);
			},
		);
	});
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});
}

const closeLater = (it: AsyncIterator<unknown>) =>
	void Promise.resolve(it.return?.()).catch(() => undefined);

// ---- small formatting helpers ----

const when = (at: number | null | undefined): string =>
	at === null || at === undefined
		? "never"
		: new Date(at).toISOString().slice(0, 16).replace("T", " ");

function size(bytes: number | null | undefined): string {
	if (bytes === null || bytes === undefined) return "?";
	const units = ["B", "KB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1000 && unit < units.length - 1) {
		value /= 1000;
		unit += 1;
	}
	return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

function rows(lines: string[], empty: string, max = LIST_MAX_ROWS): string {
	if (lines.length === 0) return empty;
	const shown = lines.slice(0, max).join("\n");
	return lines.length > max
		? `${shown}\n... ${lines.length - max} more not shown`
		: shown;
}

const cut = (text: string, max: number) =>
	text.length > max ? `${text.slice(0, max)}...` : text;

// ---- boxes ----

const BoxByName = z
	.string()
	.min(1)
	.max(64)
	.optional()
	.describe(
		'The name of the box, or "this server". Needed whenever the thing is not on this server.',
	);

/** The class of a call that is `safe` on this server: on another box the owner is asked, as for a command there. */
const askedElsewhere = (input: { box?: string | undefined }) => {
	try {
		return namesOtherBox(input?.box) ? ("control" as const) : ("safe" as const);
	} catch {
		return "control" as const;
	}
};

// `risk`, and on another box never less than asked
const DATA_PLACE =
	"Where the app's data goes on this server: 'system' for the system disk (also when left out), or a data disk by its name. Only when the owner asks for a disk.";
const OLD_COPY_STAYS =
	"The old copy is kept until the owner deletes it on the app's Storage tab.";

const orElsewhere = (risk: ToolRisk, input: { box?: string | undefined }) =>
	risk === "safe" ? askedElsewhere(input) : risk;

/** What a box is called in an answer. */
type BoxLabel = (box: string | undefined) => string;
/** The line under a list of another box that lacks rows; nothing with one box. */
async function missingRows(
	ctx: ToolCtx,
	list: "containers" | "images" | "volumes" | "networks",
): Promise<string> {
	const left = await ctx.caller.docker.leftOut();
	return left
		.filter((l) => l.list === list)
		.map((l) =>
			l.count === 1
				? `\n1 ${list.slice(0, -1)} of ${l.name} could not be read and is not shown.`
				: `\n${l.count} ${list} of ${l.name} could not be read and are not shown.`,
		)
		.join("");
}

async function boxLabels(ctx: ToolCtx): Promise<BoxLabel> {
	// null: the list could not be read, which says nothing about whether a box was removed
	const boxes = await ctx.caller.boxes.list().catch(() => null);
	return (box) => {
		if (box === undefined || box === "local") return "this server";
		if (boxes === null) return "another computer";
		return boxes.find((b) => b.id === box)?.name ?? REMOVED_BOX;
	};
}

/** The id of the box a call names ("local" for this server); undefined when it names none. */
async function namedBox(
	ctx: ToolCtx,
	name: string | undefined,
): Promise<BoxId | undefined> {
	return name === undefined
		? undefined
		: ((await boxIdOf(ctx, name)) ?? "local");
}

/** Whether this panel has another box at all: without one nothing has to be looked up first. */
async function otherBoxes(ctx: ToolCtx): Promise<boolean> {
	return [...(await boxNames(ctx)).keys()].some((id) => id !== "local");
}

/** `, on <box>` for a row of something that is not on this server. */
function onBox(
	entry: { box?: string; offline?: boolean; seenAt?: number | null },
	label: BoxLabel,
): string {
	if (entry.box === undefined || entry.box === "local") return "";
	return `, on ${label(entry.box)}${entry.offline ? ` (the box is away; last seen ${when(entry.seenAt)})` : ""}`;
}

/**
 * A call that changes or runs an app of another box names that box, so that its approval shows where it happens. Without one,
 * or with the wrong one, it is answered with the box the app is on.
 */
export async function assertStackBox(
	ctx: ToolCtx,
	name: string,
	named: string | undefined,
): Promise<void> {
	const box = await namedBox(ctx, named);
	// with one box nothing is asked; a box list that cannot be read is not taken for that, so that nothing runs unnamed
	const known = ctx.caller.boxes
		? await ctx.caller.boxes.list().catch(() => null)
		: [];
	if (box === undefined && known?.every((b) => b.id === "local")) return;
	const on = (await ctx.caller.stacks.get({ name })).box ?? "local";
	if (on === (box ?? "local")) return;
	// a box that was removed has no name to give: the server itself says what is left to do with its app
	if (box === undefined && known && !known.some((b) => b.id === on)) return;
	const label = await boxLabels(ctx);
	throw new ToolFailure(
		box === undefined
			? `Say which box: ${name} is on ${label(on)}.`
			: `${name} is not on ${label(box)}: it is on ${label(on)}.`,
	);
}

// ---- errors ----

/** NeoError codes whose message is a short sentence written for the owner. */
const READABLE = new Set(["NOT_FOUND", "CONFLICT", "INVALID", "UNAVAILABLE"]);

/**
 * What a failed router call becomes. An
 * expected refusal becomes a `ToolFailure` with the server's own sentence; everything else is left to the harness, which says
 * "The tool failed." and logs the detail.
 */
export function failureOf(
	error: unknown,
	scrub: (text: string) => string,
): unknown {
	if (error instanceof ToolFailure) return error;
	if (error instanceof TRPCError) {
		const neo = error.cause instanceof NeoError ? error.cause : undefined;
		if (neo && READABLE.has(neo.code))
			return new ToolFailure(cut(scrub(neo.message), 300));
		if (neo?.code === "FORBIDDEN")
			return new ToolFailure(cut(scrub(neo.message), 300));
		if (error.code === "BAD_REQUEST") {
			const issue = (error.cause as { issues?: z.core.$ZodIssue[] } | undefined)
				?.issues?.[0];
			return new ToolFailure(
				issue
					? `The input was refused: ${issue.path.join(".") || "input"} ${issue.message}`
					: "The input was refused.",
			);
		}
	}
	return error;
}

/** A part of the panel that this host does not have wired (the router says so with `UNAVAILABLE`) is left out, not a failure. */
function notWired(error: unknown): undefined {
	if (error instanceof TRPCError && error.code === "SERVICE_UNAVAILABLE")
		return undefined;
	throw error;
}

/** The compose file takes full access on this network: without it, what the call asked for comes without the file. */
function takesFull(error: unknown): undefined {
	if (
		error instanceof TRPCError &&
		error.cause instanceof NeoError &&
		error.cause.code === "FORBIDDEN"
	)
		return undefined;
	throw error;
}

// ---- the module ----

type Scrub = (text: string) => string;

export function createDockerTools(options: DockerToolOptions = {}): ToolModule {
	const pollMs = options.pollMs ?? 500;
	const deployWaitMs = options.deployWaitMs ?? 180_000;
	const pullWaitMs = options.pullWaitMs ?? 300_000;
	// Secret values this module was given by the model. They live in memory only and are never listed or returned.
	const learned = new Set<string>();

	const remember = (values: string[]) => {
		for (const value of values) {
			if (value.length < MIN_VALUE_LENGTH) continue;
			learned.delete(value);
			learned.add(value);
		}
		while (learned.size > MAX_LEARNED) {
			const oldest = learned.values().next().value;
			if (oldest === undefined) break;
			learned.delete(oldest);
		}
	};

	const scrubberFor = (stack?: string, max = MAX_TEXT): Scrub => {
		let supplied: string[] = [];
		try {
			supplied = (stack && options.secretValues?.(stack)) || [];
		} catch {
			// the values are a second line of defence; the shape rules and the learned values still apply
		}
		return (text) => {
			let out = redact(text);
			for (const value of [...learned, ...supplied])
				if (value.length >= MIN_VALUE_LENGTH) out = out.split(value).join(MASK);
			return out.length > max
				? `${out.slice(0, max)}\n... (cut: the result was too long)`
				: out;
		};
	};

	/** Runs a tool body: the text it returns is scrubbed, a failure is mapped (see `failureOf`). */
	async function respond(
		stack: string | undefined,
		body: (scrub: Scrub) => Promise<string>,
	): Promise<ToolResult> {
		const scrub = scrubberFor(stack);
		try {
			return { text: scrub(await body(scrub)) };
		} catch (error) {
			throw failureOf(error, scrub);
		}
	}

	// ---- jobs ----

	interface JobEnd {
		state: JobState | "waiting" | "stopped";
		message: string;
		log: string[];
		/** The job as the view of the call names it. */
		facts: NonNullable<ViewFacts["job"]>;
	}

	async function jobLog(ctx: ToolCtx, id: string): Promise<string[]> {
		const lines: string[] = [];
		try {
			const stream = await untilStopped(
				ctx.signal,
				ctx.caller.jobs.logTail({ id, fromLine: 0 }),
				(late) => closeLater(late[Symbol.asyncIterator]()),
			);
			if (stream === STOPPED) return [];
			const it = stream[Symbol.asyncIterator]();
			try {
				for (let i = 0; i < 20; i += 1) {
					const next = await untilStopped(ctx.signal, it.next());
					if (next === STOPPED || next.done) break;
					lines.push(...next.value.lines);
					if (lines.length > 200) lines.splice(0, lines.length - 200);
					if (next.value.final) break;
				}
			} finally {
				closeLater(it);
			}
		} catch {
			// the log is a help for the model, not part of the answer
		}
		return lines.slice(-JOB_LOG_LINES);
	}

	/** Looks at a job until it ends, `waitMs` pass, or the run stops. */
	async function waitForJob(
		ctx: ToolCtx,
		jobId: string,
		waitMs: number,
	): Promise<JobEnd> {
		announceJob(ctx, jobId);
		const deadline = Date.now() + waitMs;
		for (;;) {
			// only the wait has stopped: the job goes on, and the card follows it
			const stopped: JobEnd = {
				state: "stopped",
				message: "",
				log: [],
				facts: { state: "running", id: jobId },
			};
			if (ctx.signal.aborted) return stopped;
			const view = await untilStopped(
				ctx.signal,
				ctx.caller.jobs.get({ id: jobId }),
			);
			if (view === STOPPED) return stopped;
			if (view.state !== "queued" && view.state !== "running") {
				const bad = view.state !== "succeeded";
				return {
					state: view.state,
					message: view.message,
					log: bad ? await jobLog(ctx, jobId) : [],
					facts: jobFacts(view),
				};
			}
			if (Date.now() >= deadline)
				return {
					state: "waiting",
					message: view.message,
					log: [],
					facts: jobFacts(view),
				};
			await sleep(pollMs, ctx.signal);
		}
	}

	/** The sentence about a job that was waited for. */
	function jobSentence(label: string, jobId: string, end: JobEnd): string {
		switch (end.state) {
			case "succeeded":
				return `${label} succeeded.`;
			case "stopped":
				return `Stopped waiting. ${label} (job ${jobId}) keeps running in the background.`;
			case "waiting":
				return `${label} is still running (job ${jobId}); it continues in the background. Look again with stack_get or jobs.`;
			default: {
				const log =
					end.log.length > 0 ? `\nLast log lines:\n${end.log.join("\n")}` : "";
				return `${label} did not finish (${end.state}): ${end.message || "no message"}.${log}`;
			}
		}
	}

	// ---- logs ----

	async function readSnapshot(
		ctx: ToolCtx,
		input: { stack?: string; containers?: string[]; tail: number },
	): Promise<{ lines: LogLine[]; problems: string[] } | typeof STOPPED> {
		if (ctx.signal.aborted) return STOPPED;
		const stream = await untilStopped(
			ctx.signal,
			ctx.caller.docker.logs.stream(
				input as Parameters<ToolCtx["caller"]["docker"]["logs"]["stream"]>[0],
			),
			(late) => closeLater(late[Symbol.asyncIterator]()),
		);
		if (stream === STOPPED) return STOPPED;
		const it = (stream as AsyncIterable<LogEvent>)[Symbol.asyncIterator]();
		try {
			const first = await untilStopped(ctx.signal, it.next());
			if (first === STOPPED) return STOPPED;
			return !first.done && first.value.kind === "snapshot"
				? { lines: first.value.lines, problems: first.value.problems ?? [] }
				: { lines: [], problems: [] };
		} finally {
			closeLater(it);
		}
	}

	/** The newest lines that fit the cap, one per row, with the service they came from. */
	function formatLogs(
		lines: LogLine[],
		scrub: Scrub,
		keys: Set<string>,
	): string {
		if (lines.length === 0) return "No log lines.";
		const out: string[] = [];
		let chars = 0;
		let kept = 0;
		for (let i = lines.length - 1; i >= 0; i -= 1) {
			const line = lines[i] as LogLine;
			const text = scrub(
				maskAssignments(
					cut(line.text.replace(/\s+$/, ""), LOG_LINE_CHARS),
					keys,
				),
			);
			const row = `${new Date(line.at).toISOString().slice(11, 19)} ${line.service ?? line.name} | ${text}`;
			if (chars + row.length > LOG_MAX_CHARS) break;
			chars += row.length + 1;
			out.push(row);
			kept += 1;
		}
		out.reverse();
		const header =
			kept < lines.length
				? `The newest ${kept} of ${lines.length} lines (the rest was cut to keep the result short):`
				: `${kept} lines:`;
		return `${header}\n${out.join("\n")}`;
	}

	async function containerOf(
		ctx: ToolCtx,
		ref: string,
		boxName: string | undefined,
		use: "read" | "change",
	) {
		const box = await namedBox(ctx, boxName);
		const listed = await ctx.caller.docker.containers.list({
			all: true,
			boxes: true,
		});
		const all =
			box === undefined
				? listed
				: listed.filter((c) => (c.box ?? "local") === box);
		const exact = all.filter((c) => c.name === ref || c.id === ref);
		const found =
			exact.length > 0
				? exact
				: ref.length >= 4
					? all.filter((c) => c.id.startsWith(ref))
					: [];
		if (found.length === 0)
			throw new ToolFailure("No container has that name or id.");
		if (found.length > 1) {
			const boxes = [...new Set(found.map((c) => c.box ?? "local"))];
			if (boxes.length > 1) {
				const label = await boxLabels(ctx);
				throw new ToolFailure(
					`Say which box: that name or id is on ${boxes.map(label).join(" and ")}.`,
				);
			}
			throw new ToolFailure(
				"More than one container matches; use its full id.",
			);
		}
		const only = found[0] as (typeof all)[number];
		if (
			use === "change" &&
			box === undefined &&
			(only.box ?? "local") !== "local"
		) {
			const label = await boxLabels(ctx);
			throw new ToolFailure(`Say which box: ${ref} is on ${label(only.box)}.`);
		}
		return only;
	}

	// ---- deploy ----

	/**
	 * A stack is still busy for a moment after its job ended (the revision is settled by the server). The next call of the
	 * model must not run into that, so a tool that waited for a job waits for the stack to be idle as well.
	 */
	async function untilIdle(ctx: ToolCtx, name: string) {
		const stop = Date.now() + IDLE_WAIT_MS;
		for (;;) {
			const detail = await ctx.caller.stacks.get({ name });
			if (!detail.busy || Date.now() >= stop || ctx.signal.aborted)
				return detail;
			await sleep(pollMs, ctx.signal);
		}
	}

	// what the card of a job says to a person under its steps (`Spoken`)
	const WAITS_FOR_OWNER =
		"It is waiting for your approval. Open the stack, look at the revision and approve it there.";

	const needsApproval = (codes: readonly string[]): string[] =>
		codes.length > 0
			? [
					`Needs your approval: ${codes.map((code) => RISK_TEXT[code as RiskCode]?.title ?? code).join(", ")}.`,
				]
			: [];

	const parked = (name: string, risks: readonly string[]) => ({
		state: "approval" as const,
		said: [WAITS_FOR_OWNER, ...needsApproval(risks)],
		stack: name,
	});

	/** What a person is told of a job that was not seen to succeed. */
	function endSpoken(end: JobEnd, job: string): Spoken {
		switch (end.state) {
			case "succeeded":
				return {};
			case "stopped":
				return { said: [`You stopped waiting. The ${job} goes on.`] };
			case "waiting":
				return { said: [GOES_ON] };
			default:
				return { said: ["It did not finish."], warnings: [end.message] };
		}
	}

	/** What the owner has to do in the panel, in words the model repeats. */
	function waitingForOwner(name: string, risks: string[]): string {
		const about =
			risks.length > 0 ? ` It carries these flags: ${risks.join(", ")}.` : "";
		return `This revision of ${name} is waiting for your approval in the panel (${stackLink(name)}).${about} I have not deployed it and I cannot acknowledge risks; open the stack, look at the revision, and approve it there.`;
	}

	async function deployStack(
		ctx: ToolCtx,
		name: string,
		message: string | undefined,
		/** Told the job that ran, where one did. */
		seen: (job: NonNullable<ViewFacts["job"]>) => void = () => undefined,
	): Promise<string> {
		const detail = await ctx.caller.stacks.get({ name });
		if (detail.approval) {
			seen(parked(name, detail.approval.risks));
			return waitingForOwner(name, detail.approval.risks);
		}
		if (detail.busy)
			throw new ToolFailure(
				`The stack ${name} is busy (${detail.busy.op}); try again when it is done.`,
			);
		// A git stack fetches its head inside the deploy job, where the stack's own gate judges it; any other stack is
		// checked here first, so a revision that needs the owner's approval never starts a job that would fail on it.
		if (detail.source !== "git") {
			const compose = await ctx.caller.stacks.compose.get({ name });
			const check = await ctx.caller.stacks.compose.validate({
				name,
				text: compose.text,
			});
			const errors = check.issues
				.filter((i) => i.severity === "error")
				.slice(0, 5)
				.map((i) => `${i.service ? `${i.service}: ` : ""}${i.message}`);
			if (errors.length > 0) {
				seen({
					state: "failed",
					said: ["Not deployed. The compose file has errors."],
					warnings: errors,
					stack: name,
				});
				return `Not deployed: the compose file has errors.\n${errors
					.map((error) => `- ${error}`)
					.join("\n")}`;
			}
			// `published_ports` is information; every other flag needs the owner to acknowledge it.
			const flags = [...new Set(check.risks)].filter(
				(code) => code !== "published_ports",
			);
			if (flags.length > 0) {
				seen(parked(name, flags));
				return waitingForOwner(name, flags);
			}
		}
		const started = await ctx.caller.stacks.deploy({
			name,
			opId: randomUUID(),
			acknowledge: [],
			...(message ? { message } : {}),
		});
		const end = await waitForJob(ctx, started.jobId, deployWaitMs);
		const sentence = jobSentence(
			`Deploy of ${name} (revision ${started.rev})`,
			started.jobId,
			end,
		);
		seen({ ...end.facts, ...endSpoken(end, "deploy"), stack: name });
		if (end.state === "stopped") return sentence;
		const after = await untilIdle(ctx, name);
		const standing = `Stack ${name} is ${after.state}, ${after.containers.up} of ${after.containers.total} containers up.`;
		if (end.state === "succeeded")
			seen({
				...end.facts,
				// a job that ran through with less than the whole stack up is no good news
				...(after.state === "running"
					? {
							said: [
								`Running, ${after.containers.up} of ${after.containers.total} containers up.`,
							],
						}
					: { warnings: [standing] }),
				stack: name,
			});
		if (after.approval) {
			seen({ ...end.facts, ...parked(name, after.approval.risks) });
			// a deploy that parked for the owner ends its job well, but nothing was deployed: do not say it succeeded
			const head =
				end.state === "succeeded"
					? `Job ${started.jobId} (revision ${started.rev}) did not start ${name}.`
					: sentence;
			return `${head}\n${waitingForOwner(name, after.approval.risks)}`;
		}
		return `${sentence}\n${standing}`;
	}

	// ---- env ----

	const EnvItem = z.object({
		key: EnvKey,
		value: EnvValue,
		secret: z
			.boolean()
			.optional()
			.describe(
				"A password, token or key. Secret values are stored encrypted and can never be read back. A name that looks like a secret is always stored as one.",
			),
	});
	type EnvItem = z.infer<typeof EnvItem>;
	const kindOf = (item: EnvItem) =>
		item.secret === true || SECRET_KEY_RE.test(item.key)
			? ("secret" as const)
			: ("plain" as const);

	const secretValuesOf = (items: EnvItem[] | undefined): string[] =>
		(items ?? []).filter((i) => kindOf(i) === "secret").map((i) => i.value);

	/**
	 * A stack's compose file before and after `stack_update`, masked as `stack_get` masks it: the secrets by their names in the
	 * stack and in this call, and every secret value this module or the server knows.
	 */
	async function composeChange(
		ctx: ToolCtx,
		input: { name: string; compose?: string; env?: EnvItem[] },
		before: string,
	): Promise<ViewFacts["change"]> {
		const env = await ctx.caller.stacks.env
			.list({ name: input.name })
			.catch(() => undefined);
		// without the names of the secrets nothing is compared
		if (!env || input.compose === undefined) return undefined;
		const keys = new Set([
			...env.vars.filter((v) => v.kind === "secret").map((v) => v.key),
			...(input.env ?? [])
				.filter((item) => kindOf(item) === "secret")
				.map((item) => item.key),
		]);
		const scrub = scrubberFor(input.name, Number.POSITIVE_INFINITY);
		return {
			path: "compose.yaml",
			before,
			after: input.compose,
			hide: (text: string) => scrub(maskAssignments(text, keys)),
		};
	}

	// ---- the tools ----

	return (registry: ToolRegistry) => {
		// ---- read ----

		registry.registerTool({
			name: "stacks_list",
			shows: "list",
			description:
				"List the Docker stacks (compose projects) with their state, containers, last deploy and whether a revision waits for the owner's approval.",
			risk: "read",
			input: z.object({}),
			execute: (_input, ctx) =>
				tabled((hand) =>
					respond(undefined, async () => {
						const stacks = await ctx.caller.stacks.list();
						const label = await boxLabels(ctx);
						return rows(
							hand(stacks.map((s) => stackRow(s, label))),
							"There are no stacks.",
						);
					}),
				),
		});

		const Section = z.enum([
			"compose",
			"env",
			"storage",
			"publishing",
			"revisions",
		]);
		registry.registerTool({
			name: "stack_get",
			shows: "pairs",
			description:
				"Show one stack: state, services, the compose file, environment (secret values are always hidden), storage, publishing and the latest revisions. `include` limits it to some parts.",
			risk: "read",
			input: z.object({
				name: StackName,
				include: z.array(Section).max(5).optional(),
			}),
			execute: (input, ctx) =>
				respond(input.name, async (scrub) => {
					const want = new Set(input.include ?? Section.options);
					const detail = await ctx.caller.stacks.get({ name: input.name });
					const out: string[] = [describeStack(detail)];
					if (detail.box)
						out.push(
							`Runs on ${(await boxLabels(ctx))(detail.box)}. Not backed up: no backup holds the data in its volumes.`,
						);
					// The names of the stack's secrets: a literal value under one of them in the compose text is hidden too.
					const env = await ctx.caller.stacks.env.list({ name: input.name });
					const secretKeys = new Set(
						env.vars.filter((v) => v.kind === "secret").map((v) => v.key),
					);
					const compose = want.has("compose")
						? await ctx.caller.stacks.compose
								.get({ name: input.name })
								.catch(takesFull)
						: undefined;
					if (want.has("compose") && !compose)
						out.push("## Compose\nThe file is shown only with full access.");
					if (compose) {
						const text = scrub(maskAssignments(compose.text, secretKeys));
						out.push(
							`## Compose${compose.readOnly ? " (read only here: edit it in its folder or repository)" : ""}${compose.readKey ? `, read id ${compose.readKey}` : ""}\n${
								text.length > COMPOSE_MAX
									? `${text.slice(0, COMPOSE_MAX)}\n... (cut)`
									: text
							}`,
						);
					}
					if (want.has("env"))
						out.push(
							`## Environment (a secret's value is never shown)\n${rows(
								env.vars.map((v) => {
									const hidden =
										v.kind === "secret" || SECRET_KEY_RE.test(v.key);
									const value = v.withheld
										? "(shown only with full access)"
										: (v.value ?? "");
									return `${v.key} (${hidden ? "secret" : "plain"}) = ${
										hidden ? MASK : value
									}${v.usedBy.length > 0 ? `  used by ${v.usedBy.join(", ")}` : ""}`;
								}),
								"No variables.",
							)}${
								env.missing.length > 0
									? `\nMissing (the compose file needs them): ${env.missing.join(", ")}`
									: ""
							}${env.dirty ? "\nChanged since the last deploy." : ""}`,
						);
					if (want.has("storage")) {
						const storage = await ctx.caller.stacks.storage
							.list({ name: input.name })
							.catch(notWired);
						out.push(
							storage
								? `## Storage\nVolumes: ${
										storage.volumes.length > 0
											? storage.volumes
													.map((v) => `${v.name} (${size(v.sizeBytes)})`)
													.join(", ")
											: "none"
									}\n${rows(
										storage.mounts.map(
											(m) =>
												`${m.kind} ${m.source ?? "-"} -> ${m.target}${m.readOnly ? " (read only)" : ""}`,
										),
										"No mounts.",
									)}`
								: "## Storage\nNot available on this host.",
						);
					}
					if (want.has("publishing")) {
						const exposure = await ctx.caller.stacks.publishing
							.get({ name: input.name })
							.catch(notWired);
						out.push(
							!exposure
								? "## Publishing\nNot available on this host."
								: `## Publishing\n${rows(
										[
											...exposure.internal.map(
												(n) =>
													`internal ${n.label} -> ${n.service}:${n.port} ${n.url}${n.enabled ? "" : " (off)"}`,
											),
											...(exposure.direct
												? [
														`direct port ${exposure.direct.hostPort} -> ${exposure.direct.service}:${exposure.direct.containerPort}${exposure.direct.enabled ? "" : " (off)"}`,
													]
												: []),
											...(exposure.lanAccess
												? ["the containers may reach the LAN"]
												: []),
											...exposure.hostnames.map(
												(h) =>
													`public ${h.hostname} -> ${h.service}:${h.port} (${h.access.mode})${h.enabled ? "" : " (off)"}`,
											),
										],
										"Not published.",
									)}`,
						);
					}
					if (want.has("revisions")) {
						const revisions = await ctx.caller.stacks.revisions({
							name: input.name,
							limit: REVISIONS_SHOWN,
						});
						out.push(
							`## Revisions (newest first)\n${rows(
								revisions.map(
									(r) =>
										`r${r.rev} ${when(r.at)} ${r.trigger} ${r.result}${r.message ? ` "${cut(r.message, 80)}"` : ""}${r.note ? ` (${cut(r.note, 120)})` : ""}`,
								),
								"No revisions yet.",
							)}`,
						);
					}
					return out.join("\n\n");
				}),
		});

		const LogsTail = z
			.number()
			.int()
			.min(1)
			.max(LOG_MAX_LINES)
			.default(LOG_DEFAULT_LINES);
		registry.registerTool({
			name: "stack_logs",
			shows: "log",
			description: `The newest log lines of a stack's containers (at most ${LOG_MAX_LINES} lines and about ${LOG_MAX_CHARS / 1000} KB). Secrets are hidden.`,
			risk: "read",
			input: z.object({
				name: StackName,
				tail: LogsTail,
				service: ServiceName.optional(),
			}),
			execute: (input, ctx) =>
				respond(input.name, async (scrub) => {
					const read = await readSnapshot(ctx, {
						stack: input.name,
						tail: input.tail,
					});
					if (read === STOPPED) return "Stopped before the logs were read.";
					// A compose project neo does not manage has no variables; its logs are still readable.
					const env = await ctx.caller.stacks.env
						.list({ name: input.name })
						.catch(() => undefined);
					const keys = new Set(
						(env?.vars ?? [])
							.filter((v) => v.kind === "secret")
							.map((v) => v.key),
					);
					return formatLogs(
						input.service
							? read.lines.filter((l) => l.service === input.service)
							: read.lines,
						scrub,
						keys,
					);
				}),
		});

		registry.registerTool({
			name: "containers_list",
			shows: "list",
			description:
				"List Docker containers with state, stack, image, ports and resource use. By default includes stopped ones.",
			risk: "read",
			input: z.object({
				all: z.boolean().default(true),
				stack: StackName.optional(),
			}),
			execute: (input, ctx) =>
				tabled((hand) =>
					respond(undefined, async () => {
						const list = await ctx.caller.docker.containers.list({
							all: input.all,
							boxes: true,
						});
						const label = await boxLabels(ctx);
						const shown = list.filter(
							(c) => !input.stack || c.stack === input.stack,
						);
						return (
							rows(
								hand(shown.map((c) => containerRow(c, label))),
								"There are no containers.",
							) + (await missingRows(ctx, "containers"))
						);
					}),
				),
		});

		registry.registerTool({
			name: "container_logs",
			shows: "log",
			description: `The newest log lines of one container, named by its name or id (at most ${LOG_MAX_LINES} lines and about ${LOG_MAX_CHARS / 1000} KB). Secrets are hidden.`,
			risk: "read",
			input: z.object({
				container: z.string().min(1).max(128),
				box: BoxByName,
				tail: LogsTail,
			}),
			execute: (input, ctx) =>
				respond(undefined, async () => {
					const found = await containerOf(
						ctx,
						input.container,
						input.box,
						"read",
					);
					// The container's own stack decides what is secret in its output, as in stack_logs.
					const scrub = scrubberFor(found.stack ?? undefined);
					const read = await readSnapshot(ctx, {
						containers: [found.id],
						tail: input.tail,
					});
					if (read === STOPPED) return "Stopped before the logs were read.";
					const stack = found.stack;
					const env = stack
						? await ctx.caller.stacks.env
								.list({ name: stack })
								.catch(() => undefined)
						: undefined;
					const keys = new Set(
						(env?.vars ?? [])
							.filter((v) => v.kind === "secret")
							.map((v) => v.key),
					);
					if (read.lines.length === 0 && read.problems.length > 0)
						throw new ToolFailure(
							`${read.problems.join(". ")}. The log was not read, which does not mean that it is empty.`,
						);
					const where =
						(found.box ?? "local") === "local"
							? ""
							: `Container on ${(await boxLabels(ctx))(found.box)}.\n`;
					// a box that broke off, or started late: the lines there are must not pass for the whole log
					const partly =
						read.problems.length > 0
							? `${read.problems.join(". ").replace(/\.$/, "")}. The log may not be complete.\n`
							: "";
					return `${where}${partly}${formatLogs(read.lines, scrub, keys)}`;
				}),
		});

		registry.registerTool({
			name: "images_list",
			shows: "list",
			description:
				"List Docker images with size, which stacks use them and whether an update is available.",
			risk: "read",
			input: z.object({}),
			execute: (_input, ctx) =>
				tabled((hand) =>
					respond(undefined, async () => {
						const images = await ctx.caller.docker.images.list({ boxes: true });
						const label = await boxLabels(ctx);
						return (
							rows(
								hand(images.map((i) => imageRow(i, label))),
								"There are no images.",
							) + (await missingRows(ctx, "images"))
						);
					}),
				),
		});

		registry.registerTool({
			name: "volumes_list",
			shows: "list",
			description:
				"List Docker volumes with size, driver, owner stack, whether a container uses them and their backup state.",
			risk: "read",
			input: z.object({}),
			execute: (_input, ctx) =>
				tabled((hand) =>
					respond(undefined, async () => {
						const volumes = await ctx.caller.docker.volumes.list({
							boxes: true,
						});
						const label = await boxLabels(ctx);
						return (
							rows(
								hand(volumes.map((v) => volumeRow(v, label))),
								"There are no volumes.",
							) + (await missingRows(ctx, "volumes"))
						);
					}),
				),
		});

		registry.registerTool({
			name: "networks_list",
			shows: "list",
			description:
				"List Docker networks with driver, subnet, owner stack and how many containers are attached.",
			risk: "read",
			input: z.object({}),
			execute: (_input, ctx) =>
				tabled((hand) =>
					respond(undefined, async () => {
						const networks = await ctx.caller.docker.networks.list({
							boxes: true,
						});
						const label = await boxLabels(ctx);
						return (
							rows(
								hand(networks.map((n) => networkRow(n, label))),
								"There are no networks.",
							) + (await missingRows(ctx, "networks"))
						);
					}),
				),
		});

		// ---- change: stacks ----

		const Source = z.discriminatedUnion("kind", [
			z.object({
				kind: z.literal("inline"),
				compose: ComposeText.min(1).describe("The whole compose file."),
			}),
			z.object({
				kind: z.literal("directory"),
				path: NormalisedAbsolutePath,
				composeFile: ComposeFileName.default("compose.yaml"),
			}),
			z.object({
				kind: z.literal("git"),
				url: GitUrl,
				branch: GitRef.default("main"),
				composePath: ComposePath.default("compose.yaml").describe(
					"The compose file's path in the repository. Relative paths inside it (build context, bind sources, env_file, include) start from that file's folder, as in Docker Compose; the project's .env is read from that folder too.",
				),
				auth: z
					.enum(["none", "deployKey"])
					.default("none")
					.describe(
						"deployKey: neod makes a new key on create. The owner must add its public part as a read-only deploy key in the repository before the first deploy; stack_create and stack_get show it.",
					),
			}),
		]);
		const Internal = z.object({ service: ServiceName, port: Port });
		/**
		 * A public hostname is an exposure over Cloudflare: always the owner's decision (spec 2.3). A private name is a safe
		 * change. Anything odd (a risk function that throws, a value that is not what the schema allows) is the stricter class.
		 */
		const publicRisk = (publicHostname: () => unknown) => {
			try {
				const value = publicHostname();
				return value === undefined || value === null
					? ("safe" as const)
					: ("always" as const);
			} catch {
				return "always" as const;
			}
		};

		registry.registerTool({
			name: "stack_create",
			shows: "pairs",
			description:
				"Create a Docker stack from an inline compose file, a host directory or a git repository. It is only created, and deployed when `deploy` is true and the revision needs no approval. An `internal` name publishes it on the private network; a `publicHostname` publishes it over Cloudflare and always needs the owner's approval. Mark passwords and tokens `secret: true`.",
			risk: (input) =>
				orElsewhere(
					publicRisk(() => input?.publicHostname),
					input,
				),
			input: z.object({
				name: StackName,
				box: BoxByName.describe(
					"The box the stack is to run on, by name; leave it out for this server. A stack stays on its box.",
				),
				source: Source,
				description: z.string().max(500).default(""),
				tags: z.array(Tag).max(8).default([]),
				env: z.array(EnvItem).max(100).default([]),
				internal: Internal.optional(),
				publicHostname: HostnameSpec.optional(),
				deploy: z.boolean().default(false),
				place: PlaceByName.optional().describe(DATA_PLACE),
			}),
			execute: (input, ctx) => {
				remember(secretValuesOf(input.env));
				return respond(input.name, async () => {
					const source = input.source;
					// a file or a value copied from a view would hold the word where the value was
					for (const item of input.env) assertNothingMasked("", item.value);
					if (source.kind === "inline") assertNothingMasked("", source.compose);
					const box = await boxIdOf(ctx, input.box);
					const dataPlace = await placeOf(ctx, input.place, "apps");
					const created = await ctx.caller.stacks.create({
						opId: randomUUID(),
						name: input.name,
						source:
							source.kind === "inline"
								? { kind: "inline" }
								: source.kind === "directory"
									? {
											kind: "directory",
											path: source.path,
											composeFile: source.composeFile,
										}
									: {
											kind: "git",
											url: source.url,
											branch: source.branch,
											composePath: source.composePath,
											auth: source.auth,
											allowLan: false,
										},
						...(source.kind === "inline" ? { compose: source.compose } : {}),
						tags: input.tags,
						description: input.description,
						env: input.env.map((item) => ({
							key: item.key,
							kind: kindOf(item),
							value: item.value,
						})),
						internal: input.internal ?? null,
						publicHostname: input.publicHostname ?? null,
						deploy: false,
						...(box ? { box } : {}),
						...(dataPlace ? { dataPlace } : {}),
					});
					const lines = [
						`Created the stack ${created.name} (${source.kind})${box ? ` on ${(await boxLabels(ctx))(box)}` : ""}. Link: ${stackLink(created.name)}`,
					];
					if (input.env.length > 0)
						lines.push(
							`Variables set: ${input.env.map((i) => `${i.key} (${kindOf(i)})`).join(", ")}. Values are not shown.`,
						);
					if (source.kind === "git" && source.auth === "deployKey") {
						const key = (await ctx.caller.stacks.get({ name: created.name }))
							.deployKey;
						if (key) lines.push(deployKeyLine(key));
					}
					if (input.internal)
						lines.push(
							`Internal name: ${created.name} -> ${input.internal.service}:${input.internal.port}.`,
						);
					if (input.publicHostname)
						lines.push(
							`Public name: ${input.publicHostname.label}.${input.publicHostname.zone}.`,
						);
					lines.push(
						input.deploy
							? await deployStack(ctx, created.name, undefined)
							: "It is not deployed yet; use stack_deploy.",
					);
					return lines.join("\n");
				});
			},
		});

		const SettingsPatch = z.object({
			tags: z.array(Tag).max(8).optional(),
			description: z.string().max(500).optional(),
			autoDeploy: AutoDeploy.optional(),
			restartPolicy: RestartPolicy.optional(),
			limits: z
				.record(
					ServiceName,
					z.object({
						cpus: z.number().positive().max(256).nullable(),
						memoryMiB: z.number().int().positive().max(4_194_304).nullable(),
					}),
				)
				.optional(),
			branch: GitRef.optional(),
			composePath: ComposePath.optional().describe(
				"Git stacks: the compose file's path in the repository. Relative paths inside it start from that file's folder, as in Docker Compose.",
			),
		});
		registry.registerTool({
			name: "stack_update",
			shows: "change",
			description:
				"Change a stack's draft: replace its compose file (inline stacks), set environment variables, change settings (tags, description, auto deploy, restart policy, limits, git branch and compose path) or add a private internal name or a public hostname. Nothing runs until stack_deploy. Hooks and LAN access are not changed here. A public hostname always needs the owner's approval.",
			risk: (input) =>
				orElsewhere(
					publicRisk(() => input?.publishing?.publicHostname),
					input,
				),
			input: z
				.object({
					name: StackName,
					box: BoxByName,
					compose: ComposeText.min(1).optional(),
					readId: z
						.string()
						.regex(/^[a-f0-9]{64}$/)
						.optional()
						.describe(
							"The read id of the compose file you read (stack_get), to refuse an edit over a newer one. Default: the current file.",
						),
					env: z.array(EnvItem).max(100).optional(),
					settings: SettingsPatch.optional(),
					publishing: z
						.object({
							internal: Internal.extend({
								label: z.string().min(1).max(63).optional(),
							}).optional(),
							publicHostname: HostnameSpec.optional(),
						})
						.optional(),
				})
				.refine(
					(v) =>
						v.compose !== undefined ||
						(v.env?.length ?? 0) > 0 ||
						(v.settings !== undefined &&
							Object.values(v.settings).some((x) => x !== undefined)) ||
						v.publishing?.internal !== undefined ||
						v.publishing?.publicHostname !== undefined,
					{ message: "nothing to change" },
				),
			execute: async (input, ctx) => {
				remember(secretValuesOf(input.env));
				let compared: ViewFacts["change"];
				const spoken: Required<Pick<Spoken, "said" | "warnings">> = {
					said: [],
					warnings: [],
				};
				const result = await respond(input.name, async () => {
					const name = input.name;
					await assertStackBox(ctx, name, input.box);
					const done: string[] = [];
					const notes: string[] = [];
					// (a variable's value is never shown either)
					for (const item of input.env ?? [])
						assertNothingMasked("", item.value);
					if (input.compose !== undefined) {
						const current = await ctx.caller.stacks.compose.get({ name });
						if (current.readOnly)
							throw new ToolFailure(
								"This stack's compose file lives in its folder or repository; edit it there.",
							);
						if (
							input.readId !== undefined &&
							input.readId !== current.readKey &&
							current.text !== input.compose
						)
							throw new ToolFailure(
								"The file changed since you read it; read it again (stack_get).",
							);
						assertNothingMasked(current.text, input.compose);
						if (current.text === input.compose) {
							done.push("compose: unchanged");
						} else {
							await ctx.caller.stacks.compose.save({
								name,
								text: input.compose,
								baseSha256: current.sha256,
							});
							done.push("compose: saved as the draft");
							compared = await composeChange(ctx, input, current.text);
						}
						const check = await ctx.caller.stacks.compose.validate({
							name,
							text: input.compose,
						});
						for (const issue of check.issues.slice(0, 8)) {
							const said = `${issue.service ? `${issue.service}: ` : ""}${issue.message}`;
							notes.push(`${issue.severity} ${said}`);
							spoken.warnings.push(said);
						}
						const flags = [...new Set(check.risks)].filter(
							(code) => code !== "published_ports",
						);
						if (flags.length > 0)
							notes.push(
								`risk flags: ${flags.join(", ")}. The owner has to approve a revision with these in the panel before it can run.`,
							);
						const broken = check.issues.some((i) => i.severity === "error");
						spoken.said = [
							broken
								? "Saved as a draft. It has errors and will not deploy."
								: flags.length > 0
									? "Saved as a draft. It needs your approval before it can run."
									: "Saved as a draft. It runs when you deploy it.",
							...needsApproval(flags),
						];
					}
					for (const item of input.env ?? []) {
						await ctx.caller.stacks.env.set({
							name,
							key: item.key,
							kind: kindOf(item),
							value: item.value,
						});
						done.push(`variable ${item.key} set (${kindOf(item)})`);
						if (item.secret === false && kindOf(item) === "secret") {
							const stored = `${item.key} looks like a secret, so it was stored as one`;
							notes.push(stored);
							spoken.warnings.push(stored);
						}
					}
					if (input.settings !== undefined) {
						const patch = Object.fromEntries(
							Object.entries(input.settings).filter(([, v]) => v !== undefined),
						);
						if (Object.keys(patch).length > 0) {
							await ctx.caller.stacks.settings.update({
								name,
								patch: patch as typeof input.settings,
							});
							done.push(`settings: ${Object.keys(patch).sort().join(", ")}`);
						}
					}
					const publishing = input.publishing;
					if (publishing?.internal || publishing?.publicHostname) {
						const exposure = await ctx.caller.stacks.publishing.get({ name });
						if (publishing.internal) {
							const label = publishing.internal.label ?? name;
							if (exposure.internal.some((n) => n.label === label))
								done.push(`internal name ${label}: already there`);
							else {
								await ctx.caller.stacks.publishing.addInternal({
									name,
									label,
									service: publishing.internal.service,
									port: publishing.internal.port,
								});
								done.push(
									`internal name ${label} -> ${publishing.internal.service}:${publishing.internal.port}`,
								);
							}
						}
						if (publishing.publicHostname) {
							const spec = publishing.publicHostname;
							const hostname = `${spec.label}.${spec.zone}`;
							if (exposure.hostnames.some((h) => h.hostname === hostname))
								done.push(`public name ${hostname}: already there`);
							else {
								await ctx.caller.stacks.publishing.hostnames.add({
									name,
									spec,
								});
								done.push(
									`public name ${hostname} -> ${spec.service}:${spec.port}`,
								);
							}
						}
					}
					return `Updated ${name}: ${done.join("; ")}.${
						notes.length > 0
							? `\nNotes:\n${notes.map((n) => `- ${n}`).join("\n")}`
							: ""
					}\nThe changes are a draft; stack_deploy runs them. Link: ${stackLink(name)}`;
				});
				return compared
					? {
							...result,
							facts: {
								change: { ...compared, ...spoken, stack: input.name },
							},
						}
					: result;
			},
		});

		registry.registerTool({
			name: "stack_deploy",
			shows: "job",
			description:
				"Deploy a stack's current draft (compose file and variables) and wait for the result. If the revision carries risk flags or waits for approval, it is NOT deployed: the owner approves it in the panel. This tool cannot acknowledge risks.",
			risk: askedElsewhere,
			input: z.object({
				name: StackName,
				box: BoxByName,
				message: z.string().max(200).optional(),
				acknowledge: z
					.array(z.string())
					.max(20)
					.optional()
					.describe("Not allowed: only the owner acknowledges risks."),
			}),
			execute: async (input, ctx) => {
				let job: ViewFacts["job"];
				const result = await respond(input.name, async () => {
					if ((input.acknowledge?.length ?? 0) > 0)
						throw new ToolFailure(
							`I cannot acknowledge risks. The owner approves the revision in the panel (${stackLink(input.name)}).`,
						);
					await assertStackBox(ctx, input.name, input.box);
					return deployStack(
						ctx,
						input.name,
						input.message,
						(seen) => (job = seen),
					);
				});
				return job ? { ...result, facts: { job } } : result;
			},
		});

		registry.registerTool({
			name: "stack_rollback",
			shows: "pairs",
			description:
				"Deploy an earlier revision that was deployed successfully (see stack_get, Revisions) and wait for the result. For an inline stack it also puts the stack's files back as they were in that revision: files made since are deleted, changed ones replaced. Such a rollback is refused with the list of files unless the call sets `restoreFiles: true`, which always asks the owner.",
			// final review I-2: restoring the files deletes and replaces them, which the file tools never do without asking
			risk: (input) =>
				input?.restoreFiles === true ? "always" : askedElsewhere(input),
			input: z.object({
				name: StackName,
				box: BoxByName,
				rev: z.number().int().min(0),
				restoreFiles: z
					.boolean()
					.default(false)
					.describe(
						"Only when the rollback deletes or replaces files of the stack (it is refused with the list otherwise). Such a call always asks the owner.",
					),
			}),
			execute: (input, ctx) =>
				respond(input.name, async () => {
					await assertStackBox(ctx, input.name, input.box);
					const detail = await ctx.caller.stacks.get({ name: input.name });
					if (detail.busy)
						throw new ToolFailure(
							`The stack ${input.name} is busy (${detail.busy.op}); try again when it is done.`,
						);
					if (detail.box) {
						// which files of another box's app would change cannot be listed: its files are restored only on the owner's word
						if (detail.source === "inline" && !input.restoreFiles) {
							const label = (await boxLabels(ctx))(detail.box);
							return `Not rolled back: which files of ${input.name} change is not shown for apps on ${label} yet. A rollback there puts back the files of revision ${input.rev} if ${label} still has its copy: files made since are deleted, changed ones replaced. Call again with restoreFiles: true; that asks the owner.`;
						}
					} else {
						const plan = await ctx.caller.stacks.filesRestorePlan({
							name: input.name,
							rev: input.rev,
						});
						// a result, not a ToolFailure: the file names come from the stack folder (see the rules above)
						if (plan.versioned && plan.total > 0 && !input.restoreFiles) {
							return restoreRefusal(input.name, input.rev, plan);
						}
					}
					const started = await ctx.caller.stacks.rollback({
						name: input.name,
						rev: input.rev,
						opId: randomUUID(),
					});
					const end = await waitForJob(ctx, started.jobId, deployWaitMs);
					const after =
						end.state === "stopped"
							? undefined
							: await untilIdle(ctx, input.name);
					if (after?.approval)
						// a rollback that parked for the owner ends its job well, but nothing was deployed
						return `Job ${started.jobId} (revision ${started.rev}) did not roll ${input.name} back.\n${waitingForOwner(input.name, after.approval.risks)}`;
					return jobSentence(
						`Rollback of ${input.name} to revision ${input.rev} (new revision ${started.rev})`,
						started.jobId,
						end,
					);
				}),
		});

		registry.registerTool({
			name: "stack_power",
			shows: "job",
			description:
				"Start, stop or restart a stack (or one of its services) and wait for the result.",
			risk: askedElsewhere,
			input: z.object({
				name: StackName,
				box: BoxByName,
				action: z.enum(["start", "stop", "restart"]),
				service: ServiceName.optional(),
			}),
			execute: async (input, ctx) => {
				let job: ViewFacts["job"];
				const result = await respond(input.name, async () => {
					await assertStackBox(ctx, input.name, input.box);
					const started = await ctx.caller.stacks.action({
						name: input.name,
						action: input.action,
						...(input.service ? { service: input.service } : {}),
						opId: randomUUID(),
					});
					const end = await waitForJob(ctx, started.jobId, deployWaitMs);
					job = {
						...end.facts,
						...endSpoken(end, input.action),
						stack: input.name,
					};
					if (end.state !== "stopped") await untilIdle(ctx, input.name);
					return jobSentence(
						`${input.action} of ${input.name}${input.service ? ` (${input.service})` : ""}`,
						started.jobId,
						end,
					);
				});
				return job ? { ...result, facts: { job } } : result;
			},
		});

		registry.registerTool({
			name: "stack_data_move",
			shows: "job",
			description:
				"Move the data of a stack (its named volumes and the folders inside its own folder) to another place of this server: the system disk or a data disk. The stack is stopped while its data is copied and checked, and started again after that; when anything fails it goes on from the old place. The old copy is kept until the owner deletes it. Data others use too, on a share or in the owner's own folders is not moved. Waits a while, then gives the job to look at.",
			// stops the app for as long as the copy takes: the owner is asked, and an API token needs the Always ceiling (mcp/adapter.ts)
			risk: "control",
			input: z.object({
				name: StackName,
				to: PlaceByName.describe(
					"Where the data goes: 'system' for the system disk, or a data disk by its name.",
				),
			}),
			execute: async (input, ctx) => {
				let job: ViewFacts["job"];
				const result = await respond(input.name, async () => {
					const to = (await placeOf(ctx, input.to, "apps")) ?? "system";
					const { jobId } = await ctx.caller.stacks.data.move({
						name: input.name,
						to,
						stop: true,
						opId: randomUUID(),
					});
					if (jobId === null)
						return `${input.name} has no data to copy yet. What it gets from now on goes to ${input.to}.`;
					const end = await waitForJob(ctx, jobId, deployWaitMs);
					job = {
						...end.facts,
						...(end.state === "succeeded"
							? { said: [OLD_COPY_STAYS] }
							: end.state === "waiting" || end.state === "stopped"
								? { said: [GOES_ON] }
								: {}),
						stack: input.name,
					};
					if (end.state !== "stopped" && end.state !== "waiting")
						await untilIdle(ctx, input.name);
					return `${jobSentence(`Moving the data of ${input.name} to ${input.to}`, jobId, end)}${end.state === "succeeded" ? ` ${OLD_COPY_STAYS}` : ""}`;
				});
				return job ? { ...result, facts: { job } } : result;
			},
		});

		registry.registerTool({
			name: "container_power",
			shows: "pairs",
			description: "Start, stop or restart one container (by name or id).",
			risk: askedElsewhere,
			input: z.object({
				container: z.string().min(1).max(128),
				action: z.enum(["start", "stop", "restart"]),
				box: BoxByName,
			}),
			execute: (input, ctx) =>
				respond(undefined, async () => {
					const found = await containerOf(
						ctx,
						input.container,
						input.box,
						"change",
					);
					await ctx.caller.docker.containers.action({
						id: found.id,
						action: input.action,
						...(found.box ? { box: found.box } : {}),
					});
					const where = found.box ? onBox(found, await boxLabels(ctx)) : "";
					return `Container ${found.name}${where}: ${input.action} done.`;
				}),
		});

		registry.registerTool({
			name: "image_pull",
			shows: "job",
			description:
				"Pull an image (for example `nginx:1.27`) and wait for the pull to finish.",
			// on another box the pull also sends the registry's login there
			risk: askedElsewhere,
			input: z.object({ ref: z.string().min(1).max(255), box: BoxByName }),
			execute: async (input, ctx) => {
				let job: ViewFacts["job"];
				const result = await respond(undefined, async () => {
					const box = await namedBox(ctx, input.box);
					const started = await ctx.caller.docker.images.pull({
						ref: input.ref,
						opId: randomUUID(),
						...(box ? { box } : {}),
					});
					const end = await waitForJob(ctx, started.jobId, pullWaitMs);
					job = { ...end.facts, ...endSpoken(end, "pull") };
					const where =
						box && box !== "local" ? onBox({ box }, await boxLabels(ctx)) : "";
					return jobSentence(
						`Pull of ${input.ref}${where.replace(/^,/, "")}`,
						started.jobId,
						end,
					);
				});
				return job ? { ...result, facts: { job } } : result;
			},
		});

		registry.registerTool({
			name: "volume_create",
			shows: "pairs",
			description:
				"Create a Docker volume: `local` (inside Docker's own folder) or `nfs` (a subfolder of a NAS share set up in neod).",
			risk: "safe",
			input: z.object({
				name: VolumeName,
				driver: z.enum(["local", "nfs"]).default("local"),
				nfs: z
					.object({
						mount: z.string().regex(/^[a-z][a-z0-9]{0,30}$/),
						subdir: z.string().min(1).max(200),
					})
					.optional(),
			}),
			execute: (input, ctx) =>
				respond(undefined, async () => {
					await ctx.caller.docker.volumes.create(
						input.driver === "nfs"
							? {
									name: input.name,
									driver: "nfs",
									...(input.nfs ? { nfs: input.nfs } : {}),
								}
							: { name: input.name, driver: "local" },
					);
					return `Created the ${input.driver} volume ${input.name}.`;
				}),
		});

		// ---- always asks ----

		registry.registerTool({
			name: "stack_delete",
			shows: "pairs",
			description:
				"Delete a stack: its containers, its record and its secrets. `removeVolumes` also deletes its data volumes; `removeProjectDir` also deletes the project folder when neod owns it. The owner always has to approve this.",
			risk: "always",
			input: z.object({
				name: StackName,
				box: BoxByName,
				removeVolumes: z.boolean().default(false),
				removeProjectDir: z.boolean().default(false),
			}),
			execute: (input, ctx) =>
				respond(input.name, async () => {
					await assertStackBox(ctx, input.name, input.box);
					const started = await ctx.caller.stacks.delete({
						name: input.name,
						confirm: input.name,
						removeVolumes: input.removeVolumes,
						removeProjectDir: input.removeProjectDir,
						opId: randomUUID(),
					});
					const end = await waitForJob(ctx, started.jobId, deployWaitMs);
					return jobSentence(`Delete of ${input.name}`, started.jobId, end);
				}),
		});

		registry.registerTool({
			name: "volume_delete",
			shows: "pairs",
			description:
				"Delete one Docker volume and the data in it. Docker refuses a volume a container uses. The owner always has to approve this.",
			risk: "always",
			input: z.object({ name: VolumeName, box: BoxByName }),
			execute: (input, ctx) =>
				respond(undefined, async () => {
					const box = await namedBox(ctx, input.box);
					// without a box, a name that another box has too (or only) is not taken for this server's
					if (box === undefined && (await otherBoxes(ctx))) {
						const all = await ctx.caller.docker.volumes.list({ boxes: true });
						const on = all
							.filter((v) => v.name === input.name)
							.map((v) => v.box ?? "local");
						if (on.some((b) => b !== "local")) {
							const label = await boxLabels(ctx);
							throw new ToolFailure(
								`Say which box: that volume is on ${on.map(label).join(" and ")}.`,
							);
						}
					}
					await ctx.caller.docker.volumes.remove({
						name: input.name,
						confirm: input.name,
						...(box ? { box } : {}),
					});
					const where = box ? onBox({ box }, await boxLabels(ctx)) : "";
					return `Deleted the volume ${input.name}${where}.`;
				}),
		});

		registry.registerTool({
			name: "image_prune",
			shows: "pairs",
			description:
				"Remove unused images: only dangling ones, or with `all` every image no container uses. Without `box` on this server. The owner always has to approve this.",
			risk: "always",
			input: z.object({ all: z.boolean().default(false), box: BoxByName }),
			execute: (input, ctx) =>
				respond(undefined, async () => {
					const box = await namedBox(ctx, input.box);
					const result = await ctx.caller.docker.images.prune({
						all: input.all,
						...(box ? { box } : {}),
					});
					const where =
						box && box !== "local"
							? onBox({ box }, await boxLabels(ctx)).replace(/^,/, "")
							: "";
					return `Removed ${result.removed.length} images${where}, freed ${size(result.reclaimedBytes)}.${
						result.removed.length > 0
							? `\n${result.removed.slice(0, 50).join("\n")}`
							: ""
					}`;
				}),
		});

		registry.registerTool({
			name: "volume_prune",
			shows: "pairs",
			description:
				"Delete unused volumes and the data in them: volumes that belong to no stack, are not NAS volumes, have no backup and no container uses. Pass `names` (from volumes_list) so the owner sees exactly what goes; without names every such volume goes. Without `box` only this server's volumes. The owner always has to approve this.",
			risk: "always",
			input: z.object({
				names: z.array(VolumeName).min(1).max(100).optional(),
				box: BoxByName,
			}),
			execute: (input, ctx) =>
				respond(undefined, async () => {
					const named = await namedBox(ctx, input.box);
					// without a box, a name that another box has too (or only) is not taken for this server's
					if (named === undefined && input.names && (await otherBoxes(ctx))) {
						const away = (
							await ctx.caller.docker.volumes.list({ boxes: true })
						).filter(
							(v) =>
								input.names?.includes(v.name) && (v.box ?? "local") !== "local",
						);
						if (away.length > 0) {
							const label = await boxLabels(ctx);
							throw new ToolFailure(
								`Say which box: ${[...new Set(away.map((v) => `${v.name} is on ${label(v.box)}`))].join(", ")}.`,
							);
						}
					}
					const box = named ?? "local";
					const all = (
						await ctx.caller.docker.volumes.list(
							box === "local" ? undefined : { boxes: true },
						)
					).filter((v) => (v.box ?? "local") === box);
					const prunable = (v: DockerVolume) =>
						v.stack === null &&
						// an app's data that neod placed, or an old copy of it, which only the owner deletes
						!v.data &&
						!v.inUse &&
						v.nfs === null &&
						!v.backup?.enabled;
					const wanted = input.names
						? all.filter((v) => input.names?.includes(v.name))
						: all;
					const skipped = (input.names ?? []).filter(
						(n) => !wanted.some((v) => v.name === n && prunable(v)),
					);
					const removed: string[] = [];
					for (const volume of wanted.filter(prunable)) {
						if (ctx.signal.aborted) break;
						try {
							await ctx.caller.docker.volumes.remove({
								name: volume.name,
								confirm: volume.name,
								...(box === "local" ? {} : { box }),
							});
							removed.push(volume.name);
						} catch (error) {
							// Docker refuses a volume a container uses: it stays, and the rest goes on. A volume that vanished
							// between the list and the remove (NOT_FOUND, say the panel deleted it) is skipped the same way.
							// Any other refusal (a stale login, a broken host) is not "in use" and goes up unchanged.
							const code =
								error instanceof TRPCError && error.cause instanceof NeoError
									? error.cause.code
									: undefined;
							if (
								code !== "CONFLICT" &&
								code !== "INVALID" &&
								code !== "NOT_FOUND"
							)
								throw error;
							skipped.push(volume.name);
						}
					}
					return `Deleted ${removed.length} volumes${removed.length > 0 ? `: ${removed.join(", ")}` : ""}.${
						skipped.length > 0
							? `\nNot deleted (in use, owned by a stack, NAS, backed up or already gone): ${skipped.join(", ")}`
							: ""
					}${ctx.signal.aborted ? "\nStopped before the rest." : ""}`;
				}),
		});
	};
}

// ---- the rows of the lists: a line for the model and its cells for the card, both from the same data ----

type Docker = ToolCtx["caller"]["docker"];
type Item<List extends (...args: never[]) => Promise<readonly unknown[]>> =
	Awaited<ReturnType<List>>[number];

/** What a line says after its columns, each part behind a comma, and the same as one cell. */
const notes = (...parts: string[]) => {
	const said = parts.filter((part) => part !== "");
	return {
		line: said.map((part) => `, ${part}`).join(""),
		cell: said.join(", "),
	};
};

function stackRow(
	s: Item<ToolCtx["caller"]["stacks"]["list"]>,
	label: BoxLabel,
): TableRow {
	const state = `${s.state}${s.busy ? ` (busy: ${s.busy.op})` : ""}`;
	const containers = `${s.containers.up}/${s.containers.total}`;
	const deploy = s.lastDeploy
		? `r${s.lastDeploy.rev} ${s.lastDeploy.result} ${when(s.lastDeploy.at)}`
		: "never";
	const away = s.offlineSince
		? ` (the box is away since ${when(s.offlineSince)})`
		: "";
	const after = notes(
		s.box ? `on ${label(s.box)} (not backed up)${away}` : "",
		s.pendingApproval ? "WAITING FOR THE OWNER'S APPROVAL" : "",
		s.publicHostnames.length > 0 ? `public ${s.publicHostnames.join(" ")}` : "",
		s.internalUrl ? `internal ${s.internalUrl}` : "",
	);
	return tableRow(
		`${s.name}: ${state}, ${containers} containers up, source ${s.source}, last deploy ${deploy}${after.line}`,
		s.name,
		state,
		containers,
		deploy,
		after.cell,
	);
}

/** `, on <box>` without its comma. */
const boxNote = (entry: Parameters<typeof onBox>[0], label: BoxLabel) =>
	onBox(entry, label).replace(/^, /, "");

function containerRow(
	c: Item<Docker["containers"]["list"]>,
	label: BoxLabel,
): TableRow {
	const state = `${c.state}${c.health ? ` (${c.health})` : ""}${c.exitCode !== null && c.state !== "running" ? ` exit ${c.exitCode}` : ""}`;
	const memory = c.memoryBytes !== null ? size(c.memoryBytes) : "";
	const restarts = c.restartCount > 0 ? `restarts ${c.restartCount}` : "";
	const ports = c.ports.length > 0 ? `ports ${c.ports.join(" ")}` : "";
	const box = boxNote(c, label);
	return tableRow(
		`${c.name} [${c.id.slice(0, 12)}] ${state}, ${c.stack ? `stack ${c.stack}` : "no stack"}, image ${c.image}${notes(restarts, ports, memory && `memory ${memory}`, box).line}`,
		c.name,
		state,
		c.stack ?? "",
		c.image,
		memory,
		notes(restarts, ports, box).cell,
	);
}

function imageRow(
	i: Item<Docker["images"]["list"]>,
	label: BoxLabel,
): TableRow {
	const name = i.repo ? `${i.repo}:${i.tag ?? "<none>"}` : "<untagged>";
	const bytes = size(i.sizeBytes);
	const users = i.usedBy.join(", ");
	const after = notes(
		i.update?.available ? "UPDATE AVAILABLE" : "",
		boxNote(i, label),
	);
	return tableRow(
		`${name} [${i.id.replace(/^sha256:/, "").slice(0, 12)}] ${bytes}, ${i.containers} containers${users ? ` (${users})` : ""}${after.line}`,
		name,
		bytes,
		users,
		after.cell,
	);
}

function volumeRow(
	v: Item<Docker["volumes"]["list"]>,
	label: BoxLabel,
): TableRow {
	const driver = `${v.driver}${v.nfs ? ` (NAS ${v.nfs.mount}/${v.nfs.subdir})` : ""}`;
	const bytes = size(v.sizeBytes);
	const use = v.inUse ? "in use" : "unused";
	const after = notes(backupNote(v), boxNote(v, label));
	return tableRow(
		`${describeVolume(v)}${onBox(v, label)}`,
		v.name,
		driver,
		bytes,
		v.stack ?? "",
		use,
		after.cell,
	);
}

function networkRow(
	n: Item<Docker["networks"]["list"]>,
	label: BoxLabel,
): TableRow {
	const after = notes(
		n.system ? "system" : "",
		n.neoManaged ? "managed by neod" : "",
		boxNote(n, label),
	);
	return tableRow(
		`${n.name} ${n.driver}${n.subnet ? ` ${n.subnet}` : ""}${n.internal ? " internal" : ""}${n.stack ? `, stack ${n.stack}` : ""}, ${n.containers} containers${after.line}`,
		n.name,
		n.driver,
		n.subnet ?? "",
		n.stack ?? "",
		`${n.containers}`,
		notes(n.internal ? "internal" : "", after.cell).cell,
	);
}

const backupNote = (v: DockerVolume) =>
	v.backup
		? `backup ${v.backup.enabled ? "on" : "off"}${v.backup.lastResult ? ` (last ${v.backup.lastResult} ${when(v.backup.lastAt)})` : ""}`
		: "";

function describeVolume(v: DockerVolume): string {
	return `${v.name} ${v.driver}${v.nfs ? ` (NAS ${v.nfs.mount}/${v.nfs.subdir})` : ""}, ${size(v.sizeBytes)}, ${v.stack ? `stack ${v.stack}` : "no stack"}, ${v.inUse ? "in use" : "unused"}${notes(backupNote(v)).line}`;
}

function deployKeyLine(key: NonNullable<StackDetail["deployKey"]>): string {
	return `Deploy key (add as a read-only deploy key in the repository): ${key.publicKey}, fingerprint ${key.fingerprint}`;
}

function describeStack(d: StackDetail): string {
	const hooks = !(d.hooks.pre.trim() || d.hooks.post.trim())
		? "none"
		: d.withheld
			? "set (shown only with full access)"
			: "set";
	const lines = [
		`Stack ${d.name}: ${d.state}${d.busy ? ` (busy: ${d.busy.op})` : ""}, source ${d.source}${d.gitBranch ? ` ${d.gitBranch}` : ""}, ${d.containers.up}/${d.containers.total} containers up. Link: ${stackLink(d.name)}`,
		`Deployed revision: ${d.deployedRev === null ? "none" : `r${d.deployedRev}`}${d.composeDirty ? "; the compose draft differs from it" : ""}${d.envDirty ? "; the variables changed since" : ""}`,
		`Auto deploy: ${d.autoDeploy.mode}; restart policy: ${d.restartPolicy}; hooks: ${hooks}; LAN access: ${d.lanAccess ? "yes" : "no"}`,
	];
	if (d.deployKey) lines.push(deployKeyLine(d.deployKey));
	if (d.description) lines.push(`Description: ${d.description}`);
	if (d.tags.length > 0) lines.push(`Tags: ${d.tags.join(", ")}`);
	if (d.approval)
		lines.push(
			`WAITING FOR THE OWNER'S APPROVAL in the panel: ${d.approval.risks.join(", ") || "a new revision"}. The Assistant cannot approve or deploy it.`,
		);
	if (d.services.length > 0)
		lines.push(
			`Services: ${d.services
				.map((s) => `${s.name} (${s.image ?? "build"})`)
				.join(", ")}`,
		);
	if (d.containerList.length > 0)
		lines.push(
			`Containers: ${d.containerList
				.map((c) => `${c.name} [${c.id.slice(0, 12)}] ${c.state}`)
				.join(", ")}`,
		);
	return lines.join("\n");
}

/** The Docker tools with the defaults. `tools/index.ts` lists this one. */
export const dockerTools: ToolModule = (registry, deps) => {
	const supplied = deps.dockerSecretValues;
	return createDockerTools(
		typeof supplied === "function"
			? { secretValues: supplied as (stack: string) => string[] }
			: {},
	)(registry, deps);
};
