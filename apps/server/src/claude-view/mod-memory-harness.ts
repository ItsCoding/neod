// A hand-made `$` and a hand-made neod for the memory part of the mod. The fake neod reads every request with the real schemas of
// the device protocol, so a request the server would refuse fails the test that sent it.

import {
	AnswerRequest,
	ClaudeMemImportRequest,
	HelloRequest,
	LeaveRequest,
	ListRequest,
	type MemoryActivityEvent,
	MemoryActivityRequest,
	type MemoryAnswer,
	MemoryCountsRequest,
	type MemoryRow,
	NoteStatusRequest,
	NotesRequest,
	RememberRequest,
	RowsRequest,
	SummaryRequest,
} from "@neo/shared";
import { registerMemory } from "./mod/hooks/memory/ask.js";

export const HOME = "/home/user";
export const ROOT = `${HOME}/work/garden-planner`;
export const DIR = `${HOME}/.claude/projects/-home-user-work-garden-planner`;
export const SESSION = "11111111-1111-4111-8111-111111111111";
export const OLDER = "22222222-2222-4222-8222-222222222222";
export const TOKEN = "neo_test_token_0123456789";
export const START = Date.parse("2026-12-20T10:00:00.000Z");
export const OPTIONS = {
	memory_url: "https://neo-host.example.com",
	memory_token: TOKEN,
};

const encode = (text: string) => new TextEncoder().encode(text);

interface Sent {
	url: string;
	headers: Record<string, string>;
	init: Record<string, unknown>;
	body: string;
}

export class Neod {
	sent: Sent[] = [];
	/** Requests the real server would have refused. */
	refused: string[] = [];
	/** What the `neod` command's lists held, and what neod says became of the last one. */
	lists: unknown[][] = [];
	listState = "waiting";
	/** The ids a computer said it took of a confirmed list, and the computers that gave their access back. */
	took: string[] = [];
	left = 0;
	answers = new Map<
		string,
		{
			answer: MemoryAnswer | null;
			older: boolean | null;
			revision: number;
			yesAt?: number;
			/** A No held here once: said with the answer. */
			saidNo?: true;
		}
	>();
	/** neod's clock: the computer's, once one is attached. */
	clock = () => START;
	/** What the same computer said over another connection, or a block, which holds this one back. */
	heldBack:
		| { answer: "no" | "facts"; at: number }
		| { answer: "blocked" }
		| undefined = undefined;

	/** The hold ends, as neod does it: every Yes it held starts anew. */
	release() {
		const no = this.heldBack !== undefined && this.heldBack.answer !== "facts";
		this.heldBack = undefined;
		for (const project of this.answers.values()) {
			if (project.answer !== "yes" && project.answer !== "facts") continue;
			if (no) project.saidNo = true;
			project.yesAt = Math.max(this.clock(), (project.yesAt ?? -1) + 1);
			project.older = null;
			project.revision++;
		}
	}
	/** What `hello` says of the import from claude-mem; undefined: the owner has not asked for it. */
	claudeMem: { names: string[]; skip?: string[]; run: number } | undefined =
		undefined;
	/** The owner asked for the names of the projects without a folder. */
	showNames = false;
	/** What arrived at `import`, and what it answers instead of counting. */
	imports: ClaudeMemImportRequest[] = [];
	importReply: Record<string, unknown> | undefined;
	rows = new Map<string, MemoryRow[]>();
	/** Rows that came twice. */
	known = 0;
	away = false;
	/** Paths neod cannot be reached on, as when it drops between two requests. */
	down = new Set<string>();
	status: number | undefined;
	/** Runs before a delivery of rows is taken: what the owner does at that moment. */
	onRows: (() => void | Promise<void>) | undefined;
	/** neod can draw facts now: only then is an Only facts folder taken. */
	drawing = false;
	/** What `summary` tells an approved folder, and the running notes of it. */
	summary = "";
	recent = "";
	/** The one block of a start and its parts, as a neod with running notes says them; undefined: a neod without it. */
	form: Record<string, unknown> | undefined;
	/** The facts `summary` says are this computer's own. */
	own = "";
	/** neod's project of a folder, where it is not "p-garden". */
	ids = new Map<string, string>();
	/** Ids of notes and summaries the owner deleted in neod. */
	deleted = new Set<string>();
	/** This computer is to write running notes: `hello` says so and `notes` takes them. */
	notes = false;
	/** `hello` says that a note may name the notes it takes the place of; undefined: a neod that does not take that. */
	noteFields: 2 | undefined = 2;
	/** `hello` says that a note may carry the developer's own words; undefined: a neod that does not take them. */
	noteQuotes: true | undefined = true;
	/** What arrived at `note-status`. */
	noteStatus: NoteStatusRequest[] = [];
	/** How long ago they were switched on: long ago, unless a test says otherwise. */
	notesFor: number | undefined = 31_536_000_000;
	/** The note deliveries that arrived, and what neod keeps of them by id. */
	noted: NotesRequest[] = [];
	keptNotes = new Map<string, unknown>();
	/** What `notes` answers instead of keeping: a reply, or a status. */
	notesReply: Record<string, unknown> | number | undefined;
	/** Runs while a note delivery is on its way. */
	onNotes: (() => void) | undefined;
	/** What `remember` answers. */
	outcome: "added" | "known" | "contradiction" | "secret" | "deleted" = "added";
	/** A `summary` is not answered until the test says so. */
	slow: Promise<void> | undefined;
	/** A `hello` is not answered until the test says so. */
	helloHeld: Promise<void> | undefined;
	/** The next reply is lost after the request was taken; a path: the next one of that path. */
	lose: boolean | "counts" = false;
	/** The switch "count folders answered No"; off, as on a neod that does not know it. */
	countNo = false;
	/** The count deliveries taken, one per batch. */
	counted: MemoryCountsRequest[] = [];
	/** What arrived about the work, by session. */
	activity = new Map<string, MemoryActivityEvent[]>();
	/** How many reports computers said they had no room for. */
	dropped = 0;
	/** What a preview of a file of the shared folder says of it. */
	file: {
		exists: boolean;
		size: number | null;
		text: string | null;
		base: string | null;
		project?: string;
	} = { exists: false, size: null, text: null, base: null };
	/** A neod from before the timeline: it has no activity or counts route. */
	older = false;
	/** neod is asked too often, or cannot write just now. */
	busy: { status: 429 | 503; retryAfter: number } | null = null;
	/** A row this neod does not know: it refuses the whole delivery. */
	poison: ((row: MemoryRow) => boolean) | undefined;

