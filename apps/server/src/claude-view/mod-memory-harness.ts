// A hand-made `$` and a hand-made neod for the memory part of the mod. The fake neod reads every request with the real schemas of
// the device protocol, so a request the server would refuse fails the test that sent it.

import {
	AnswerRequest,
	HelloRequest,
	type MemoryActivityEvent,
	MemoryActivityRequest,
	type MemoryAnswer,
	MemoryCountsRequest,
	type MemoryRow,
	RowsRequest,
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
	answers = new Map<
		string,
		{ answer: MemoryAnswer | null; older: boolean | null; revision: number }
	>();
	rows = new Map<string, MemoryRow[]>();
	/** Rows that came twice. */
	known = 0;
	away = false;
	status: number | undefined;
	/** Runs before a delivery of rows is taken: what the owner does at that moment. */
	onRows: (() => void | Promise<void>) | undefined;
	/** The next reply is lost after the request was taken; a path: the next one of that path. */
	lose: boolean | "counts" = false;
	/** The switch "count folders answered No"; off, as on a neod that does not know it. */
	countNo = false;
	/** The count deliveries taken, one per batch. */
	counted: MemoryCountsRequest[] = [];
	/** neod is asked too often, or cannot write just now. */
	busy: { status: 429 | 503; retryAfter: number } | null = null;
	/** A row this neod does not know: it refuses the whole delivery. */
	poison: ((row: MemoryRow) => boolean) | undefined;
	/** What arrived about the work, by session. */
	activity = new Map<string, MemoryActivityEvent[]>();
	/** A neod from before the timeline: it has no activity or counts route. */
	older = false;

	project(localId: string) {
		let project = this.answers.get(localId);
		if (!project) {
			project = { answer: null, older: null, revision: 0 };
			this.answers.set(localId, project);
		}
		return project;
	}

	/** The owner answers in the app. */
	decide(answer: MemoryAnswer) {
		for (const project of this.answers.values()) {
			project.answer = answer;
			project.revision++;
		}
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
			const schema =
				path === "hello"
					? HelloRequest
					: path === "answer"
						? AnswerRequest
						: path === "activity"
							? MemoryActivityRequest
							: path === "counts"
								? MemoryCountsRequest
								: RowsRequest;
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
			return {
				status: 200,
				ok: true,
				text: JSON.stringify(await this.take(path as string, parsed.data)),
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

	private async take(path: string, data: unknown): Promise<unknown> {
		if (path === "hello")
			return {
				...(this.countNo ? { countNo: true } : {}),
				projects: (data as HelloRequest).folders.map(({ localId }) => ({
					localId,
					...this.project(localId),
				})),
			};
		if (path === "answer") {
			const request = data as AnswerRequest;
			const project = this.project(request.localId);
			const older = request.older ?? project.older;
			if (project.answer !== request.answer || project.older !== older) {
				project.answer = request.answer;
				project.older = older;
				project.revision++;
			}
			return { localId: request.localId, ...project };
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
			const { answer } = this.project(sent.localId);
			if (answer !== "yes" && answer !== "facts") return { stop: true, answer };
			const have = this.activity.get(sent.session) ?? [];
			this.activity.set(sent.session, [...have, ...sent.events]);
			return { stored: sent.events.length, known: 0 };
		}
		const request = data as RowsRequest;
		await this.onRows?.();
		const project = this.project(request.localId);
		if (project.answer !== "yes") return { stop: true, answer: project.answer };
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
	dataRules: string[] | undefined;
	version: string;
	repo: { root: string; remote: string | null } | null;
	root: string;
	/** Where Claude Code keeps the transcripts of the folder it was started in. */
	dir: string;
	interactive: boolean;
	draft: string;
	/** What the owner picks, one per dialog; none left: the dialog stays open. */
	replies: Reply[];
	asked: { question: string; options: string[] }[];
	filled: string[];
	logs: string[];
	toasts: string[];
	commands: string[];
	env: Record<string, string>;
	redactions: number;
	rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[];
	cost: { usd: number; hasUnknownPrice?: true } | undefined;
	accountId: string | undefined;
	/** Programs the mod ran; `git` answers them. */
	ran: string[][];
	git:
		| ((argv: string[], cwd: string) => { exitCode: number; stdout: string })
		| undefined;
}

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
		draft: "",
		replies: [],
		asked: [],
		filled: [],
		logs: [],
		toasts: [],
		commands: [],
		env: { HOME },
		redactions: 0,
		rateLimits: [],
		cost: undefined,
		accountId: undefined,
		ran: [],
		git: undefined,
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
	const real = (path: string) => pc.links.get(path) ?? path;
	const isDir = (path: string) =>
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
			list: async (dir: string) => {
				if (!isDir(dir)) throw new Error("ENOENT");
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
				return [...entries.values()];
			},
			stat: async (path: string) => ({ realPath: real(path) }),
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
				neod.fetch(url, init),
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
			id: async () => session,
			root: async () => pc.root,
			usage: async () => ({ rateLimits: pc.rateLimits, cost: pc.cost }),
			identity: async () => ({ accountId: pc.accountId }),
			repo: async () => pc.repo,
			version: async () => ({ version: pc.version }),
			redact: async (text: string) => {
				if (text.length > 100_000) throw new Error("too long");
				pc.redactions++;
				return text.replaceAll("ENGINE-ONLY-SECRET", "[REDACTED]");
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
	};
	registerMemory(on as never, options);

	/** Runs an event through the hooks that hear it, as Claude Code does. */
	const emit = async (
		event: string,
		e: Record<string, unknown>,
		last: unknown = {},
	) => {
		const chain = hooks.filter((hook) => hook.event === event);
		const run = async (index: number, value: unknown): Promise<unknown> => {
			const hook = chain[index];
			if (!hook) return last;
			return hook.handler($, value, (next) => run(index + 1, next));
		};
		return run(0, e);
	};

	return {
		hooks,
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
		/** A tool call; `result` is what the tool gave. */
		tool: async (e: Record<string, unknown>, result: unknown) => {
			const answered = await emit("tool.call", e, result);
			await settle();
			return answered;
		},
		emit,
		start: async () => {
			await emit("session.start", {
				cwd: pc.root,
				surface: pc.interactive ? "terminal" : null,
				isInteractive: pc.interactive,
			});
			await settle();
		},
		/** A turn ended: the mod sends what is new. */
		turn: async () => {
			await emit("turn.complete", { turnId: "t" });
			await pass(pc, 2_000);
		},
		command: async () => {
			const result = await emit("command.run", {
				command: "neo-memory",
				args: "",
			});
			await settle();
			return result as { text?: string };
		},
	};
}

/** Lets everything that is under way finish. */
export async function settle() {
	for (let i = 0; i < 20; i++)
		await new Promise((resolve) => setImmediate(resolve));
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
