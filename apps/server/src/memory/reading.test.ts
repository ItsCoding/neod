import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryProjectSummary } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../test/memory-app.js";
import { memoryFact, memoryGrant, memorySession } from "../db/schema.js";

// What a computer may read of a project it shares by its repository's address. Anyone with a connected computer can claim
// an address, so what others sent stays closed until the owner allows it. Made-up names only.

const REPOSITORY = "https://git.example.com/u/garden";

let dir: string;
let app: MemoryApp;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-reading-"));
	app = await startMemoryApp(join(dir, "memory"), {
		appDeps: { dataKey: randomBytes(32) },
	});
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

async function tool(token: string, name: string, args: unknown = {}) {
	const res = await app.h.app.inject({
		method: "POST",
		url: "/api/memory/device/mcp",
		remoteAddress: "127.0.0.1",
		headers: {
			"x-neo-listener": "internal",
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			authorization: `Bearer ${token}`,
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
	return result.content[0]?.text ?? "";
}

/** The owner's laptop with a project, a fact of it, and a second computer that claims the same repository. */
async function shared() {
	const laptop = await app.computer("laptop");
	const mine = laptop.folder("zz-garden-planner");
	await mine.answer("yes", { repository: REPOSITORY });
	await mine.send(
		"ext-a",
		[message("a1", "the heron hose is behind the barn")],
		"Heron hose",
	);
	const project = (
		await app.get<MemoryProjectSummary[]>("memory.projects.list")
	)[0]?.id as string;
	await app.run("memory.facts.add", {
		project,
		kind: "decision",
		text: "The heron key hangs behind the door",
	});
	await post(laptop.token, "remember", {
		by: "command",
		v: 1,
		localId: mine.localId,
		session: "ext-a",
		text: "The heron pond is filled in May",
	});

	const other = await app.computer("tower");
	const theirs = other.folder("claimed");
	await theirs.hello();
	await theirs.answer("yes", { repository: REPOSITORY });
	const session = app.h.db
		.select()
		.from(memorySession)
		.where(eq(memorySession.projectId, project))
		.get()?.id as string;
	const facts = app.h.db
		.select({ id: memoryFact.id })
		.from(memoryFact)
		.all()
		.map((f) => f.id);
	return { laptop, mine, other, theirs, project, session, facts };
}

const post = (token: string, route: string, body: unknown) =>
	app.post(route, body, token);
const summary = async (token: string, localId: string) =>
	(await post(token, "summary", { v: 1, localId })).json().text as string;
/** Nothing that only the laptop sent, and nothing that says it is there. */
function closed(text: string) {
	expect(text).not.toMatch(/barn|behind the door|in May|Heron hose|zz-garden/);
}
const grant = async (device: string, projects: string[]) => {
	await app.confirm();
	await app.run("memory.computers.setGrants", { device, projects });
};

describe("a folder that is No", () => {
	test("leaves nothing to draw from that time, also after a later Yes", async () => {
		const laptop = await app.computer("laptop");
		const work = laptop.folder("shed");
		await work.answer("no");
		await work.send("ext-a", [message("a1", "said while it was No")]);
		await post(laptop.token, "remember", {
			by: "command",
			v: 1,
			localId: work.localId,
			text: "asked while it was No",
		});
		await work.answer("yes");
		expect(app.h.db.select().from(memorySession).all()).toEqual([]);
		expect(app.h.db.select().from(memoryFact).all()).toEqual([]);
	});
});

describe("a project only one computer is in", () => {
	test("shows it everything, also what the owner wrote in the panel", async () => {
		const laptop = await app.computer("laptop");
		const mine = laptop.folder("zz-garden-planner");
		await mine.answer("yes", { repository: REPOSITORY });
		const project = (
			await app.get<MemoryProjectSummary[]>("memory.projects.list")
		)[0]?.id as string;
		await app.run("memory.facts.add", {
			project,
			kind: "decision",
			text: "The heron key hangs behind the door",
		});
		expect(await summary(laptop.token, mine.localId)).toContain(
			"behind the door",
		);
		expect(await tool(laptop.token, "memory_project", { project })).toContain(
			'Notes of project "zz-garden-planner"',
		);
	});
});

describe("a computer that claims a repository", () => {
	test("is in the project and reads nothing that others sent", async () => {
		const s = await shared();
		// joined: what it sends now lands in the same project
		await s.theirs.send("ext-b", [message("b1", "tower notes")], "Tower");
		expect(
			app.h.db
				.select()
				.from(memorySession)
				.where(eq(memorySession.projectId, s.project))
				.all(),
		).toHaveLength(2);

		const t = s.other.token;
		closed(await tool(t, "memory_search", { query: "heron" }));
		const project = await tool(t, "memory_project", { project: s.project });
		closed(project);
		expect(project).toContain("Nothing yet.");
		const all = await tool(t, "memory_project");
		closed(all);
		expect(all).toContain("0 facts");
		closed(await tool(t, "memory_read", { address: `${s.session}/1` }));
		expect(await tool(t, "memory_read", { address: `${s.session}/1` })).toBe(
			"Not found",
		);
		for (const fact of s.facts)
			expect(await tool(t, "memory_read", { fact })).toBe("Not found");
		expect(await summary(t, s.theirs.localId)).toBe("");
	});

	test("learns nothing by remembering what others wrote, and cannot replace or take it over", async () => {
		const s = await shared();
		const [door] = s.facts;
		const before = app.h.db.select().from(memoryFact).all();
		const said = await tool(s.other.token, "memory_remember", {
			project: s.project,
			text: "The heron pond is filled in May",
			replaces: door,
		});
		for (const fact of s.facts) expect(said).not.toContain(fact);
		const reply = await post(s.other.token, "remember", {
			by: "command",
			v: 1,
			localId: s.theirs.localId,
			text: "The heron key hangs behind the door",
		});
		for (const fact of s.facts) expect(reply.body).not.toContain(fact);
		const after = app.h.db.select().from(memoryFact).all();
		// the laptop's facts are as they were
		for (const fact of before)
			expect(after.find((f) => f.id === fact.id)).toEqual(fact);
	});

	test("reads it all after the owner's OK, and nothing again once that is taken back", async () => {
		const s = await shared();
		const t = s.other.token;
		// the OK asks for the password
		await expect(
			app.run("memory.computers.setGrants", {
				device: s.other.device,
				projects: [s.project],
			}),
		).rejects.toThrow();
		await grant(s.other.device, [s.project]);
		expect(await tool(t, "memory_search", { query: "heron" })).toContain(
			"behind the door",
		);
		expect(
			await tool(t, "memory_read", { address: `${s.session}/1` }),
		).toContain("barn");
		expect(await summary(t, s.theirs.localId)).toContain("in May");

		await app.run("memory.computers.setGrants", {
			device: s.other.device,
			projects: [],
		});
		closed(await tool(t, "memory_search", { query: "heron" }));
		expect(await summary(t, s.theirs.localId)).toBe("");
	});

	test("the computer that sent it reads its own, and not what the newcomer adds", async () => {
		const s = await shared();
		await post(s.other.token, "remember", {
			by: "command",
			v: 1,
			localId: s.theirs.localId,
			text: "The tower plants zz-thistles everywhere",
		});
		const start = await summary(s.laptop.token, s.mine.localId);
		expect(start).toContain("in May");
		expect(start).not.toContain("thistles");
		// written in the panel: not sent by the laptop either, once the project is shared
		expect(start).not.toContain("behind the door");
		expect(
			await tool(s.laptop.token, "memory_read", {
				address: `${s.session}/1`,
			}),
		).toContain("barn");
	});

	test("a grant on its own empty project does not carry over when it joins", async () => {
		const laptop = await app.computer("laptop");
		const mine = laptop.folder("zz-garden-planner");
		await mine.answer("yes", { repository: REPOSITORY });
		await mine.send("ext-a", [message("a1", "behind the barn")]);
		const other = await app.computer("tower");
		const theirs = other.folder("claimed");
		await theirs.answer("yes");
		const own = (
			await app.get<MemoryProjectSummary[]>("memory.projects.list")
		).find((p) => p.name === "claimed")?.id as string;
		await grant(other.device, [own]);
		await theirs.answer("yes", { repository: REPOSITORY });
		expect(app.h.db.select().from(memoryGrant).all()).toEqual([]);
	});

	test("a project with facts and no conversation is not moved into another", async () => {
		const laptop = await app.computer("laptop");
		const mine = laptop.folder("zz-garden-planner");
		await mine.answer("yes", { repository: REPOSITORY });
		await mine.send("ext-a", [message("a1", "behind the barn")]);
		const other = await app.computer("tower");
		const theirs = other.folder("claimed");
		await theirs.answer("yes");
		await post(other.token, "remember", {
			by: "command",
			v: 1,
			localId: theirs.localId,
			text: "The tower keeps its own note",
		});
		await theirs.answer("yes", { repository: REPOSITORY });
		expect(app.h.db.select().from(memoryFact).all()).toHaveLength(1);
		expect(
			await app.get<MemoryProjectSummary[]>("memory.projects.list"),
		).toHaveLength(2);
	});
});