	project(localId: string) {
		let project = this.answers.get(localId);
		if (!project) {
			project = { answer: null, older: null, revision: 0 };
			this.answers.set(localId, project);
		}
		return project;
	}

	/** What a reply says of a folder. */
	told(localId: string) {
		const project = this.project(localId);
		return {
			...project,
			...(this.drawing && project.answer === "facts"
				? { take: true as const }
				: {}),
		};
	}

	/** The owner answers in the app. */
	decide(answer: MemoryAnswer) {
		for (const project of this.answers.values()) {
			this.set(project, answer, undefined);
			project.revision++;
		}
	}

	/** As neod keeps it: wanted older sessions and the start of a Yes go with the answer. */
	private set(
		project: ReturnType<Neod["project"]>,
		answer: MemoryAnswer,
		older: boolean | undefined,
	) {
		if (answer !== "yes" && answer !== "facts") {
			project.older = null;
			delete project.yesAt;
		} else {
			if (project.answer !== answer) {
				project.older = null;
				project.yesAt = this.clock();
			}
			project.older = answer === "yes" ? (older ?? project.older) : null;
		}
		project.answer = answer;
	}

	private view(localId: string) {
		const told = this.told(localId);
		const held =
			told.answer === "yes" || told.answer === "facts"
				? this.heldBack
				: undefined;
		return {
			localId,
			...told,
			now: this.clock(),
			...(held ? { heldBack: held } : {}),
		};
	}

	/** The reply that stops a delivery while neod holds this connection back; undefined: nothing holds it. */
	private holding(localId: string) {
		const { answer } = this.project(localId);
		return this.heldBack && (answer === "yes" || answer === "facts")
			? { stop: true as const, answer, heldBack: this.heldBack }
			: undefined;
	}

	all(): MemoryRow[] {
		return [...this.rows.values()].flat();
	}

	/** Everything that left the computer, as one string. */
	bytes(): string {
		return this.sent
			.map((s) => `${s.url}\n${JSON.stringify(s.headers)}\n${s.body}`)
			.join("\n");
	}

	paths(): string[] {
		return this.sent.map((s) => s.url.split("/").at(-1) as string);
	}

