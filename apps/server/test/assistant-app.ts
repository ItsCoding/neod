import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type HostShell } from "@neo/host";
import type { AssistantWatchEvent, FeatureId } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import {
	type FakeAnthropic,
	startFakeAnthropic,
} from "../../../tests/support/fake-anthropic/server.js";
import { createApp } from "../src/app.js";
import type { ToolDef, ToolModule } from "../src/assistant/registry.js";
import type { Assistant } from "../src/assistant/wiring.js";
import { createAuth } from "../src/auth/sessions.js";
import { issueSetupToken } from "../src/auth/setup-token.js";
import type { AppDeps } from "../src/context.js";
import { runMigrations } from "../src/db/migrate.js";
import { openDb } from "../src/db/open.js";
import { knownDevice, sessionCookieOf } from "./signin.js";

// The whole server with the Assistant on, against the fake Anthropic: a real database in memory, the real login, the real hooks of
// `createApp` (Host, Origin, CSRF), the real AI SDK runner. Tests drive it over HTTP like the page does.

export const ORIGIN = "https://neo.test";
export const PASSWORD = "correct horse battery";
export const TEST_KEY = "sk-test-key";
export const T0 = 1_800_000_000_000;
/** The key the fake Anthropic accepts when the app reads its key from the real secret store (`storedKey`). It has the shape of a real key. */
export const STORED_KEY = "sk-ant-api03-TEST0123456789abcdefABCDEF_-xyz";

export interface AppHarnessOptions {
	/** A database file instead of one in memory, for a test that reads the file afterwards. */
	dbPath?: string;
	/** What the clock shows when the server starts (a later start over the same database). */
	startAt?: number;
	/** Turns the server's log on (info and above) and pushes each line here. */
	logs?: string[];
	/**
	 * The app reads the key from its real secret store (a data key is given, no key lookup is replaced), and the fake Anthropic
	 * accepts `STORED_KEY` only. The store starts empty: a test sets the key through `assistant.apiKey.set`.
	 */
	storedKey?: boolean;
	features?: FeatureId[];
	tools?: ToolDef<never>[];
	/** Undefined (the default) gives the test key; null means no key is set. */
	apiKey?: string | null;
	stopGraceMs?: number;
	sessionPollMs?: number;
	/** Extra tool modules (a hook, for instance), registered after `tools`. */
	modules?: ToolModule[];
	/** A host shell for the `host_shell` tool (a fake: a test never runs a command). */
	hostShell?: HostShell;
	/** The TCP peer of the chat stream's requests (default: loopback), for the transport rule. */
	peer?: string;
	/** Rows to put in the database before the app starts (a server that was running before). */
	seed?: (db: ReturnType<typeof openDb>) => void;
	/** More of `createApp`'s deps (the file service, the stack folders): what a test of the tools through the real routers needs. */
	appDeps?: Partial<AppDeps>;
}

