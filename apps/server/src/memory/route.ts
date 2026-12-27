import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
	AnswerRequest,
	ClaudeMemImportRequest,
	ConnectRequest,
	type HelloReply,
	HelloRequest,
	LeaveRequest,
	ListRequest,
	MEMORY_BODY_MAX,
	MEMORY_TOLD_MAX,
	type MemoryTimelineSettings,
	type NoteStatusReply,
	NoteStatusRequest,
	type NotesReply,
	NotesRequest,
	type RememberReply,
	RememberRequest,
	type RowsReply,
	RowsRequest,
	removeSecrets,
	type SummaryReply,
	SummaryRequest,
	saidSentence,
	typedSentence,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ApiTokenRow, TokenService } from "../api-tokens/service.js";
import { writeAudit } from "../auth/audit.js";
import { RateLimiter } from "../auth/ratelimit.js";
import type { Db } from "../db/open.js";
import { memoryDevice, memoryDraw, memorySession } from "../db/schema.js";
import { ingressOf } from "../ingress/mark.js";
import { isLoopback, unmapAddress } from "../terminal/transport.js";
import type { Counts } from "./activity/counts.js";
import { receiveActivity, receiveCounts } from "./activity/receive.js";
import type { Activity } from "./activity/store.js";
import { cleanFolder, cleanName, cleanRows, cleanTitle } from "./clean.js";
import type { DeviceRow, Devices } from "./devices.js";
import type { Pending } from "./draw/pending.js";
import { MemoryLater, MemoryStopped } from "./errors.js";
import { type Facts, factDevice } from "./facts/store.js";
import type { ClaudeMemImport } from "./import/claude-mem.js";
import type { Lists } from "./lists.js";
import { type Projects, stopFor, TooManyFolders } from "./projects.js";
import type { RawSession, RawStore } from "./raw-store.js";
import type { NoteStatus } from "./running/status.js";
import type { RunningNotes } from "./running/store.js";
import { deviceScope, shownName, showsFrom } from "./search.js";
import { noteForm, startForm, toldFacts, toldNotes } from "./summary.js";

// The device protocol: `POST /api/memory/device/{connect,hello,answer,rows,notes,note-status,summary,remember,mcp,activity,counts}`. Like
// `/mcp` it is served on the panel's own app only, never on the tunnel ingress app, and only when Caddy on loopback says the
// request came in on the internal listener. A reply is the protocol's own shape or `{ error: <short code> }` (with `retryAfter` seconds for `later`): never
// a word of a conversation, a path of this server or a name of a project. Nothing of a body is ever logged.

export const MEMORY_DEVICE_PATH = "/api/memory/device";
export const MEMORY_DEVICE_NAMES = [
	"connect",
	"hello",
	"answer",
	"rows",
	"notes",
	"note-status",
	"summary",
	"remember",
	"mcp",
	"activity",
	"counts",
	"import",
	"list",
	"leave",
] as const;
type Name = (typeof MEMORY_DEVICE_NAMES)[number];

export const isMemoryDevicePath = (url: string): boolean => {
	const path = url.split("?")[0];
	return MEMORY_DEVICE_NAMES.some(
		(name) => path === `${MEMORY_DEVICE_PATH}/${name}`,
	);
};

const METHODS = [
	"GET",
	"HEAD",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
	"OPTIONS",
] as const;

/** How much may arrive in one window. A computer back after days is told to wait, and sends on. */
export interface MemoryLimits {
	windowMs: number;
	deviceRequests: number;
	deviceBytes: number;
	addressRequests: number;
	/** Requests of one computer's import of claude-mem, of 100 things each. */
	importRequests: number;
}

const LIMITS: MemoryLimits = {
	windowMs: 60_000,
	deviceRequests: 300,
	deviceBytes: 64 * 1024 * 1024,
	addressRequests: 600,
	importRequests: 60,
};

/** Wrong codes from all addresses together, so many addresses do not help to guess one. */
const CODES_IN_ALL = 30;
/** The pause the failure counters impose (their window). */
const PAUSE_S = 900;

