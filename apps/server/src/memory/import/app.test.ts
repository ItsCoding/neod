import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type MemoryComputer,
	type MemoryConversation,
	MemoryImportStatus,
	type MemoryOverview,
	type MemoryProjectDetail,
	type MemoryProjectSummary,
	type MemoryTimeline,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ORIGIN } from "../../../test/assistant-app.js";
import {
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../../test/memory-app.js";
import { createTokenService } from "../../api-tokens/service.js";
import { memoryFact, memorySession } from "../../db/schema.js";
import { buildZip, readZip } from "../../files/zip-test-support.js";
import { memoryDirs } from "../location.js";
import { filesBelow } from "../test-support.js";
import {
	chatgptChat,
	claudeChat,
	exportZip,
	json,
	type Said,
	SECOND,
} from "./test-support.js";

let dir: string;
let app: MemoryApp;
let logs: string[];
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-import-app-"));
	logs = [];
	app = await startMemoryApp(join(dir, "memory"), { logs });
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const URL_ = "/api/memory/import";

const upload = (
	zip: Buffer,
	headers: Record<string, string> = app.session.headers(),
) =>
	app.h.app.inject({
		method: "PUT",
		url: URL_,
		headers: { ...headers, "content-type": "application/zip" },
		payload: zip,
	});

const status = async () =>
	MemoryImportStatus.parse(await app.get("memory.imports.status"));

async function until(...states: string[]) {
	await expect
		.poll(async () => states.includes((await status()).state), {
			timeout: 20_000,
		})
		.toBe(true);
	return status();
}

async function ready(zip: Buffer) {
	const sent = await upload(zip);
	expect(sent.statusCode, sent.body).toBe(200);
	return until("ready", "refused");
}

/** Upload, look, import; returns the end report. */
async function importZip(zip: Buffer, project: string | null = null) {
	const looked = await ready(zip);
	expect(looked.state, looked.message ?? "").toBe("ready");
	await app.run("memory.imports.start", { id: looked.id, project });
	const end = await until("done", "stopped");
	expect(end.state).toBe("done");
	return end.report as NonNullable<typeof end.report>;
}

const said = (id: string, words = `words of ${id}`): Said[] => [
	{ id: `${id}-1`, text: words, at: 1 },
	{ id: `${id}-2`, role: "assistant", text: `answer to ${id}`, at: 2 },
];
const two = () =>
	exportZip([chatgptChat("c1", said("c1")), chatgptChat("c2", said("c2"))]);

const sessions = () => app.h.db.select().from(memorySession).all();
const projects = () => app.get<MemoryProjectSummary[]>("memory.projects.list");
const chatsProject = async () =>
	(await projects()).find((p) => p.name === "Web chats")?.id as string;
const staged = () => filesBelow(memoryDirs(join(dir, "memory")).import);

async function remove(what: object) {
	await app.confirm();
	await app.run("memory.storage.delete", what);
}

const nothing = { deleted: 0, old: 0, empty: 0, blocked: 0, tooLarge: 0 };

describe("an import", () => {
	test("is looked through, then stored in a project of its own, and can be read", async () => {
		const looked = await ready(two());
		expect(looked).toMatchObject({
			state: "ready",
			percent: 100,
			report: null,
			preview: { source: "chatgpt", chats: 2, messages: 4 },
		});
		// nothing is stored before the owner says where
		expect(sessions()).toHaveLength(0);
		expect(await projects()).toHaveLength(0);

		await app.run("memory.imports.start", { id: looked.id, project: null });
		const end = await until("done", "stopped");
		expect(end.report).toMatchObject({
			source: "chatgpt",
			added: 2,
			updated: 0,
			unchanged: 0,
			messages: 4,
			left: nothing,
		});
		expect(await staged()).toEqual([]);

		const project = await chatsProject();
		const { latest } = await app.get<MemoryProjectDetail>(
			"memory.projects.get",
			{ project },
		);
		latest.sort((a, b) => a.title.localeCompare(b.title));
		expect(latest.map((s) => [s.title, s.device, s.rows])).toEqual([
			["Chat c1", "import-chatgpt", 2],
			["Chat c2", "import-chatgpt", 2],
		]);
		expect(latest[0]).toMatchObject({
			startedAt: (SECOND + 1) * 1000,
			lastAt: (SECOND + 2) * 1000,
		});
		const read = await app.get<MemoryConversation>("memory.conversations.get", {
			session: latest[0]?.id,
		});
		expect(read.rows.map((r) => [r.kind, r.text])).toEqual([
			["message", "words of c1"],
			["answer", "answer to c1"],
		]);
	});

	test("its service is no computer, and nothing of it is a fact", async () => {
		await importZip(two());
		expect(await app.get<MemoryComputer[]>("memory.computers.list")).toEqual(
			[],
		);
		const overview = await app.get<MemoryOverview>("memory.overview");
		expect(overview).toMatchObject({ computers: 0, sessions: 2 });
		expect(app.h.db.select().from(memoryFact).all()).toEqual([]);
	});

	test("is not drawn from, also when older sessions are asked for", async () => {
		await importZip(two());
		const estimate = await app.get<{ sessions: number }>(
			"memory.draw.estimate",
			{ project: await chatsProject() },
		);
		expect(estimate.sessions).toBe(0);
	});

	test("is not in the timeline of work", async () => {
		await importZip(two());
		const timeline = await app.get<MemoryTimeline>("memory.timeline.range", {
			from: (SECOND - 86_400) * 1000,
			to: (SECOND + 86_400) * 1000,
		});
		expect(timeline.entries).toEqual([]);
		expect(timeline.first).toBeNull();
	});

	test("finds its words in the search", async () => {
		await importZip(
			exportZip([chatgptChat("c", said("c", "the zanzibar question"))]),
		);
		await expect
			.poll(async () => {
				const found = await app.run<{ conversations: unknown[] }>(
					"memory.search",
					{ q: "zanzibar" },
				);
				return found.conversations.length;
			})
			.toBe(1);
	});

	test("again adds nothing; a chat that went on adds what is new", async () => {
		await importZip(two());
		expect(await importZip(two())).toMatchObject({
			added: 0,
			updated: 0,
			unchanged: 2,
			messages: 0,
		});
		const later = exportZip([
			chatgptChat(
				"c1",
				[...said("c1"), { id: "c1-3", text: "and more", at: 9 }],
				{
					title: "A new title",
				},
			),
			chatgptChat("c2", said("c2")),
			chatgptChat("c3", said("c3")),
		]);
		expect(await importZip(later)).toMatchObject({
			added: 1,
			updated: 1,
			unchanged: 1,
			messages: 3,
		});
		expect(
			sessions()
				.map((s) => [s.title, s.rows])
				.sort(),
		).toEqual([
			["A new title", 3],
			["Chat c2", 2],
			["Chat c3", 2],
		]);
	});

	test("goes into the project the owner chooses, and a chat stays where it is", async () => {
		const laptop = await app.computer("laptop");
		await laptop.folder("garden").answer("yes");
		const garden = (await projects())[0]?.id as string;
		await importZip(exportZip([claudeChat("k1", said("k1"))]), garden);
		expect(sessions().map((s) => [s.projectId, s.deviceId])).toEqual([
			[garden, "import-claude-web"],
		]);
		await importZip(
			exportZip([claudeChat("k1", [...said("k1"), { id: "k1-3", at: 5 }])]),
		);
		expect(sessions().map((s) => [s.projectId, s.rows])).toEqual([[garden, 3]]);
		expect((await projects()).map((p) => p.id)).toEqual([garden]);
	});

	test("is refused for a project that is not there or blocked", async () => {
		const laptop = await app.computer("laptop");
		await laptop.folder("garden").answer("yes");
		const garden = (await projects())[0]?.id as string;
		await app.confirm();
		await app.run("memory.projects.block", { project: garden, blocked: true });
		const looked = await ready(two());
		for (const project of [garden, "nowhere-at-all"]) {
			const refused = await app.session.mutate("memory.imports.start", {
				id: looked.id,
				project,
			});
			expect(refused.status).toBeGreaterThanOrEqual(400);
		}
		expect(sessions()).toHaveLength(0);
		expect((await status()).state).toBe("ready");
	});

	test("into no project is refused while the web chats are blocked", async () => {
		await importZip(two());
		await app.confirm();
		await app.run("memory.projects.block", {
			project: await chatsProject(),
			blocked: true,
		});
		const looked = await ready(two());
		const refused = await app.session.mutate("memory.imports.start", {
			id: looked.id,
			project: null,
		});
		expect(refused.status).toBe(409);
		expect((await status()).state).toBe("ready");
	});

	test("is exported with its chats, and its service is no computer there", async () => {
		await importZip(two());
		await app.confirm();
		const { url } = await app.run<{ url: string }>("memory.storage.export");
		const got = await app.h.app.inject({
			url,
			headers: app.session.headers(),
			remoteAddress: "127.0.0.1",
		});
		expect(got.statusCode, got.body.slice(0, 200)).toBe(200);
		const entries = readZip(got.rawPayload);
		const index = JSON.parse(
			entries.find((e) => e.name === "memory/index.json")?.data.toString() ??
				"{}",
		);
		expect(index.computers).toEqual([]);
		expect(entries.filter((e) => e.name.includes("sessions/"))).toHaveLength(2);
	});

	test("starts only what was looked at", async () => {
		await ready(two());
		const refused = await app.session.mutate("memory.imports.start", {
			id: "another",
			project: null,
		});
		expect(refused.status).toBe(409);
	});

	test("a wrong file is refused with a sentence, and nothing of it stays", async () => {
		const zip = exportZip([
			chatgptChat("good", said("good")),
			chatgptChat("bad", said("bad"), { more: { current_node: undefined } }),
		]);
		const refused = await ready(zip);
		expect(refused.state).toBe("refused");
		expect(refused.message).toMatch(/current_node.*Nothing was imported\.$/);
		expect(sessions()).toHaveLength(0);
		expect(await projects()).toHaveLength(0);
		expect(await staged()).toEqual([]);
		// and the next one is taken
		expect((await ready(two())).state).toBe("ready");
	});

	test("an empty upload is refused", async () => {
		expect((await upload(Buffer.alloc(0))).statusCode).toBe(400);
		expect((await status()).state).toBe("idle");
	});

	test("takes a file of several megabytes, under the types a browser gives a ZIP", async () => {
		// stored unpacked, so that the body is as large as the text
		const big = buildZip([
			{
				name: "conversations.json",
				data: json([chatgptChat("big", said("big", "word ".repeat(700_000)))]),
			},
		]);
		expect(big.length).toBeGreaterThan(3 * 1024 * 1024);
		for (const type of [
			"application/x-zip-compressed",
			"application/octet-stream",
		]) {
			const sent = await app.h.app.inject({
				method: "PUT",
				url: URL_,
				headers: { ...app.session.headers(), "content-type": type },
				payload: big,
			});
			expect(sent.statusCode, sent.body).toBe(200);
			expect((await until("ready", "refused")).state).toBe("ready");
		}
	});

	test("with no computer yet, a first computer can still be added and send", async () => {
		await importZip(two());
		expect(await app.get("memory.receiving.state")).toMatchObject({
			open: true,
		});
		const laptop = await app.computer("laptop");
		const folder = laptop.folder("garden");
		await folder.answer("yes");
		const sent = await folder.send("ext-1", [message("u1", "a row")]);
		expect(sent.json()).toMatchObject({ stored: 1 });
	});

	test("cancelling takes the file away", async () => {
		await ready(two());
		await app.run("memory.imports.cancel");
		expect((await status()).state).toBe("idle");
		expect(await staged()).toEqual([]);
	});

	test("the last report stays, and no words of a chat are in logs or audit", async () => {
		await importZip(
			exportZip([
				chatgptChat("c", said("c", "MARKERwords7qz"), {
					title: "MARKERtitle7qz",
				}),
			]),
		);
		expect((await status()).report).toMatchObject({ added: 1 });
		const audit = JSON.stringify(
			app.h.db.$client.prepare("select * from audit").all(),
		);
		expect(audit).toContain("memory.import.start");
		expect(audit + logs.join("\n")).not.toMatch(/MARKER/);
	});
});

describe("what was deleted", () => {
	const deletedBoth = { ...nothing, deleted: 2 };

	test.each([
		["by computer", async () => ({ by: "device", device: "import-chatgpt" })],
		[
			"with the project's conversations",
			async () => ({ by: "project", project: await chatsProject() }),
		],
		[
			"with the service's part of the project",
			async () => ({
				by: "project",
				project: await chatsProject(),
				devices: ["import-chatgpt"],
			}),
		],
		["with everything", async () => ({ by: "everything" })],
		["by age", async () => ({ by: "age", months: 1 })],
	])("%s does not come back", async (_, what) => {
		await importZip(two());
		const [first] = sessions();
		expect(first).toBeDefined();
		await remove(await what());
		expect(sessions()).toHaveLength(0);
		expect(await importZip(two())).toMatchObject({
			added: 0,
			messages: 0,
			left: deletedBoth,
		});
		expect(sessions()).toHaveLength(0);
	});

	test("with a forgotten project does not come back, and the project is not made again", async () => {
		await importZip(two());
		await app.confirm();
		await app.run("memory.projects.forget", { project: await chatsProject() });
		expect(await importZip(two())).toMatchObject({ left: deletedBoth });
		expect(await projects()).toHaveLength(0);
		// a chat that is new goes into a new one
		expect(
			await importZip(exportZip([chatgptChat("c9", said("c9"))])),
		).toMatchObject({ added: 1 });
		expect(await projects()).toHaveLength(1);
	});

	test("older than the keep time is not taken in the first place", async () => {
		await app.confirm();
		// the chats are almost four months older than the app's clock
		await app.run("memory.storage.setKeep", { keepMonths: 3 });
		expect(await importZip(two())).toMatchObject({
			added: 0,
			left: { ...nothing, old: 2 },
		});
		expect(sessions()).toHaveLength(0);
		expect(await projects()).toHaveLength(0);
	});
});

describe("while it runs", () => {
	const many = () =>
		exportZip(
			Array.from({ length: 300 }, (_, i) =>
				chatgptChat(`n${i}`, said(`n${i}`)),
			),
		);

	async function running() {
		const looked = await ready(many());
		await app.run("memory.imports.start", { id: looked.id, project: null });
		await expect.poll(() => sessions().length > 3, { interval: 1 }).toBe(true);
	}

	test("deleting everything stops it, and nothing arrives afterwards", async () => {
		await running();
		await remove({ by: "everything" });
		const end = await until("done", "stopped");
		expect(end).toMatchObject({ state: "stopped", reason: "deletion" });
		expect(sessions()).toHaveLength(0);
		expect(await staged()).toEqual([]);
	});

	test("forgetting its project stops it", async () => {
		await running();
		const project = await chatsProject();
		await app.confirm();
		await app.run("memory.projects.forget", { project });
		const end = await until("done", "stopped");
		expect(end).toMatchObject({ state: "stopped", reason: "deletion" });
		expect(sessions()).toHaveLength(0);
		expect(await projects()).toHaveLength(0);
	});

	test("deleting by age stops it", async () => {
		await running();
		await remove({ by: "age", months: 3 });
		expect(await until("done", "stopped")).toMatchObject({
			state: "stopped",
			reason: "deletion",
		});
	});

	test("blocking its project leaves the rest out, counted", async () => {
		await running();
		const project = await chatsProject();
		await app.confirm();
		await app.run("memory.projects.block", { project, blocked: true });
		const end = await until("done", "stopped");
		expect(end.state).toBe("done");
		const report = end.report as NonNullable<typeof end.report>;
		expect(report.added).toBe(sessions().length);
		expect(report.added + report.left.blocked).toBe(300);
		expect(report.left.blocked).toBeGreaterThan(0);
	});

	test("cancel stops it; a second import brings the rest", async () => {
		await running();
		await app.run("memory.imports.cancel");
		const end = await until("done", "stopped");
		expect(end).toMatchObject({ state: "stopped", reason: "cancelled" });
		const have = sessions().length;
		expect(have).toBeLessThan(300);
		expect(await importZip(many())).toMatchObject({
			added: 300 - have,
			unchanged: have,
		});
	});

	test("another upload is refused", async () => {
		await running();
		expect((await upload(two())).statusCode).toBe(409);
		await app.run("memory.imports.cancel");
		await until("stopped", "done");
	});
});

describe("in parts", () => {
	const zip = two();
	const third = Math.ceil(zip.length / 3);
	const piece = (n: number) => zip.subarray(n * third, (n + 1) * third);
	const send = (
		url: string,
		body: Buffer,
		extra: Record<string, string>,
		headers: Record<string, string> = app.session.headers(),
	) =>
		app.h.app.inject({
			method: "PUT",
			url,
			headers: {
				...headers,
				"content-type": "application/octet-stream",
				...extra,
			},
			payload: body,
		});
	const begin = () =>
		send(URL_, piece(0), { "x-neo-total": String(zip.length) });
	const part = (id: string, offset: number, body: Buffer) =>
		send(`${URL_}/${id}`, body, { "x-neo-offset": String(offset) });

	test("arrive in order and are looked through when all are there", async () => {
		const first = (await begin()).json() as { id: string; received: number };
		expect(first.received).toBe(third);
		expect((await status()).state).toBe("uploading");
		const second = await part(first.id, third, piece(1));
		expect(second.json()).toEqual({ id: first.id, received: 2 * third });
		const last = await part(first.id, 2 * third, piece(2));
		expect(last.json()).toEqual({ id: first.id, received: zip.length });
		expect(await until("ready", "refused")).toMatchObject({
			state: "ready",
			preview: { chats: 2 },
		});
		await app.run("memory.imports.start", { id: first.id, project: null });
		expect((await until("done", "stopped")).report).toMatchObject({
			added: 2,
		});
	});

	test("a part at another place is told where the upload stands", async () => {
		const { id } = (await begin()).json() as { id: string };
		for (const offset of [0, third + 1, 2 * third]) {
			const refused = await part(id, offset, piece(1));
			expect(refused.statusCode).toBe(409);
			expect(refused.json()).toMatchObject({ received: third });
		}
		expect((await part(id, third, piece(1))).statusCode).toBe(200);
	});

	test("a part sent again takes over from one whose connection went silent", async () => {
		const { id } = (await begin()).json() as { id: string };
		await app.h.app.listen({ port: 0, host: "127.0.0.1" });
		const { port } = app.h.app.server.address() as AddressInfo;
		const silent = request({
			host: "127.0.0.1",
			port,
			method: "PUT",
			path: `${URL_}/${id}`,
			headers: {
				...app.session.headers(),
				host: new URL(ORIGIN).host,
				"content-type": "application/zip",
				"content-length": String(third),
				"x-neo-offset": String(third),
			},
		});
		const closed = new Promise<void>((resolve) => {
			silent.on("error", () => resolve());
			silent.on("close", () => resolve());
			silent.on("response", (response) => response.resume());
		});
		silent.write(Buffer.alloc(third - 1, "x"));
		await expect
			.poll(async () => (await status()).percent, { timeout: 10_000 })
			.toBeGreaterThan(50);
		const again = await part(id, third, piece(1));
		expect(again.json()).toEqual({ id, received: 2 * third });
		await closed;
		expect((await part(id, 2 * third, piece(2))).statusCode).toBe(200);
		expect(await until("ready", "refused")).toMatchObject({ state: "ready" });
	});

	test("a part is refused for no upload, past the end and from anyone else", async () => {
		const { id } = (await begin()).json() as { id: string };
		expect((await part("another", third, piece(1))).statusCode).toBe(404);
		expect((await part(id, third, Buffer.alloc(zip.length))).statusCode).toBe(
			400,
		);
		const { "x-neo-csrf": _, ...rest } = app.session.headers();
		const stranger = await send(
			`${URL_}/${id}`,
			piece(1),
			{ "x-neo-offset": String(third) },
			rest as Record<string, string>,
		);
		expect(stranger.statusCode).toBe(403);
		expect((await status()).state).toBe("uploading");
		// a new file only after this one ends
		expect((await begin()).statusCode).toBe(409);
		await app.run("memory.imports.cancel");
		expect(await staged()).toEqual([]);
		expect((await part(id, third, piece(1))).statusCode).toBe(404);
		expect((await begin()).statusCode).toBe(200);
	});
});

/** Over real HTTP: a request whose body stops coming, as when a laptop's lid is closed. */
describe("a connection that stalls", () => {
	async function stall() {
		await app.h.app.listen({ port: 0, host: "127.0.0.1" });
		const { port } = app.h.app.server.address() as AddressInfo;
		const sent = request({
			host: "127.0.0.1",
			port,
			method: "PUT",
			path: URL_,
			headers: {
				...app.session.headers(),
				host: new URL(ORIGIN).host,
				"content-type": "application/zip",
				"content-length": "100000",
			},
		});
		const closed = new Promise<void>((resolve) => {
			sent.on("error", () => resolve());
			sent.on("close", () => resolve());
			sent.on("response", (response) => response.resume());
		});
		sent.write(Buffer.alloc(1000, "x"));
		await expect
			.poll(async () => (await status()).percent, { timeout: 10_000 })
			.toBe(1);
		return { closed, sent };
	}

	test("cancel ends the request and takes the file away", async () => {
		const { closed } = await stall();
		expect(await staged()).toHaveLength(1);
		await app.run("memory.imports.cancel");
		await closed;
		expect((await status()).state).toBe("idle");
		expect(await staged()).toEqual([]);
		expect((await upload(two())).statusCode).toBe(200);
	});

	test("deleting everything ends it", async () => {
		const { closed } = await stall();
		await remove({ by: "everything" });
		expect(await staged()).toEqual([]);
		await closed;
	});

	test("neod shuts down without waiting for it", async () => {
		const { closed } = await stall();
		const started = Date.now();
		await app.h.app.close();
		await closed;
		expect(Date.now() - started).toBeLessThan(5000);
		expect(await staged()).toEqual([]);
	});
});

describe("who may", () => {
	test("only the signed-in owner of the panel uploads", async () => {
		const zip = two();
		const { cookie, "x-neo-csrf": _, ...rest } = app.session.headers();
		const laptop = await app.computer("laptop");
		const tokens = createTokenService(app.h.db, () => app.h.clock.now);
		const api = tokens.create({
			name: "agent",
			kind: "mcp",
			ceiling: "read",
			allowShell: false,
			lifetime: "none",
		} as never);
		for (const [what, headers, code] of [
			["no session", rest, 401],
			["no CSRF token", { ...rest, cookie: cookie as string }, 403],
			[
				"a computer's token",
				{ ...rest, authorization: `Bearer ${laptop.token}` },
				401,
			],
			["an API token", { ...rest, authorization: `Bearer ${api.token}` }, 401],
			[
				"another origin",
				{ ...app.session.headers(), origin: "https://example.com" },
				403,
			],
		] as const) {
			expect((await upload(zip, headers)).statusCode, what).toBe(code);
		}
		expect((await status()).state).toBe("idle");
		expect(await staged()).toEqual([]);
	});

	test("a restart leaves no uploaded file", async () => {
		await ready(two());
		expect(await staged()).not.toEqual([]);
		await app.h.close();
		app = await startMemoryApp(join(dir, "memory"), { logs });
		expect(existsSync(memoryDirs(join(dir, "memory")).import)).toBe(false);
	});

	test("a computer sees an imported chat only when the owner gave it the project", async () => {
		const laptop = await app.computer("laptop");
		const folder = laptop.folder("garden");
		await folder.answer("yes");
		await folder.send("ext-1", [message("u1", "from the computer")]);
		const garden = (await projects())[0]?.id as string;
		await importZip(
			exportZip([chatgptChat("c", said("c", "the zanzibar question"))]),
			garden,
		);
		const call = async () => {
			const res = await app.h.app.inject({
				method: "POST",
				url: "/api/memory/device/mcp",
				remoteAddress: "127.0.0.1",
				headers: {
					"x-neo-listener": "internal",
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					authorization: `Bearer ${laptop.token}`,
				},
				payload: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "memory_search", arguments: { query: "zanzibar" } },
				}),
			});
			expect(res.statusCode).toBe(200);
			return res.body;
		};
		await expect
			.poll(async () => {
				const found = await app.run<{ conversations: unknown[] }>(
					"memory.search",
					{ q: "zanzibar" },
				);
				return found.conversations.length;
			})
			.toBe(2);
		expect(await call()).not.toContain("zanzibar question");
		await app.confirm();
		await app.run("memory.computers.setGrants", {
			device: laptop.device,
			projects: [garden],
		});
		expect(await call()).toContain("zanzibar question");
	});
});
