import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	AT,
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../test/memory-app.js";
import {
	memoryAgentFile,
	memoryCommit,
	memoryFact,
	memoryNote,
	memorySession,
} from "../db/schema.js";
import { createLocalExecutor } from "../files/executor.js";
import { FilesService } from "../files/service.js";

// What a computer sends over a connection it had before is refused on arrival once the same computer said No or "Only
// facts" since: rows, notes, reported work, what it asks neod to remember and Agent files. Made-up content only.

const REPOSITORY = "https://git.example.com/u/garden";
const INSTALLATION = "0123456789abcdef0123456789abcdef";
const NEW = "LATEWORD7qz";

let dir: string;
let app: MemoryApp;
let logs: string[];

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-intake-"));
	logs = [];
	mkdirSync(join(dir, "files", "home", "user"), { recursive: true });
	app = await startMemoryApp(join(dir, "memory"), {
		logs,
		features: ["home", "memory", "gateway"],
		appDeps: {
			dataKey: randomBytes(32),
			files: new FilesService({
				user: "user",
				maxUploadBytes: 8 * 1024 * 1024,
				executor: createLocalExecutor({
					root: join(dir, "files"),
					home: "/home/user",
					user: "user",
				}),
			}),
		},
	});
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

/**
 * A computer with a Yes, then the same computer connected a second time while the first connection still lives. Returns
 * what the first one sends afterwards, each door's answer.
 */
async function twoConnections() {
	await app.confirm();
	await app.run("memory.runningNotes.set", { who: "computer" });
	const old = await app.computer("laptop", INSTALLATION);
	const from = old.folder("garden");
	await from.answer("yes", { repository: REPOSITORY });
	await from.send("ext-old", [message("u1", "we plant beans")]);
	await app.confirm();
	await app.run("memory.agentFiles.setComputer", {
		device: old.device,
		allowed: true,
	});
	const heard = (await from.hello()).json() as {
		projects: { yesAt?: number; project?: string }[];
	};
	const yesAt = heard.projects[0]?.yesAt;
	const project = (await app.get<{ id: string }[]>("memory.projects.list"))[0]
		?.id as string;

	const again = await app.computer("laptop", INSTALLATION);
	const newer = again.folder("garden", from.localId);
	const answer = async (given: "yes" | "facts" | "no") => {
		app.h.clock.now += 1000;
		// a No names no repository
		const res = await newer.answer(
			given,
			given === "no" ? {} : { repository: REPOSITORY },
		);
		expect(res.statusCode).toBe(200);
	};

	const post = async (route: string, body: object) =>
		(await app.post(route, body, old.token)).json() as Record<string, unknown>;
	const tool = async (name: string, args: Record<string, unknown>) => {
		const res = await app.h.app.inject({
			method: "POST",
			url: "/api/memory/device/mcp",
			remoteAddress: "127.0.0.1",
			headers: {
				"x-neo-listener": "internal",
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				authorization: `Bearer ${old.token}`,
			},
			payload: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		});
		const { result } = res.json() as {
			result: { content: { text: string }[]; isError: boolean };
		};
		return { text: result.content[0]?.text ?? "", isError: result.isError };
	};
	const send = {
		rows: async () =>
			(
				await from.send("ext-late", [message("l1", `${NEW} in a row`)], NEW)
			).json() as Record<string, unknown>,
		notes: () =>
			post("notes", {
				v: 1,
				localId: from.localId,
				session: "ext-old",
				yesAt,
				notes: [
					{
						id: randomUUID(),
						at: AT,
						kind: "found",
						title: `${NEW} title`,
						text: `${NEW} text`,
					},
				],
			}),
		activity: () =>
			post("activity", {
				v: 1,
				localId: from.localId,
				session: "ext-old",
				yesAt,
				events: [
					{
						type: "commit",
						at: AT,
						sha: "c".repeat(40),
						author: "0123456789abcdef",
						nth: 0,
						branch: "main",
						added: 1,
						removed: 0,
						files: 1,
						subject: NEW,
						byClaude: false,
					},
				],
			}),
		remember: () =>
			post("remember", {
				v: 1,
				localId: from.localId,
				text: `${NEW} is to be remembered`,
				by: "command",
			}),
		tool: () =>
			tool("memory_remember", {
				project,
				text: `${NEW} from the tool`,
			}),
		file: () =>
			tool("agent_files_write", {
				name: "late.md",
				text: NEW,
				project,
				base: null,
			}),
	};
	return { answer, send, project };
}

/** Everything neod holds that a computer could have just given it. */
const held = () => ({
	sessions: app.h.db.select().from(memorySession).all().length,
	facts: app.h.db.select().from(memoryFact).all().length,
	notes: app.h.db.select().from(memoryNote).all().length,
	commits: app.h.db.select().from(memoryCommit).all().length,
	files: app.h.db.select().from(memoryAgentFile).all().length,
});

describe("an older connection after a later No", () => {
	test("is refused at every door, with the answer that stops the plugin", async () => {
		const { answer, send } = await twoConnections();
		await answer("no");
		const before = held();
		// not an answer of this connection: it keeps its Yes, and is told it is held back
		const stop = {
			stop: true,
			answer: "yes",
			heldBack: { answer: "no", at: app.h.clock.now },
		};
		expect(await send.rows()).toEqual(stop);
		expect(await send.notes()).toEqual(stop);
		expect(await send.activity()).toEqual(stop);
		expect(await send.remember()).toEqual(stop);
		expect((await send.tool()).isError).toBe(true);
		expect((await send.file()).isError).toBe(true);
		expect(held()).toEqual(before);
		expect(logs.join("\n")).not.toContain(NEW);
	});

	test('"Only facts": conversations, notes and files are refused, a thing to remember is not', async () => {
		const { answer, send } = await twoConnections();
		await answer("facts");
		const before = held();
		const stop = {
			stop: true,
			answer: "yes",
			heldBack: { answer: "facts", at: app.h.clock.now },
		};
		expect(await send.rows()).toEqual(stop);
		expect(await send.notes()).toEqual(stop);
		expect((await send.file()).isError).toBe(true);
		expect(held()).toEqual(before);
		expect(await send.remember()).toMatchObject({ outcome: "added" });
		expect(held()).toEqual({ ...before, facts: before.facts + 1 });
		expect(logs.join("\n")).not.toContain(NEW);
	});

	test("takes again once the connection that said No says Yes", async () => {
		const { answer, send } = await twoConnections();
		await answer("no");
		await answer("yes");
		expect(await send.rows()).toMatchObject({ stored: 1 });
		expect((await send.file()).isError).toBe(false);
	});
});