export async function createAppHarness(options: AppHarnessOptions = {}) {
	const fake: FakeAnthropic = await startFakeAnthropic(0, {
		expectKey: options.storedKey ? STORED_KEY : TEST_KEY,
	});
	const dir = mkdtempSync(join(tmpdir(), "neo-assistant-app-"));
	let assistant: Assistant | undefined;
	const db = openDb(options.dbPath ?? ":memory:");
	runMigrations(db);
	options.seed?.(db);
	const clock = { now: options.startAt ?? T0 };
	const auth = createAuth(db, { now: () => clock.now });
	const app: FastifyInstance = await createApp({
		db,
		auth,
		...(options.storedKey && { dataKey: randomBytes(32) }),
		...(options.logs && {
			logger: {
				stream: { write: (line: string) => void options.logs?.push(line) },
			},
		}),
		host: createHost({ NEO_HOST: "mock" }),
		...options.appDeps,
		clock: () => clock.now,
		config: {
			origins: [ORIGIN],
			features: options.features ?? ["home", "assistant"],
			version: "1.0.0",
			cookieSecure: "false",
		},
		assistant: {
			dir,
			baseURL: `${fake.url}/v1`,
			...(!options.storedKey && {
				apiKey: () =>
					options.apiKey === null ? undefined : (options.apiKey ?? TEST_KEY),
			}),
			...(options.hostShell && { hostShell: options.hostShell }),
			stopGraceMs: options.stopGraceMs ?? 200,
			sessionPollMs: options.sessionPollMs ?? 20,
			expose: (made) => {
				assistant = made;
			},
			toolModules: [
				(registry) => {
					for (const tool of options.tools ?? [])
						registry.registerTool({ shows: "none", ...tool });
				},
				...(options.modules ?? []),
			],
		},
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD).catch(() => {});
	await app.ready();

	/** Signs in. Each call is a new session. */
	async function login(): Promise<Session> {
		const res = await app.inject({
			method: "POST",
			url: "/trpc/auth.login",
			// A new browser (a known device) each call, so two sessions of a test live side by side.
			headers: {
				origin: ORIGIN,
				"content-type": "application/json",
				cookie: knownDevice(auth),
			},
			payload: JSON.stringify({ password: PASSWORD }),
		});
		const cookie = sessionCookieOf(res.headers["set-cookie"]) as string;
		const csrf = res.json().result.data.csrfToken as string;
		return makeSession(cookie, csrf);
	}

	function makeSession(cookie: string, csrf: string): Session {
		const headers = (extra: Record<string, string> = {}) => ({
			cookie,
			origin: ORIGIN,
			"x-neo-csrf": csrf,
			...extra,
		});
		return {
			cookie,
			csrf,
			headers,
			async query(path: string, input?: unknown) {
				const url = `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`;
				const res = await app.inject({ url, headers: { cookie } });
				return { status: res.statusCode, body: res.json() };
			},
			async mutate(
				path: string,
				input: unknown,
				extra: Record<string, string | undefined> = {},
			) {
				const base = headers();
				const merged: Record<string, string> = { ...base };
				for (const [key, value] of Object.entries(extra)) {
					if (value === undefined) delete merged[key];
					else merged[key] = value;
				}
				const res = await app.inject({
					method: "POST",
					url: `/trpc/${path}`,
					headers: { ...merged, "content-type": "application/json" },
					payload: JSON.stringify(input),
				});
				return { status: res.statusCode, body: res.json() };
			},
			/** Posts a message and reads the whole answer when the run is stored. Resolves when the stream ends. */
			send(
				chatId: string,
				body: Record<string, unknown>,
				extra: Record<string, string | undefined> = {},
				/** The TCP peer of the request (default: loopback); the transport rule judges it. */
				remoteAddress?: string,
			) {
				const base = headers();
				const merged: Record<string, string> = { ...base };
				for (const [key, value] of Object.entries(extra)) {
					if (value === undefined) delete merged[key];
					else merged[key] = value;
				}
				return app
					.inject({
						method: "POST",
						...(remoteAddress && { remoteAddress }),
						url: `/api/assistant/chats/${chatId}/messages`,
						...(options.peer && { remoteAddress: options.peer }),
						headers: { ...merged, "content-type": "application/json" },
						payload: JSON.stringify(body),
					})
					.then((res) => ({
						status: res.statusCode,
						text: res.body,
						chunks: dataChunks(res.body),
						headers: res.headers,
					}));
			},
			async createChat(
				input: { model?: string; level?: string } = {},
			): Promise<string> {
				const res = await this.mutate("assistant.chats.create", input);
				return res.body.result.data.id as string;
			},
			async chat(chatId: string) {
				const res = await this.query("assistant.chats.get", { id: chatId });
				return res.body.result.data as {
					chat: Record<string, unknown> & {
						id: string;
						state: string;
						needsYou: boolean;
						grantedMachines: string[];
					};
					messages: Array<{
						id: string;
						role: string;
						status: string;
						content: Array<Record<string, unknown> & { type: string }>;
					}>;
				};
			},
			async upload(
				chatId: string,
				bytes: Buffer,
				name = "a.txt",
				extra: Record<string, string | undefined> = {},
			) {
				const merged: Record<string, string> = {
					...headers({
						"content-type": "application/octet-stream",
						"x-file-name": encodeURIComponent(name),
					}),
				};
				for (const [key, value] of Object.entries(extra)) {
					if (value === undefined) delete merged[key];
					else merged[key] = value;
				}
				const res = await app.inject({
					method: "POST",
					url: `/api/assistant/chats/${chatId}/attachments`,
					headers: merged,
					payload: bytes,
				});
				return { status: res.statusCode, body: safeJson(res.body) };
			},
		};
	}

	const events: AssistantWatchEvent[] = [];
	const unwatch = assistant?.service.watch((event) => events.push(event));

	return {
		app,
		db,
		fake,
		/** The assembled Assistant (only with the feature on). */
		assistant: assistant as Assistant,
		/** Every watch event since the app was made (the first is the slot's). */
		events,
		clock,
		auth,
		dir,
		login,
		makeSession,
		async close() {
			unwatch?.();
			await app.close();
			await fake.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

export type Session = {
	cookie: string;
	csrf: string;
	headers(extra?: Record<string, string>): Record<string, string>;
	query(
		path: string,
		input?: unknown,
	): Promise<{ status: number; body: Record<string, Json> }>;
	mutate(
		path: string,
		input: unknown,
		extra?: Record<string, string | undefined>,
	): Promise<{ status: number; body: Record<string, Json> }>;
	send(
		chatId: string,
		body: Record<string, unknown>,
		extra?: Record<string, string | undefined>,
		remoteAddress?: string,
	): Promise<{
		status: number;
		text: string;
		chunks: Array<Record<string, Json> & { type: string }>;
		headers: Record<string, unknown>;
	}>;
	createChat(input?: { model?: string; level?: string }): Promise<string>;
	chat(chatId: string): Promise<{
		chat: Record<string, unknown> & {
			id: string;
			state: string;
			needsYou: boolean;
			grantedMachines: string[];
		};
		messages: Array<{
			id: string;
			role: string;
			status: string;
			content: Array<Record<string, unknown> & { type: string }>;
		}>;
	}>;
	upload(
		chatId: string,
		bytes: Buffer,
		name?: string,
		extra?: Record<string, string | undefined>,
	): Promise<{ status: number; body: Record<string, Json> }>;
};

// biome-ignore lint/suspicious/noExplicitAny: the parsed JSON of an answer, which a test reads freely
export type Json = any;

export type AppHarness = Awaited<ReturnType<typeof createAppHarness>>;

function safeJson(text: string): Record<string, Json> {
	try {
		return JSON.parse(text);
	} catch {
		return {};
	}
}

/** The JSON chunks of an SSE body (`data: {...}` lines). */
export function dataChunks(
	body: string,
): Array<Record<string, Json> & { type: string }> {
	const out: Array<Record<string, Json> & { type: string }> = [];
	for (const line of body.split("\n")) {
		if (!line.startsWith("data: ")) continue;
		const text = line.slice(6);
		if (text === "[DONE]") continue;
		try {
			out.push(JSON.parse(text));
		} catch {
			// A comment or a partial line.
		}
	}
	return out;
}

/** Waits until `check` is true, polling; fails after `ms`. */
export async function until(
	check: () => boolean | Promise<boolean>,
	ms = 5_000,
	what = "the condition",
): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`timed out waiting for ${what}`);
}