/** Counts requests and bytes per key in fixed windows; `take` answers 0, or the seconds to wait (and counts nothing). */
function createBudget(windowMs: number) {
	const used = new Map<
		string,
		{ since: number; requests: number; bytes: number }
	>();
	return (
		key: string,
		bytes: number,
		now: number,
		maxRequests: number,
		maxBytes = Number.POSITIVE_INFINITY,
	): number => {
		for (const [other, entry] of used)
			if (now - entry.since >= windowMs) used.delete(other);
		const entry = used.get(key) ?? { since: now, requests: 0, bytes: 0 };
		if (entry.requests >= maxRequests || entry.bytes + bytes > maxBytes)
			return Math.max(1, Math.ceil((entry.since + windowMs - now) / 1000));
		entry.requests++;
		entry.bytes += bytes;
		used.set(key, entry);
		return 0;
	};
}

export interface MemoryRouteDeps {
	db: Db;
	clock: () => number;
	tokens: TokenService;
	devices: Devices;
	projects: Projects;
	lists: Lists;
	activity: Pick<Activity, "add" | "lost">;
	/** The token sums of folders answered No. */
	counts: Pick<Counts, "counting" | "add">;
	/** Which sources the owner collects. */
	collect(): MemoryTimelineSettings["collect"];
	raw: RawStore;
	/** What `summary` tells and `remember` keeps. */
	facts: Pick<Facts, "list" | "add">;
	/** The time zone of the owner's page, for the days a summary names. */
	zone?: () => string | undefined;
	/** Where the rows of "Only facts" folders wait; without it they are not taken. */
	pending?: Pick<Pending, "append">;
	limits?: Partial<MemoryLimits>;
	/** False while neod may not take anything: its list of decisions is not to be trusted. */
	open(): boolean;
	/** Whether the owner deleted this computer's conversation of this id. */
	gone(device: string, session: string): boolean;
	/** Whether this computer is to write running notes now. */
	writesNotes(device: string): boolean;
	/** Since when: nothing written before is noted. */
	notesSince(device: string): number;
	/** Whether anybody writes them: then a session is told of the recent ones at its start. */
	notesOn(): boolean;
	/** Where what a computer says of its notes' pauses and calls goes. */
	status: Pick<NoteStatus, "add">;
	/** Where its notes and summaries go, and where a session's start takes them from. */
	running: Pick<
		RunningNotes,
		"add" | "recent" | "deleted" | "forForm" | "numberOf"
	>;
	/** The import of claude-mem; without it there is none. */
	claudeMem?: Pick<
		ClaudeMemImport,
		"wanted" | "namesAsked" | "receive" | "startList"
	>;
	/** Rows of this session were stored (the search index listens). */
	stored(session: RawSession): void;
	/** The same, for drawing facts: when the session is due, and whether a person types in it. */
	delivered?(session: string, interactive: boolean): void;
	/** Answers a memory tool call of a computer on the raw response; without it there are no tools. */
	mcp?(
		device: string,
		body: unknown,
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void>;
	/** Whether a browser's `Origin` is one of the panel's own. A request without one is not a browser's. */
	originAllowed(origin: string | undefined): boolean;
	peerAddress?: (request: IncomingMessage) => string | undefined;
	/** The client's address as the panel judges it (Caddy's forwarding header from a loopback peer). */
	clientIp(request: FastifyRequest, peer: string): string;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

const bearerOf = (
	header: string | string[] | undefined,
): string | undefined => {
	if (typeof header !== "string") return undefined;
	return /^Bearer ([^\s]+)$/i.exec(header.trim())?.[1];
};

function refuse(
	reply: FastifyReply,
	status: number,
	error: string,
	retryAfter?: number,
) {
	if (retryAfter !== undefined) reply.header("retry-after", String(retryAfter));
	return reply
		.code(status)
		.header("cache-control", "no-store")
		.send({ error, ...(retryAfter === undefined ? {} : { retryAfter }) });
}

type Authed = FastifyRequest & {
	memory?: {
		ip: string;
		/** Absent on `connect` only. */
		computer?: { device: DeviceRow; token: ApiTokenRow };
	};
};

/** Starts the import of the notes a confirmed list asked for, once the computer has said claude-mem is there. */
export function startListNotes(
	deps: Pick<MemoryRouteDeps, "lists" | "claudeMem">,
	device: string,
): void {
	const ids = deps.lists.notes(device);
	if (ids && deps.claudeMem?.startList(device, ids))
		deps.lists.notesStarted(device);
}

export function registerMemoryRoute(
	app: FastifyInstance,
	deps: MemoryRouteDeps,
): void {
	const { db, clock, tokens, devices, projects, raw } = deps;
	const limits = { ...LIMITS, ...deps.limits };
	const budget = createBudget(limits.windowMs);
	const badTokens = new RateLimiter();
	const badCodes = new RateLimiter();
	const badCodesInAll = new RateLimiter(CODES_IN_ALL);
	// one delivery is cleaned at a time, so the panel is served between its pieces however many computers send
	let cleaning: Promise<unknown> = Promise.resolve();
	const clean = <T>(task: () => Promise<T>): Promise<T> => {
		const run = cleaning.then(task);
		cleaning = run.catch(() => {});
		return run;
	};

	async function connect(body: unknown, ip: string, reply: FastifyReply) {
		const request = ConnectRequest.safeParse(body);
		if (!request.success) return refuse(reply, 400, "invalid");
		const now = clock();
		// counted before the code is looked at, so tries made at once cannot all pass
		if (badCodesInAll.blocked("all", now) || !badCodes.take(ip, now))
			return refuse(reply, 429, "later", PAUSE_S);
		if (!devices.redeem(request.data.code)) {
			badCodesInAll.fail("all", now);
			return refuse(reply, 401, "code");
		}
		badCodes.reset(ip);
		const name = cleanName(request.data.name);
		const made = devices.connect({
			name,
			platform: request.data.platform,
			installation: request.data.installation,
		});
		writeAudit(db, clock(), {
			action: "memory.device.connect",
			target: name,
			ip,
			detail: { device: made.device },
		});
		return reply.send(made);
	}

	function hello(body: unknown, device: DeviceRow, reply: FastifyReply) {
		const request = HelloRequest.safeParse(body);
		if (!request.success) return refuse(reply, 400, "invalid");
		const folders = request.data.folders.map((folder) => ({
			localId: folder.localId,
			name: cleanName(folder.name),
			...(folder.tooLarge ? { tooLarge: true as const } : {}),
			...(folder.waits ? { waits: true as const } : {}),
		}));
		const { installation, holds } = request.data;
		if (installation) devices.installed(device.id, installation);
		// before the folders are named: a held one goes into the project this computer had it in
		if (holds) projects.hold(device.id, holds);
		const heard = projects.hello(device.id, folders);
		const others = projects.others(
			device.id,
			folders.map((folder) => folder.localId),
		);
		const wanted = deps.claudeMem?.wanted(device.id);
		return reply.send({
			projects: heard,
			...(others.length > 0 && { others }),
			...(deps.counts.counting(device.id) && { countNo: true }),
			...(deps.writesNotes(device.id) && {
				runningNotes: true,
				notesFor: Math.max(0, clock() - deps.notesSince(device.id)),
				noteFields: 2 as const,
				noteQuotes: true as const,
			}),
			...(wanted && { claudeMem: wanted }),
			...(deps.claudeMem?.namesAsked(device.id) && {
				claudeMemNames: true as const,
			}),
		} satisfies HelloReply);
	}

	/** The list ticked with the `neod` command: handed in, then asked after until the owner decided. */
	function list(body: unknown, device: DeviceRow, reply: FastifyReply) {
		const request = ListRequest.safeParse(body);
		if (!request.success) return refuse(reply, 400, "invalid");
		if ("items" in request.data)
			return reply.send({ id: deps.lists.put(device.id, request.data.items) });
		const { id, took } = request.data;
		if (took) {
			deps.lists.took(device.id, id, took);
			startListNotes(deps, device.id);
		}
		return reply.send({ state: deps.lists.state(device.id, id) });
	}

	/** Before the `neod` command takes the plugin away: the computer's own access ends, as when the owner removes it. */
	function leave(body: unknown, device: DeviceRow, reply: FastifyReply) {
		if (!LeaveRequest.safeParse(body).success)
			return refuse(reply, 400, "invalid");
		devices.remove(device.id);
		return reply.send({});
	}

	/** What a computer's claude-mem holds, and batches of it (`import/claude-mem.ts`). */
	async function importBatch(
		body: unknown,
		device: DeviceRow,
		token: ApiTokenRow,
		reply: FastifyReply,
	) {
		if (!deps.claudeMem) return refuse(reply, 404, "not-found");
		const request = ClaudeMemImportRequest.safeParse(body);
		if (!request.success) return refuse(reply, 400, "invalid");
		// a budget of its own: an import of years must not take what the sessions at work need
		const wait = budget(
			`import ${token.id}`,
			0,
			clock(),
			limits.importRequests,
		);
		if (wait) return refuse(reply, 429, "later", wait);
		const answer = await deps.claudeMem.receive(
			device.id,
			request.data,
			() => devices.active(device.id) && tokens.isActive(token.id),
		);
		// a confirmed list whose notes waited for this word: their import starts now
		if ("found" in request.data) startListNotes(deps, device.id);
		if ("refuse" in answer)
			return answer.refuse === "later"
				? refuse(reply, 503, "later", 5)
				: refuse(reply, 403, "forbidden");
		return reply.send(answer.reply);
	}

	function answer(body: unknown, device: DeviceRow, reply: FastifyReply) {
		const request = AnswerRequest.safeParse(body);
		if (!request.success) return refuse(reply, 400, "invalid");
		const { name, folder, repository, ...rest } = request.data;
		return reply.send(
			projects.answer(device.id, {
				...rest,
				name: cleanName(name),
				...(folder === undefined ? {} : { folder: cleanFolder(folder) }),
				// an address with a secret in it is dropped, not rewritten: it names the repository
				...(repository === undefined || removeSecrets(repository).removed > 0
					? {}
					: { repository }),
			}),
		);
	}

	function summary(body: unknown, device: DeviceRow, reply: FastifyReply) {
		const request = SummaryRequest.safeParse(body);
		if (!request.success) return refuse(reply, 400, "invalid");
		const found = projects.approved(device.id, request.data.localId);
		if (!found) return reply.send({ text: "" } satisfies SummaryReply);
		// the session is in this project: what is kept to itself is told to it
		const scope = deviceScope(db, projects, device.id, found.id);
		const { had, brief } = request.data;
		// what the owner deleted of the notes the computer still holds: of a deleted conversation, all of them
		const gone = !had
			? []
			: deps.gone(device.id, had.session)
				? had.ids
				: deps.running.deleted(device.id, had.ids);
		// running notes are of the conversations: for a folder answered Yes only
		const gate = projects.gate(device.id, request.data.localId);
		const noted = gate.allowed && gate.store === "keep" && deps.notesOn();
		const from = (computer: string) => showsFrom(scope, found.id, computer);
		// a note call shows nothing: it gets no text, and none is built
		if (brief)
			return reply.send({
				text: "",
				project: found.id,
				answer: found.answer,
				...(noted && {
					form: noteForm(deps.running, found.id, from, device.id),
				}),
				...(gone.length > 0 && { gone }),
			} satisfies SummaryReply);
		const project = { id: found.id, name: shownName(scope, found) };
		const tag = randomBytes(6).toString("hex");
		const zone = deps.zone?.();
		const may = (from: string | undefined) =>
			showsFrom(scope, found.id, from, "fact");
		const { text, lines } = toldFacts(deps.facts, project, tag, may, zone);
		// what the computer may give again by itself after a compaction, should neod not answer then
		const { text: own, lines: ownLines } = toldFacts(
			deps.facts,
			project,
			tag,
			(maker) => maker === device.id && may(maker),
			zone,
		);
		const notes = noted
			? toldNotes(
					deps.running.recent(found.id, from),
					project,
					tag,
					computerName,
					MEMORY_TOLD_MAX - text.length - 1,
					zone,
				)
			: "";
		const form = noted
			? startForm(
					deps.running,
					project,
					tag,
					from,
					computerName,
					lines,
					ownLines,
					zone,
					device.id,
				)
			: undefined;
		return reply.send({
			text,
			project: found.id,
			answer: found.answer,
			...(notes && { notes }),
			...(form && { form }),
			...(own && { own }),
			...(gone.length > 0 && { gone }),
		} satisfies SummaryReply);
	}

	/** Numbers and fixed words about a computer's running notes: of folders neod takes from, else of no folder. */
	function noteStatus(body: unknown, device: DeviceRow, reply: FastifyReply) {
		const request = NoteStatusRequest.safeParse(body);
		if (!request.success) return refuse(reply, 400, "invalid");
		return reply.send(
			deps.status.add(
				device.id,
				request.data,
				(localId) => projects.approved(device.id, localId)?.id,
			) satisfies NoteStatusReply,
		);
	}

	function computerName(id: string): string {
		return (
			db
				.select({ name: memoryDevice.name })
				.from(memoryDevice)
				.where(eq(memoryDevice.id, id))
				.get()?.name ?? "a computer that is gone"
		);
	}

	function remember(body: unknown, device: DeviceRow, reply: FastifyReply) {
		const request = RememberRequest.safeParse(body);
		if (!request.success) return refuse(reply, 400, "invalid");
		const { localId, text, kind } = request.data;
		const found = projects.approved(device.id, localId);
		if (!found) {
			const gate = projects.gate(device.id, localId);
			return reply.send(
				(gate.allowed
					? { stop: true, answer: null }
					: stopFor(gate)) satisfies RememberReply,
			);
		}
		const session =
			request.data.session === undefined
				? undefined
				: db
						.select({ id: memorySession.id, rows: memorySession.rows })
						.from(memorySession)
						.where(
							and(
								eq(memorySession.projectId, found.id),
								eq(memorySession.externalId, request.data.session),
								eq(memorySession.deviceId, device.id),
							),
						)
						.get();
		// `command`: a person typed it, so it is theirs as written. Anything else is the model's call: only what they typed
		// counts as theirs, checked again here on the sentence and what the computer says stands around it
		const command = request.data.by === "command";
		const typed = command
			? null
			: saidSentence({
					fact: text,
					quote: request.data.quote ?? null,
					source: request.data.around ?? request.data.quote ?? "",
					byOwner: true,
				});
		const ago = request.data.typedAgo;
		const made = deps.facts.add({
			project: found.id,
			kind: kind ?? "fact",
			text: typed?.told ?? text,
			quote: typed?.sentence ?? null,
			title: typed === null ? null : text,
			level: command ? "owner" : typed === null ? "guess" : "said",
			// by neod's clock: the computer only says how long ago
			typedAt: typed === null || ago === undefined ? undefined : clock() - ago,
			origin: command ? "command" : "claude",
			source:
				session && session.rows > 0
					? {
							type: "session",
							session: session.id,
							number: session.rows,
							device: device.id,
							stored: true,
						}
					: { type: "none", device: device.id },
			happenedAt: clock(),
		});
		// a fact this computer may not see is not named to it
		const hidden =
			made.fact !== null &&
			!showsFrom(
				deviceScope(db, projects, device.id, found.id),
				found.id,
				factDevice(made.fact),
				"fact",
			);
		return reply.send({
			id: hidden ? null : (made.fact?.id ?? null),
			// what the owner marked as wrong does not come back: to the computer it is known
			outcome: hidden
				? "added"
				: made.outcome === "refused-wrong"
					? "known"
					: made.outcome === "refused-deleted"
						? "deleted"
						: made.outcome,
		} satisfies RememberReply);
	}

	/** This computer's part of the session in the project; a new one has no rows yet. */
	const sessionFor = (
		projectId: string,
		deviceId: string,
		externalId: string,
	) => {
		const find = () =>
			db
				.select()
				.from(memorySession)
				.where(
					and(
						eq(memorySession.projectId, projectId),
						eq(memorySession.externalId, externalId),
						eq(memorySession.deviceId, deviceId),
					),
				)
				.get();
		const have = find();
		if (have) return have;
		const now = clock();
		db.insert(memorySession)
			.values({
				id: randomUUID(),
				projectId,
				deviceId,
				externalId,
				startedAt: now,
				lastAt: now,
			})
			.run();
		return find() as NonNullable<ReturnType<typeof find>>;
	};

	async function rows(
		body: unknown,
		device: DeviceRow,
		token: ApiTokenRow,
		reply: FastifyReply,
	) {
		const request = RowsRequest.safeParse(body);
		if (!request.success) return refuse(reply, 400, "invalid");
		const { localId, waiting } = request.data;
		devices.seen(device.id, waiting);
		const stop = () => {
			const gate = projects.gate(device.id, localId);
			// allowed again, or moved: it may send this once more
			if (gate.allowed) return refuse(reply, 503, "later", 5);
			return reply.send(stopFor(gate) satisfies RowsReply);
		};
		// nothing of a delivery is looked at without a Yes
		if (!projects.gate(device.id, localId).allowed) return stop();
		const { list, title } = await clean(async () => ({
			list: await cleanRows(request.data.rows, clock()),
			title:
				request.data.title === undefined
					? undefined
					: cleanTitle(request.data.title),
		}));
		// asked again: the answer may have changed while others had their turn
		const gate = projects.gate(device.id, localId);
		if (!gate.allowed) return stop();
		const { projectId, store } = gate;
		// a computer that has not heard of the answer in force may hold rows written while there was none: it asks first
		if ((request.data.yesAt ?? null) !== gate.yesAt)
			return refuse(reply, 503, "later", 5);
		const stillActive = () =>
			devices.active(device.id) && tokens.isActive(token.id);
		const allowed = () => {
			const now = projects.gate(device.id, localId);
			return (
				now.allowed &&
				now.projectId === projectId &&
				now.store === store &&
				now.yesAt === gate.yesAt &&
				stillActive()
			);
		};
		if (!allowed()) return refuse(reply, 403, "forbidden");
		// deleted by the owner: nothing of it is taken again. To the computer neod has it, so it moves on.
		if (deps.gone(device.id, request.data.session))
			return reply.send({
				stored: 0,
				known: request.data.rows.length,
			} satisfies RowsReply);
		if (store === "facts") {
			// only until its facts are drawn: no session, no title, no index, no export
			if (list.length === 0 || !deps.pending)
				return reply.send({ stored: 0, known: 0 } satisfies RowsReply);
			const result = await deps.pending.append(
				{
					project: projectId,
					device: device.id,
					external: request.data.session,
					interactive: request.data.interactive !== false,
				},
				list,
			);
			return reply.send(result satisfies RowsReply);
		}
		const rename = (id: string) => {
			if (title !== undefined)
				db.update(memorySession)
					.set({ title })
					.where(eq(memorySession.id, id))
					.run();
		};
		if (list.length === 0) {
			// a new title for a session that is here
			if (title !== undefined)
				db.update(memorySession)
					.set({ title })
					.where(
						and(
							eq(memorySession.projectId, projectId),
							eq(memorySession.externalId, request.data.session),
							eq(memorySession.deviceId, device.id),
						),
					)
					.run();
			return reply.send({ stored: 0, known: 0 } satisfies RowsReply);
		}
		const session = sessionFor(projectId, device.id, request.data.session);
		try {
			const result = await raw.append(session, list, {
				allowed,
				onStored: () => rename(session.id),
			});
			if (result.stored > 0) {
				deps.delivered?.(session.id, request.data.interactive !== false);
				deps.stored({ id: session.id, projectId });
			} else if (allowed()) rename(session.id);
			return reply.send(result satisfies RowsReply);
		} catch (error) {
			if (!(error instanceof MemoryStopped)) throw error;
			return stillActive() ? stop() : refuse(reply, 403, "forbidden");
		} finally {
			// a session that never got a row is not one
			db.delete(memorySession)
				.where(and(eq(memorySession.id, session.id), eq(memorySession.rows, 0)))
				.run();
		}
	}

	/** A computer's running notes of one conversation and its summary. Its rows go first. */
	async function notes(
		body: unknown,
		device: DeviceRow,
		token: ApiTokenRow,
		reply: FastifyReply,
	) {
		const request = NotesRequest.safeParse(body);
		if (!request.success) return refuse(reply, 400, "invalid");
		const { localId, session: external, yesAt, summary } = request.data;
		const list = request.data.notes ?? [];
		/** The session the notes are of, or the reply that ends the request. Asked again after every wait. */
		const look = ():
			| { session: typeof memorySession.$inferSelect; end?: never }
			| { session?: never; end: FastifyReply } => {
			const answered = (answer: NotesReply) => ({ end: reply.send(answer) });
			const gate = projects.gate(device.id, localId);
			// a full Yes only: nothing is noted of an "Only facts" folder
			if (!gate.allowed || gate.store !== "keep")
				return answered(
					gate.allowed ? { stop: true, answer: "facts" } : stopFor(gate),
				);
			if ((yesAt ?? null) !== gate.yesAt)
				return { end: refuse(reply, 503, "later", 5) };
			if (!devices.active(device.id) || !tokens.isActive(token.id))
				return { end: refuse(reply, 403, "forbidden") };
			if (deps.gone(device.id, external)) return answered({ gone: true });
			if (!deps.writesNotes(device.id)) return answered({ off: true });
			const session = db
				.select()
				.from(memorySession)
				.where(
					and(
						eq(memorySession.projectId, gate.projectId),
						eq(memorySession.externalId, external),
						eq(memorySession.deviceId, device.id),
					),
				)
				.get();
			// not "later": that would hold back the rows it is waiting for
			if (!session || session.rows === 0)
				return { end: refuse(reply, 409, "no-conversation", 60) };
			return { session };
		};
		let found = look();
		if (!found.session) return found.end;
		// the computer names rows by their ids; neod numbers them
		const numbers = new Map<string, number>();
		/** The rows of this conversation that neod knows a person typed. */
		const typed = new Map<string, string>();
		if (list.some((note) => note.first ?? note.last ?? note.quoteRow)) {
			const { id, projectId, rows: count } = found.session;
			const stored = await raw.read({ id, projectId }, 1, count);
			// as for facts: a session no person types in has no words of theirs, and a message that was cut may have
			// lost the start of a pasted block
			const interactive =
				db
					.select({ interactive: memoryDraw.interactive })
					.from(memoryDraw)
					.where(eq(memoryDraw.sessionId, id))
					.get()?.interactive !== false;
			for (const [at, row] of stored.entries()) {
				numbers.set(row.uuid, at + 1);
				if (
					interactive &&
					row.kind === "message" &&
					row.typed &&
					!row.lane &&
					!row.cut
				)
					typed.set(row.uuid, row.text);
			}
			// what was decided meanwhile holds
			found = look();
			if (!found.session) return found.end;
		}
		const numberOf = (row: string | undefined) =>
			(row === undefined ? undefined : numbers.get(row)) ?? null;
		const { id, projectId } = found.session;
		return reply.send(
			deps.running.add(
				{ id, projectId, deviceId: device.id },
				list.map(({ quote, quoteRow, ...note }) => {
					// the developer's words are what neod itself finds in the row they typed, on a decision of the conversation
					const source =
						note.kind === "decision" && note.agent === undefined
							? typed.get(quoteRow ?? "")
							: undefined;
					const theirs =
						quote === undefined || source === undefined
							? null
							: typedSentence(quote, source);
					return {
						...note,
						...(theirs === null ? {} : { quote: theirs }),
						first: numberOf(note.first),
						last: numberOf(note.last),
					};
				}),
				summary,
				"computer",
			) satisfies NotesReply,
		);
	}

	/** The guards, in this order, before the body is read. Returns the reply when the request is refused. */
	function guard(name: Name, request: Authed, reply: FastifyReply) {
		const listener = request.headers["x-neo-listener"];
		const peer =
			deps.peerAddress?.(request.raw) ?? request.raw.socket.remoteAddress;
		// The header is Caddy's: from a peer that is not loopback it counts for nothing.
		if (
			listener !== "internal" ||
			ingressOf(request.raw) === "tunnel" ||
			!peer ||
			!isLoopback(unmapAddress(peer))
		)
			return refuse(reply, 404, "not-found");
		if (
			request.headers.origin !== undefined &&
			!deps.originAllowed(request.headers.origin)
		)
			return refuse(reply, 403, "forbidden");
		if (request.method !== "POST") {
			reply.header("allow", "POST");
			return refuse(reply, 405, "method");
		}
		const ip = deps.clientIp(request, peer);
		const now = clock();
		const length = Number(request.headers["content-length"]);
		const bytes = Number.isFinite(length) ? length : MEMORY_BODY_MAX;
		// a computer waits while neod cannot say what was decided
		const closed = () =>
			deps.open() ? undefined : refuse(reply, 503, "later", 300);
		if (name === "connect") {
			const wait = budget(`ip ${ip}`, bytes, now, limits.addressRequests);
			if (wait) return refuse(reply, 429, "later", wait);
			request.memory = { ip };
			return closed();
		}
		const bearer = bearerOf(request.headers.authorization);
		const token = bearer ? tokens.authenticate(bearer) : null;
		// A token of another kind is good elsewhere only, and a computer whose access was removed has none.
		const device =
			token?.kind === "memory-device" ? devices.of(token.id) : null;
		if (!token || !device) {
			// Only further wrong tries pause. A good token is never refused for what others behind its address sent: a token is
			// too long to guess, and a removed computer behind the same router must not hold the others off.
			if (badTokens.blocked(ip, now))
				return refuse(reply, 429, "later", PAUSE_S);
			badTokens.fail(ip, now);
			if (token) return refuse(reply, 403, "forbidden");
			reply.header("www-authenticate", "Bearer");
			return refuse(reply, 401, "unauthorized");
		}
		const wait =
			budget(
				`token ${token.id}`,
				bytes,
				now,
				limits.deviceRequests,
				limits.deviceBytes,
			) || budget(`ip ${ip}`, bytes, now, limits.addressRequests);
		if (wait) return refuse(reply, 429, "later", wait);
		request.memory = { ip, computer: { device, token } };
		return closed();
	}

	void app.register(async (scope) => {
		// the body is read as it is and parsed in the handler: a parse error must not reach a log with a piece of it
		scope.removeAllContentTypeParsers();
		scope.addContentTypeParser(
			"application/json",
			{ parseAs: "buffer" },
			(_request, body, done) => done(null, body),
		);
		scope.setErrorHandler((error, _request, reply) => {
			const status = (error as { statusCode?: number }).statusCode ?? 500;
			return refuse(
				reply,
				status,
				status === 413 ? "too-large" : status < 500 ? "invalid" : "error",
			);
		});
		for (const name of MEMORY_DEVICE_NAMES)
			scope.route({
				method: [...METHODS],
				url: `${MEMORY_DEVICE_PATH}/${name}`,
				bodyLimit: MEMORY_BODY_MAX,
				onRequest: async (request: Authed, reply) =>
					guard(name, request, reply),
				handler: async (request: Authed, reply) => {
					const who = request.memory;
					if (!who) return refuse(reply, 404, "not-found");
					try {
						let body: unknown;
						try {
							body = JSON.parse((request.body as Buffer).toString("utf8"));
						} catch {
							return refuse(reply, 400, "invalid");
						}
						if (name === "connect") return await connect(body, who.ip, reply);
						if (!who.computer) return refuse(reply, 404, "not-found");
						const { device, token } = who.computer;
						if (name === "rows") return await rows(body, device, token, reply);
						if (name === "activity")
							return receiveActivity(deps, body, device, token, reply);
						if (name === "counts")
							return receiveCounts(deps, body, device, token, reply);
						devices.seen(device.id);
						if (name === "notes")
							return await notes(body, device, token, reply);
						if (name === "import")
							return await importBatch(body, device, token, reply);
						if (name === "note-status") return noteStatus(body, device, reply);
						if (name === "mcp") {
							if (!deps.mcp) return refuse(reply, 404, "not-found");
							reply.hijack();
							// past the hijack nothing else answers: a failure ends the response here
							await deps
								.mcp(device.id, body, request.raw, reply.raw)
								.catch((error) => {
									deps.log?.("memory: a device request failed", {
										route: name,
										code: (error as Error).name,
									});
									if (!reply.raw.headersSent) reply.raw.statusCode = 500;
									reply.raw.end();
								});
							return reply;
						}
						if (name === "summary") return summary(body, device, reply);
						if (name === "list") return list(body, device, reply);
						if (name === "leave") return leave(body, device, reply);
						if (name === "remember") return remember(body, device, reply);
						return name === "hello"
							? hello(body, device, reply)
							: answer(body, device, reply);
					} catch (error) {
						if (error instanceof MemoryLater)
							return refuse(reply, 503, "later", error.retryAfter);
						if (error instanceof TooManyFolders)
							return refuse(reply, 409, "too-many-folders");
						// the code or kind of the error only: a message may hold a value or a path
						const code =
							(error as { code?: string }).code ?? (error as Error).name;
						deps.log?.("memory: a device request failed", {
							route: name,
							code,
						});
						return code.startsWith("SQLITE_")
							? refuse(reply, 503, "later", 300)
							: refuse(reply, 500, "error");
					}
				},
			});
	});
}
