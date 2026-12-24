import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MEMORY_TOOL_NAMES,
	type MemoryComputer,
	type MemoryProjectSummary,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../test/memory-app.js";
import { createTokenService } from "../api-tokens/service.js";
import { audit, memoryFact, memoryGrant } from "../db/schema.js";
import { callMemoryTool } from "./mcp.js";

// The memory tools as a connected computer calls them, through the real routes. Made-up projects only.

let dir: string;
let app: MemoryApp;
let logs: string[];

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-mcp-"));
	logs = [];
	app = await startMemoryApp(join(dir, "memory"), {
		logs,
		appDeps: { dataKey: randomBytes(32) },
	});
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const mcp = (
	token: string | undefined,
	method: string,
	params?: unknown,
	headers: Record<string, string> = {},
) =>
	app.h.app.inject({
		method: "POST",
		url: "/api/memory/device/mcp",
		remoteAddress: "127.0.0.1",
		headers: {
			"x-neo-listener": "internal",
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...headers,
		},
		payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});

async function call(
	token: string,
	name: string,
	args: Record<string, unknown> = {},
) {
	const res = await mcp(token, "tools/call", { name, arguments: args });
	expect(res.statusCode).toBe(200);
	const { result } = res.json() as {
		result: { content: { text: string }[]; isError: boolean };
	};
	return { text: result.content[0]?.text ?? "", isError: result.isError };
}

/** Two computers, each with one project it sends. */
async function two() {
	const laptop = await app.computer("laptop");
	const tower = await app.computer("tower");
	for (const [computer, name, text] of [
		[laptop, "garden-planner", "the heron hose is in the shed"],
		[tower, "invoice-tool", "the heron invoice goes out monthly"],
	] as const) {
		const folder = computer.folder(name);
		await folder.answer("yes");
		await folder.send(`ext-${name}`, [message("u1", text)]);
	}
	const list = await app.get<MemoryProjectSummary[]>("memory.projects.list");
	const id = (name: string) => list.find((p) => p.name === name)?.id as string;
	return {
		laptop,
		tower,
		garden: id("garden-planner"),
		invoice: id("invoice-tool"),
	};
}

test("lists exactly the four tools", async () => {
	const { laptop } = await two();
	const res = await mcp(laptop.token, "tools/list");
	expect(res.statusCode).toBe(200);
	expect(res.headers["cache-control"]).toBe("no-store");
	const { result } = res.json() as {
		result: { tools: { name: string; inputSchema: { type: string } }[] };
	};
	expect(result.tools.map((t) => t.name)).toEqual([...MEMORY_TOOL_NAMES]);
	expect(result.tools.every((t) => t.inputSchema.type === "object")).toBe(true);
});

test("a computer reads and writes its own project only, and what it keeps is a guess", async () => {
	const { laptop, tower, garden, invoice } = await two();
	const kept = await call(laptop.token, "memory_remember", {
		text: "The heron hose is green",
		quote: "the heron hose is green",
		project: garden,
	});
	expect(kept).toMatchObject({ isError: false });
	expect(app.h.db.select().from(memoryFact).all()).toMatchObject([
		{ projectId: garden, level: "guess", origin: "session" },
	]);
	const mine = await call(laptop.token, "memory_search", { query: "heron" });
	expect(mine.text).toContain("heron hose is green");
	expect(mine.text).not.toContain("invoice goes out");
	const theirs = await call(tower.token, "memory_search", { query: "heron" });
	expect(theirs.text).not.toContain("hose is green");

	for (const [name, args] of [
		["memory_project", { project: invoice }],
		["memory_remember", { text: "x", project: invoice }],
	] as const)
		expect(await call(laptop.token, name, args)).toEqual({
			text: "Not found",
			isError: true,
		});
	expect(await call(laptop.token, "memory_remember", { text: "x" })).toEqual({
		text: "Name a project this computer sends to neod.",
		isError: true,
	});

	// given the other project: it reads it, and still cannot write into it
	app.h.db
		.insert(memoryGrant)
		.values({ deviceId: laptop.device, projectId: invoice })
		.run();
	const given = await call(laptop.token, "memory_project", {
		project: invoice,
	});
	expect(given.isError).toBe(false);
	expect(
		await call(laptop.token, "memory_remember", {
			text: "x",
			project: invoice,
		}),
	).toEqual({ text: "Not found", isError: true });
});

test("another tool name and a wrong input are refused", async () => {
	const { laptop } = await two();
	expect(await call(laptop.token, "files_read", { path: "/etc" })).toEqual({
		text: "Unknown tool.",
		isError: true,
	});
	expect(await call(laptop.token, "memory_search", { query: 5 })).toEqual({
		text: "The input does not fit this tool.",
		isError: true,
	});
});

test("an API token and a removed computer get nothing", async () => {
	const { laptop } = await two();
	const tokens = createTokenService(app.h.db, () => app.h.clock.now);
	const other = tokens.create({
		name: "agent",
		kind: "mcp",
		ceiling: "read",
		allowShell: false,
		lifetime: "none",
	} as never);
	expect((await mcp(other.token, "tools/list")).statusCode).toBe(403);

	const computers = await app.get<MemoryComputer[]>("memory.computers.list");
	const id = computers.find((c) => c.id === laptop.device)?.id as string;
	await app.confirm();
	await app.run("memory.computers.remove", { device: id });
	expect([401, 403]).toContain(
		(await mcp(laptop.token, "tools/list")).statusCode,
	);
});

test("a failing tool answers a fixed sentence", async () => {
	const lines: unknown[] = [];
	const answer = await callMemoryTool(
		{
			db: app.h.db,
			projects: { visible: () => [] },
			log: (...line) => void lines.push(line),
			tools: {
				search: async () => {
					throw new Error("secret path /srv/heron");
				},
			} as never,
		},
		"dev1",
		"memory_search",
		{ query: "heron" },
	);
	expect(answer).toEqual({ text: "The tool failed.", isError: true });
	expect(JSON.stringify(lines)).not.toContain("heron");
});

test("no log or audit line holds what was asked or kept", async () => {
	const { laptop, garden } = await two();
	await call(laptop.token, "memory_search", { query: "zzQUERY-heron" });
	await call(laptop.token, "memory_remember", {
		text: "zzKEPT heron",
		project: garden,
	});
	await call(laptop.token, "memory_read", { address: "zzADDRESS/1" });
	const lines = `${logs.join("\n")}\n${JSON.stringify(
		app.h.db.select().from(audit).where(eq(audit.action, audit.action)).all(),
	)}`;
	expect(lines).not.toMatch(/zzQUERY|zzKEPT|zzADDRESS/);
});