	async fetch(url: string, init: Record<string, unknown>) {
		const body = init.body as string;
		if (this.away) throw new Error("getaddrinfo ENOTFOUND neo-host");
		this.sent.push({
			url,
			headers: init.headers as Record<string, string>,
			init,
			body,
		});
		const reply = async () => {
			if (this.older && /\/(activity|counts)$/.test(url))
				return { status: 404, ok: false, text: "" };
			if (this.status !== undefined)
				return { status: this.status, ok: false, text: "" };
			const path = url.split("/api/memory/device/")[1];
			const schema = {
				hello: HelloRequest,
				answer: AnswerRequest,
				rows: RowsRequest,
				summary: SummaryRequest,
				notes: NotesRequest,
				"note-status": NoteStatusRequest,
				import: ClaudeMemImportRequest,
				list: ListRequest,
				leave: LeaveRequest,
				remember: RememberRequest,
				activity: MemoryActivityRequest,
				counts: MemoryCountsRequest,
				// a JSON-RPC message of the tools
				mcp: { safeParse: (data: unknown) => ({ success: true, data }) },
			}[path as "hello"] as typeof HelloRequest;
			if (this.down.has(path as string))
				return { status: 500, ok: false, text: "" };
			if (this.busy) {
				const { status, retryAfter } = this.busy;
				return {
					status,
					ok: false,
					text: JSON.stringify({ error: "later", retryAfter }),
				};
			}
			if (
				this.poison &&
				path === "rows" &&
				(JSON.parse(body) as { rows: MemoryRow[] }).rows.some(this.poison)
			)
				return { status: 400, ok: false, text: '{"error":"invalid"}' };
			const parsed = schema.safeParse(JSON.parse(body));
			if (!parsed.success || body.length > 2 * 1024 * 1024) {
				this.refused.push(`${path}: ${parsed.error?.message}`);
				return { status: 400, ok: false, text: "" };
			}
			if (path === "hello") await this.helloHeld;
			if (path === "notes" && typeof this.notesReply === "number")
				return { status: this.notesReply, ok: false, text: "" };
			const taken = await this.take(path as string, parsed.data);
			return {
				status: taken === null ? 503 : 200,
				ok: taken !== null,
				text: JSON.stringify(taken ?? { error: "later", retryAfter: 5 }),
			};
		};
		const answered = await reply();
		if (
			this.lose === true ||
			(this.lose === "counts" && url.endsWith("/counts"))
		) {
			this.lose = false;
			throw new Error("socket hang up");
		}
		return answered;
	}

	/** The reply, or null for "later". */
	private async take(path: string, data: unknown): Promise<unknown> {
		if (path === "hello") {
			const named = (data as HelloRequest).folders.map((f) => f.localId);
			// the computer's other folders that neod takes from
			const others = [...this.answers]
				.filter(
					([localId, { answer }]) =>
						!named.includes(localId) &&
						(answer === "yes" || answer === "facts"),
				)
				.map(([localId]) => this.view(localId));
			return {
				...(this.countNo ? { countNo: true } : {}),
				...(this.notes ? { runningNotes: true, notesFor: this.notesFor } : {}),
				...(this.notes && this.noteFields
					? { noteFields: this.noteFields }
					: {}),
				...(this.notes && this.noteQuotes
					? { noteQuotes: this.noteQuotes }
					: {}),
				...(this.claudeMem ? { claudeMem: this.claudeMem } : {}),
				...(this.showNames ? { claudeMemNames: true } : {}),
				projects: named.map((localId) => this.view(localId)),
				...(others.length > 0 ? { others } : {}),
			};
		}
		if (path === "notes") {
			const sent = data as NotesRequest;
			this.noted.push(sent);
			this.onNotes?.();
			if (typeof this.notesReply === "object") return this.notesReply;
			const held = this.holding(sent.localId);
			if (held) return held;
			const project = this.project(sent.localId);
			if (project.answer !== "yes")
				return { stop: true, answer: project.answer };
			if (sent.yesAt !== project.yesAt) return null;
			let stored = 0;
			let known = 0;
			for (const item of [
				...(sent.notes ?? []),
				...(sent.summary ? [sent.summary] : []),
			])
				if (this.keptNotes.has(item.id)) known++;
				else {
					this.keptNotes.set(item.id, item);
					stored++;
				}
			const numbers = (sent.notes ?? []).map((note) => ({
				id: note.id,
				number: [...this.keptNotes.keys()].indexOf(note.id) + 1,
			}));
			return {
				stored,
				known,
				refused: 0,
				...(numbers.length > 0 ? { numbers } : {}),
			};
		}
		if (path === "import") {
			const sent = data as ClaudeMemImportRequest;
			this.imports.push(sent);
			if (this.importReply) return this.importReply;
			if ("found" in sent) return { wanted: this.claudeMem ?? null };
			if (sent.localId !== undefined) {
				const held = this.holding(sent.localId);
				if (held) return held;
				const project = this.project(sent.localId);
				if (project.answer !== "yes")
					return { stop: true, answer: project.answer };
				if (sent.yesAt !== project.yesAt) return null;
			}
			return {
				stored: (sent.notes?.length ?? 0) + (sent.summaries?.length ?? 0),
				known: 0,
				deleted: 0,
				old: 0,
				refused: 0,
			};
		}
		if (path === "note-status") {
			const sent = data as NoteStatusRequest;
			this.noteStatus.push(sent);
			return { stored: sent.calls.length + sent.pauses.length, refused: 0 };
		}
		if (path === "counts") {
			const sent = data as MemoryCountsRequest;
			if (!this.countNo) return { stop: true };
			if (!this.counted.some((known) => known.batch === sent.batch))
				this.counted.push(sent);
			return { stored: true };
		}
		if (path === "activity") {
			const sent = data as MemoryActivityRequest;
			const held = this.holding(sent.localId);
			if (held) return held;
			const project = this.project(sent.localId);
			if (project.answer !== "yes" && !this.told(sent.localId).take)
				return { stop: true, answer: project.answer };
			if (sent.yesAt !== project.yesAt) return null;
			const have = this.activity.get(sent.session) ?? [];
			this.activity.set(sent.session, [...have, ...sent.events]);
			this.dropped += sent.dropped ?? 0;
			return { stored: sent.events.length, known: 0 };
		}
		if (path === "list") {
			const request = data as {
				id?: string;
				items?: unknown[];
				took?: string[];
			};
			if (request.took) this.took.push(...request.took);
			if (request.id !== undefined)
				return {
					state: request.id === "list-1" ? this.listState : "gone",
				};
			this.lists.push(request.items ?? []);
			return { id: "list-1" };
		}
		if (path === "leave") {
			this.left++;
			return {};
		}
		if (path === "answer") {
			const request = data as AnswerRequest;
			const project = this.project(request.localId);
			const before = `${project.answer} ${project.older}`;
			this.set(project, request.answer, request.older);
			if (`${project.answer} ${project.older}` !== before) project.revision++;
			return this.view(request.localId);
		}
		if (path === "summary" || path === "remember") {
			const { localId } = data as { localId: string };
			const { answer } = this.project(localId);
			const approved = answer === "yes" || answer === "facts";
			if (path === "summary") {
				await this.slow;
				const { had } = data as SummaryRequest;
				const gone = had?.ids.filter((id) => this.deleted.has(id)) ?? [];
				return approved
					? {
							text: this.summary,
							project: this.ids.get(localId) ?? "p-garden",
							answer,
							...(this.recent ? { notes: this.recent } : {}),
							...(this.own ? { own: this.own } : {}),
							...(this.form ? { form: this.form } : {}),
							...(gone.length > 0 ? { gone } : {}),
						}
					: { text: "" };
			}
			// "Only facts" held back still takes a thing to remember
			const held =
				this.heldBack?.answer === "no" ? this.holding(localId) : undefined;
			if (held) return held;
			return approved
				? { id: "f1", outcome: this.outcome }
				: { stop: true, answer };
		}
		if (path === "mcp") {
			const { params } = data as {
				params: { name: string; arguments: { preview?: boolean } };
			};
			const text = params.arguments.preview
				? JSON.stringify(this.file)
				: `RESULT of ${params.name}`;
			return {
				jsonrpc: "2.0",
				id: 1,
				result: { content: [{ type: "text", text }] },
			};
		}
		const request = data as RowsRequest;
		await this.onRows?.();
		const held = this.holding(request.localId);
		if (held) return held;
		const project = this.project(request.localId);
		if (project.answer !== "yes" && !this.told(request.localId).take)
			return { stop: true, answer: project.answer };
		if (request.yesAt !== project.yesAt) return null;
		const key = request.session;
		const rows = this.rows.get(key) ?? [];
		let stored = 0;
		for (const row of request.rows) {
			if (rows.some((r) => r.uuid === row.uuid)) this.known++;
			else {
				rows.push(row);
				stored++;
			}
		}
		this.rows.set(key, rows);
		return { stored, known: request.rows.length - stored };
	}
}

export type Reply =
	| string
	| Error
	| { quick: string }
	/** Answered after this long. */
	| { wait: number; pick: string }
	| undefined;

export interface Computer {
	files: Map<string, { bytes: Uint8Array; mtimeMs: number }>;
	/** Links: the path as written to where it leads. */
	links: Map<string, string>;
	store: Map<string, { value: string; version: number }>;
	now: number;
	timers: { at: number; fn: () => unknown; cancelled: boolean }[];
	/** A service that listens on this computer only. */
	local?: (
		url: string,
		init: Record<string, unknown>,
	) => Promise<{ status: number; ok: boolean; text: string }>;
	dataRules: string[] | undefined;
	version: string;
	repo: { root: string; remote: string | null } | null;
	root: string;
	/** The folder the session works in now; unset: the one it was opened in. */
	cwd?: string;
	/** Where Claude Code keeps the transcripts of the folder it was started in. */
	dir: string;
	interactive: boolean;
	/** The apps that draw the session, besides the terminal. */
	surfaces: string[];
	draft: string;
	/** What the owner picks, one per dialog; none left: the dialog stays open. */
	replies: Reply[];
	asked: { question: string; options: string[] }[];
	filled: string[];
	logs: string[];
	toasts: string[];
	commands: string[];
	/** The tools on the session's list. */
	tools: string[];
	env: Record<string, string>;
	redactions: number;
	/** Folders that stand there also without a file. */
	folders: Set<string>;
	/** The folder it runs in may hold no file; else one lies in it from the first start on. */
	bare?: boolean;
	/** Files that are there and cannot be read. */
	unreadable: Set<string>;
	/** A folder without an end: each of its folders holds this many more. */
	endless?: { folder: string; folders: number };
	rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[];
	cost: { usd: number; hasUnknownPrice?: true } | undefined;
	accountId: string | undefined;
	/** Programs the mod ran; `git` answers them. */
	ran: string[][];
	git:
		| ((
				argv: string[],
				cwd: string,
		  ) => { exitCode: number; stdout: string; isStdoutTruncated?: boolean })
		| undefined;
	/** The requests `$.model.complete` got, and what it answers; an error: it throws. */
	modelCalls: ModelCall[];
	model: (call: ModelCall) => unknown;
	/** The rows `$.session.append` added. */
	appended: {
		message: { type: string; name?: string; content: { text: string }[] };
	}[];
	/** An older Claude Code: `append` takes no name. */
	refusesNames: boolean;
	/** A hook of another plugin or of a policy that refuses every row added. */
	deniesRows: boolean;
}

/** The blocks neod had Claude given, without the line a person sees above each. */
export const given = (pc: Computer) =>
	pc.appended.map(
		(a) => a.message.content.at(a.message.name ? 1 : 0)?.text ?? "",
	);
/** The lines the terminal shows of them. */
export const rowLines = (pc: Computer) =>
	pc.appended.flatMap((a) =>
		a.message.name ? [a.message.content[0]?.text ?? ""] : [],
	);

export interface ModelCall {
	model: string;
	system: string;
	prompt: string;
	schema: { properties: Record<string, unknown> };
	maxTokens: number;
	timeoutMs: number;
}

export const USAGE = {
	input_tokens: 100,
	output_tokens: 20,
	cache_read_input_tokens: 0,
	cache_creation_input_tokens: 0,
};

/** An answer of the model, as `$.model.complete` gives it. */
export const answered = (value: unknown) => ({
	isAnswered: true,
	text: JSON.stringify(value),
	usage: USAGE,
});
/** A call that failed, with the status of the API. */
export const failedWith = (status: number | null) => ({
	isAnswered: false,
	reason: "api-error",
	status,
	error: "server_error",
	usage: USAGE,
});

const SESSION_SO_FAR = {
	asked: "Page the list",
	done: "Paged it",
	learned: "",
	next: "",
};
/** A turn's notes and state, or a summary, by what the call asks for. */
const usual = (call: ModelCall) =>
	answered(
		"notes" in call.schema.properties
			? {
					notes: [
						{
							kind: "change",
							title: "Paged the list",
							text: "The list is paged now.",
							files: [],
						},
					],
					session: SESSION_SO_FAR,
				}
			: SESSION_SO_FAR,
	);

export function computer(): Computer {
	return {
		files: new Map(),
		links: new Map(),
		store: new Map(),
		now: START,
		timers: [],
		dataRules: [],
		version: "2.1.357",
		repo: null,
		root: ROOT,
		dir: DIR,
		interactive: true,
		surfaces: [],
		draft: "",
		replies: [],
		asked: [],
		filled: [],
		logs: [],
		toasts: [],
		commands: [],
		tools: [],
		env: { HOME },
		redactions: 0,
		unreadable: new Set(),
		folders: new Set(),
		rateLimits: [],
		cost: undefined,
		accountId: undefined,
		ran: [],
		git: undefined,
		modelCalls: [],
		model: usual,
		appended: [],
		refusesNames: false,
		deniesRows: false,
	};
}

export function write(pc: Computer, path: string, text: string, at = pc.now) {
	pc.files.set(path, { bytes: encode(text), mtimeMs: at });
}

export function append(pc: Computer, path: string, text: string) {
	const old = pc.files.get(path)?.bytes ?? new Uint8Array();
	const more = encode(text);
	const bytes = new Uint8Array(old.length + more.length);
	bytes.set(old);
	bytes.set(more, old.length);
	pc.files.set(path, { bytes, mtimeMs: pc.now });
}

type Handler = (
	$: unknown,
	e: unknown,
	next: (e: unknown) => unknown,
) => unknown;

const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

/** One Claude Code process on the computer: the mod loaded, its hooks and the `$` they get. */
export function claudeCode(
	pc: Computer,
	neod: Neod,
	options: Record<string, unknown> = OPTIONS,
	session = SESSION,
) {
	const hooks: {
		event: string;
		matcher: Record<string, unknown>;
		handler: Handler;
	}[] = [];
	const on = (event: string, matcher: unknown, handler?: unknown) => {
		hooks.push({
			event,
			matcher: (handler ? matcher : {}) as Record<string, unknown>,
			handler: (handler ?? matcher) as Handler,
		});
	};
	// a link leads on for what is below it too, the longest one first
	const real = (path: string, hops = 0): string => {
		// the link that stands first in the path is followed first, and what it leads to may be one again
		for (const [from, to] of [...pc.links].sort(
			([a], [b]) => a.length - b.length,
		))
			if (hops < 20 && (path === from || path.startsWith(`${from}/`)))
				return real(`${to}${path.slice(from.length)}`, hops + 1);
		return path;
	};
	const isDir = (path: string) =>
		pc.folders.has(path) ||
		[...pc.files.keys()].some((file) => file.startsWith(`${path}/`));
	const $ = {
		env: { get: async (name: string) => pc.env[name] },
		fs: {
			read: async (
				path: string,
				opts?: { offset?: number; length?: number; as?: string },
			) => {
				const file = pc.files.get(real(path));
				if (!file) throw new Error("ENOENT");
				if (pc.unreadable.has(real(path))) throw new Error("EACCES");
				const bytes = file.bytes.slice(
					opts?.offset ?? 0,
					opts?.length === undefined
						? undefined
						: (opts.offset ?? 0) + opts.length,
				);
				return opts?.as === "bytes"
					? { base64: Buffer.from(bytes).toString("base64") }
					: new TextDecoder().decode(bytes);
			},
			list: async (asked: string) => {
				const dir = real(asked);
				if (pc.endless && `${dir}/`.startsWith(`${pc.endless.folder}/`))
					return Array.from({ length: pc.endless.folders }, (_, i) => ({
						name: `d${i}`,
						kind: "dir",
						size: 0,
						mtimeMs: 0,
						isLink: false,
					}));
				const links = [...pc.links.keys()].filter(
					(from) => from.slice(0, from.lastIndexOf("/")) === dir,
				);
				if (!isDir(dir) && links.length === 0) throw new Error("ENOENT");
				const entries = new Map<string, unknown>();
				for (const [path, file] of pc.files) {
					if (!path.startsWith(`${dir}/`)) continue;
					const [name, ...rest] = path.slice(dir.length + 1).split("/");
					entries.set(name as string, {
						name,
						kind: rest.length > 0 ? "dir" : "file",
						size: rest.length > 0 ? 0 : file.bytes.length,
						mtimeMs: rest.length > 0 ? 0 : file.mtimeMs,
						isLink: false,
					});
				}
				// a link stands as itself, as the engine lists it
				for (const from of links) {
					const name = from.slice(dir.length + 1);
					entries.set(name, {
						name,
						kind: "other",
						size: 0,
						mtimeMs: 0,
						isLink: true,
					});
				}
				return [...entries.values()];
			},
			stat: async (path: string) => {
				const at = real(path);
				const file = pc.files.get(at);
				if (file)
					return { kind: "file", size: file.bytes.length, realPath: at };
				if (isDir(at)) return { kind: "dir", size: 0, realPath: at };
				// a link to somewhere this computer has no files for still says where it lands
				if (at !== path) return { kind: "other", size: 0, realPath: at };
				throw new Error("ENOENT");
			},
			exists: async (path: string) =>
				pc.files.has(real(path)) || isDir(real(path)),
		},
		store: {
			get: async (key: string, opts?: { isVersioned?: boolean }) => {
				const held = pc.store.get(key);
				const value = held ? JSON.parse(held.value) : undefined;
				return opts?.isVersioned
					? { value, version: held?.version ?? 0 }
					: value;
			},
			set: async (
				key: string,
				value: unknown,
				opts?: { ifVersion?: number },
			) => {
				const version = pc.store.get(key)?.version ?? 0;
				if (opts && opts.ifVersion !== version)
					return { isSet: false, version };
				pc.store.set(key, {
					value: JSON.stringify(value),
					version: version + 1,
				});
				return { isSet: true, version: version + 1 };
			},
			delete: async (key: string) => {
				pc.store.delete(key);
			},
			keys: async () => [...pc.store.keys()],
		},
		process: {
			run: async (argv: string[], init?: { cwd?: string }) => {
				pc.ran.push(argv);
				return (
					pc.git?.(argv, init?.cwd ?? pc.root) ?? { exitCode: 1, stdout: "" }
				);
			},
		},
		http: {
			fetch: (url: string, init: Record<string, unknown>) =>
				// a service on this computer, or neod
				pc.local && url.startsWith("http://127.0.0.1:")
					? pc.local(url, init)
					: neod.fetch(url, init),
		},
		vcs: {
			detect: async ({ path }: { path: string }) => {
				const repo = pc.repo;
				if (!repo || !`${path}/`.startsWith(`${repo.root}/`)) return null;
				return { root: repo.root, mainRoot: repo.root, remote: repo.remote };
			},
		},
		clock: {
			now: async () => pc.now,
			after: (ms: number, fn: () => unknown) => {
				const timer = { at: pc.now + ms, fn, cancelled: false };
				pc.timers.push(timer);
				return {
					cancel: () => {
						timer.cancelled = true;
					},
				};
			},
		},
		session: {
			info: async () => ({
				transcriptPath: `${pc.dir}/${session}.jsonl`,
				dataRules: pc.dataRules,
			}),
			surfaces: async () =>
				pc.interactive ? ["terminal", ...pc.surfaces] : [...pc.surfaces],
			id: async () => session,
			root: async () => pc.root,
			cwd: async () => pc.cwd ?? pc.root,
			usage: async () => ({ rateLimits: pc.rateLimits, cost: pc.cost }),
			identity: async () => ({ accountId: pc.accountId }),
			repo: async () => pc.repo,
			// the repository the test names holds the folders inside it
			version: async () => ({ version: pc.version }),
			redact: async (text: string) => {
				if (text.length > 100_000) throw new Error("too long");
				pc.redactions++;
				return text.replaceAll("ENGINE-ONLY-SECRET", "[REDACTED]");
			},
			append: async (args: Computer["appended"][number]) => {
				if (pc.refusesNames && args.message.name !== undefined)
					throw new Error("append: unknown field name");
				// another plugin, or a policy, refuses the row: the call answers, it does not throw
				if (pc.deniesRows) return { deny: "not here" };
				pc.appended.push(args);
				return { isAppended: true };
			},
		},
		model: {
			complete: async (call: ModelCall) => {
				pc.modelCalls.push(call);
				const reply = await pc.model(call);
				if (reply instanceof Error) throw reply;
				return reply;
			},
		},
		ui: {
			ask: async (question: string, opts: { options: string[] }) => {
				pc.asked.push({ question, options: opts.options });
				const reply = pc.replies.shift();
				if (reply === undefined) return new Promise<string>(() => {});
				if (typeof reply === "object" && "quick" in reply) return reply.quick;
				if (typeof reply === "object" && "wait" in reply)
					return new Promise<string>((resolve) => {
						pc.timers.push({
							at: pc.now + reply.wait,
							fn: () => resolve(reply.pick),
							cancelled: false,
						});
					});
				// a person reads before answering
				pc.now += 5_000;
				if (reply instanceof Error) throw reply;
				return reply;
			},
			log: (text: string) => void pc.logs.push(text),
			toast: (text: string) => void pc.toasts.push(text),
		},
		prompt: {
			read: async () => ({ text: pc.draft }),
			fill: async ({ text }: { text: string }) => {
				pc.filled.push(text);
			},
		},
		command: {
			register: async ({ name }: { name: string }) => {
				pc.commands.push(name);
			},
		},
		tool: {
			register: async ({ name }: { name: string }) => {
				pc.tools.push(name);
				return {
					tool: `mcp__neo__${name}`,
					dispose: async () => {
						pc.tools = pc.tools.filter((t) => t !== name);
					},
				};
			},
		},
	};
	neod.clock = () => pc.now;
	registerMemory(on as never, options);

	/** Runs an event through the hooks that hear it, as Claude Code does. */
	const emit = async (
		event: string,
		e: Record<string, unknown>,
		last?: unknown,
	) => {
		// a matcher that names a tool or a command hears that one only
		const chain = hooks.filter(
			(hook) =>
				hook.event === event &&
				["tool", "command"].every(
					(key) =>
						typeof hook.matcher[key] !== "string" ||
						hook.matcher[key] === e[key],
				),
		);
		const run = async (index: number, value: unknown): Promise<unknown> => {
			const hook = chain[index];
			// what the engine would do at the bottom: take the input as it arrived; a tool gives its result
			if (!hook) return last ?? value;
			return hook.handler($, value, (next) => run(index + 1, next));
		};
		return run(0, e);
	};

	return {
		hooks,
		emit,
		/** One model request, streamed through the hooks that hear it. */
		step: async (e: Record<string, unknown>, result: unknown) => {
			const chain = hooks.filter((hook) => hook.event === "turn.step");
			const run = (index: number, value: unknown): AsyncGenerator => {
				const hook = chain[index];
				if (!hook)
					// biome-ignore lint/correctness/useYield: a stream without pieces
					return (async function* () {
						return result;
					})();
				return hook.handler($, value, (next) =>
					run(index + 1, next),
				) as AsyncGenerator;
			};
			const stream = run(0, e);
			let piece = await stream.next();
			while (!piece.done) piece = await stream.next();
			await settle();
			return piece.value;
		},
		/** How many reports still wait on the computer. */
		queued: async () =>
			(JSON.parse(pc.store.get("activity.queue")?.value ?? "[]") as unknown[])
				.length,
		/** A tool call of Claude Code's own; `result` is what the tool gave. */
		toolCall: async (e: Record<string, unknown>, result: unknown) => {
			const answered = await emit("tool.call", e, result);
			await settle();
			return answered;
		},
		start: async () => {
			pc.folders.add(real(pc.root));
			// what Claude Code says of a repository stands in its files
			if (pc.repo?.remote) {
				const config = `${pc.repo.root}/.git/config`;
				if (!pc.files.has(real(config)))
					write(pc, config, `[remote "origin"]\n\turl = ${pc.repo.remote}\n`);
			}
			const holdsFile = [...pc.files.keys()].some(
				(path) => parentOf(path) === real(pc.root),
			);
			if (!pc.bare && !holdsFile) write(pc, `${pc.root}/notes.txt`, "n");
			await emit("session.start", {
				cwd: pc.root,
				surface: pc.interactive ? "terminal" : (pc.surfaces[0] ?? null),
				isInteractive: pc.interactive,
			});
			await settle();
		},
		/** A turn ended: the mod sends what is new. */
		turn: async (reason = "answer") => {
			await emit("turn.complete", { turnId: "t", reason });
			await pass(pc, 2_000);
		},
		/** A turn of the conversation begins. */
		turnStart: async () => {
			await emit("turn.start", { turnId: "t" });
			await settle();
		},
		/** A subagent's run is over. */
		agent: async (agentId: string, status = "completed") => {
			await emit("agent.report", {
				agentId,
				status,
				subagentType: "general",
				text: "done",
			});
			await pass(pc, 2_000);
		},
		/** Claude Code shortens the conversation; `result`: what it got of it. */
		compact: async (
			e: Record<string, unknown> = {},
			result: unknown = { messages: [] },
		) => {
			const given = await emit(
				"session.compact",
				{ trigger: "manual", messages: [], ...e },
				result,
			);
			await settle();
			return given;
		},
		end: async (reason = "prompt_input_exit") => {
			await emit("session.end", { reason });
			await settle();
		},
		command: async (command = "neo-memory", args = "") => {
			const result = await emit("command.run", { command, args });
			await settle();
			return result as { text?: string };
		},
		/** A prompt is submitted; returns what enters the session. */
		prompt: async (text: string, origin = "composer") => {
			const result = await emit("prompt.submit", {
				text,
				origin: { kind: origin },
				wait: false,
			});
			await settle();
			return result as { text: string; context?: string[] };
		},
		/** The model calls a memory tool; returns what it reads. */
		tool: async (
			name: string,
			args: Record<string, unknown> = {},
			more: Record<string, unknown> = {},
		) => {
			const result = await emit("tool.call", {
				tool: `mcp__neo__${name}`,
				tool_use_id: "t1",
				...args,
				...more,
			});
			await settle();
			return (result as { result?: string }).result;
		},
		/** `/neo-remember`, from where it came. */
		remember: async (args: string, origin = "composer") => {
			const result = await emit("command.run", {
				command: "neo-remember",
				args,
				origin: { kind: origin },
			});
			await settle();
			return (result as { text?: string }).text;
		},
	};
}

/** Lets everything that is under way finish. */
export async function settle() {
	// a digest is computed off the loop: one real moment in between lets it come back
	for (let round = 0; round < 2; round++) {
		for (let i = 0; i < 20; i++)
			await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
}

/** Time goes by: due timers fire, one after the other. */
export async function pass(pc: Computer, ms: number) {
	const end = pc.now + ms;
	await settle();
	for (;;) {
		const due = pc.timers
			.filter((t) => !t.cancelled && t.at <= end)
			.sort((a, b) => a.at - b.at)[0];
		if (!due) break;
		due.cancelled = true;
		pc.now = Math.max(pc.now, due.at);
		due.fn();
		await settle();
	}
	pc.now = Math.max(pc.now, end);
}
