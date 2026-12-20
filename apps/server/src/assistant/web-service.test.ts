import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";
import {
	type AppHarness,
	createAppHarness,
	type Session,
	until,
} from "../../test/assistant-app.js";
import { audit } from "../db/schema.js";
import type { ToolDef } from "./registry.js";

// The owner's side of web access through the real server (web access spec 4.1, 4.3): the card's three answers, the conversation's
// grant on the chat, its revoke, and the audit rows with their actors.

let h: AppHarness;
let owner: Session;
afterEach(async () => {
	await h?.close();
});

const say = (text: string) => ({ content: [{ type: "text" as const, text }] });
const ask = (reason = "look it up") => ({
	content: [
		{ type: "tool_use" as const, name: "web_access", input: { reason } },
	],
});
const poke: ToolDef<{ machine?: string }> = {
	name: "poke",
	description: "A control call.",
	risk: "control",
	input: z.object({ machine: z.string().optional() }),
	machine: (input) => input.machine,
	async execute() {
		return { text: "poked" };
	},
};

async function start() {
	h = await createAppHarness({ tools: [poke] as unknown as ToolDef<never>[] });
	owner = await h.login();
}

async function openApproval() {
	await until(
		() => h.assistant.service.approvals.pending().length === 1,
		5000,
		"an approval",
	);
	const [pending] = h.assistant.service.approvals.pending();
	if (!pending) throw new Error("no approval");
	return pending;
}

const answer = (
	pending: { chatId: string; approvalId: string },
	decision: "allow" | "deny",
	grantWeb?: boolean,
) =>
	owner.mutate("assistant.approve", {
		chatId: pending.chatId,
		approvalId: pending.approvalId,
		decision,
		...(grantWeb !== undefined && { grantWeb }),
	});

const auditRows = () =>
	h.db
		.select()
		.from(audit)
		.all()
		.filter((row) => row.action.startsWith("assistant."));
const webGranted = async (chat: string) =>
	(await owner.chat(chat)).chat.webGranted;
const serverTools = (index: number) =>
	((h.fake.requests()[index]?.body.tools ?? []) as { type?: string }[]).filter(
		(tool) => /^web_(search|fetch)_/.test(String(tool.type)),
	);

describe("the approval card of web_access", () => {
	test("the card carries the class and the exact input, with the reason and the planned queries", async () => {
		await start();
		h.fake.script([
			{
				content: [
					{
						type: "tool_use",
						name: "web_access",
						input: {
							reason: "a release note",
							queries: ["nginx 1.27 changes"],
						},
					},
				],
			},
			say("done"),
		]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "what changed?" });
		const pending = await openApproval();
		expect(pending).toMatchObject({
			tool: "web_access",
			risk: "web",
			input: { reason: "a release note", queries: ["nginx 1.27 changes"] },
		});
		expect(pending.machine).toBeUndefined();
		await answer(pending, "allow");
		await sent;
	});

	test("Allow for this conversation: stored on the chat, audited, and the next run asks nothing", async () => {
		await start();
		h.fake.script([ask(), say("one"), say("two")]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "first" });
		const pending = await openApproval();
		expect(await webGranted(chat)).toBe(false);
		await answer(pending, "allow", true);
		await sent;
		expect(await webGranted(chat)).toBe(true);
		expect(auditRows().map((r) => r.action)).toContain(
			"assistant.web.grant conversation",
		);
		const row = auditRows().find(
			(r) => r.action === "assistant.web.grant conversation",
		);
		expect(row).toMatchObject({ target: chat });
		expect(row?.actor).not.toBe("assistant");
		// The conversation's grant is in force for the next run: no card, the tools from the first request.
		const before = h.fake.requests().length;
		await owner.send(chat, { text: "second" });
		expect(h.assistant.service.approvals.pending()).toHaveLength(0);
		expect(serverTools(before).length).toBe(2);
	});

	test("Allow once: audited as once, nothing stored on the chat, and the run after it has no tools", async () => {
		await start();
		h.fake.script([ask(), say("one"), say("two")]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "first" });
		const pending = await openApproval();
		await answer(pending, "allow");
		await sent;
		expect(await webGranted(chat)).toBe(false);
		expect(auditRows().map((r) => r.action)).toContain(
			"assistant.web.grant once",
		);
		expect(auditRows().map((r) => r.action)).not.toContain(
			"assistant.web.grant conversation",
		);
		expect(serverTools(1).length).toBe(2);
		const before = h.fake.requests().length;
		await owner.send(chat, { text: "second" });
		expect(serverTools(before)).toEqual([]);
	});

	test("Deny: no grant row, the call is audited as denied, nothing is stored on the chat", async () => {
		await start();
		h.fake.script([ask(), say("no web then")]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		const pending = await openApproval();
		await answer(pending, "deny");
		await sent;
		expect(await webGranted(chat)).toBe(false);
		const actions = auditRows().map((r) => r.action);
		expect(actions).toContain("assistant.deny web_access");
		expect(actions).toContain("assistant.tool.denied web_access");
		expect(actions.some((a) => a.startsWith("assistant.web.grant"))).toBe(
			false,
		);
		expect(serverTools(1)).toEqual([]);
	});

	test("the owner's switch to Ask and back to Normal while the run waits on another card ends the run's 'Allow once' (service.setLevel tells the run)", async () => {
		await start();
		h.fake.script([
			ask(),
			{
				content: [
					{ type: "tool_use", name: "poke", input: { machine: "vm1" } },
				],
			},
			say("done"),
		]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		await answer(await openApproval(), "allow");
		// The run now waits on the card of `poke`: no request and no `web_access` call reads the level meanwhile.
		await until(
			() =>
				h.assistant.service.approvals
					.pending()
					.some((pending) => pending.tool === "poke"),
			5000,
			"the card of poke",
		);
		expect(serverTools(1).length).toBe(2);
		expect(
			(
				await owner.mutate("assistant.chats.setLevel", {
					id: chat,
					level: "ask",
				})
			).status,
		).toBe(200);
		expect(
			(
				await owner.mutate("assistant.chats.setLevel", {
					id: chat,
					level: "normal",
				})
			).status,
		).toBe(200);
		const card = h.assistant.service.approvals
			.pending()
			.find((pending) => pending.tool === "poke");
		if (!card) throw new Error("no poke card");
		await answer(card, "allow");
		await sent;
		expect(serverTools(2)).toEqual([]);
	});

	test("Allow for this conversation is refused for a call that is not web access, with Deny, and in Ask", async () => {
		await start();
		h.fake.script([
			{
				content: [
					{ type: "tool_use", name: "poke", input: { machine: "vm1" } },
				],
			},
			say("done"),
		]);
		const control = await owner.createChat({ level: "normal" });
		const sentControl = owner.send(control, { text: "go" });
		const pendingControl = await openApproval();
		expect((await answer(pendingControl, "allow", true)).status).toBe(400);
		await answer(pendingControl, "allow");
		await sentControl;

		h.fake.script([ask(), say("done")]);
		const asking = await owner.createChat({ level: "ask" });
		const sentAsk = owner.send(asking, { text: "go" });
		const pendingAsk = await openApproval();
		expect((await answer(pendingAsk, "allow", true)).status).toBe(400);
		expect((await answer(pendingAsk, "deny", true)).status).toBe(400);
		await answer(pendingAsk, "deny");
		await sentAsk;
		expect(await webGranted(asking)).toBe(false);
		expect(await webGranted(control)).toBe(false);
	});
});

describe("revoking the conversation's grant", () => {
	test("takes it off the chat, is audited, tells the page, and the next run asks again", async () => {
		await start();
		h.fake.script([ask(), say("one"), ask(), say("two")]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "first" });
		await answer(await openApproval(), "allow", true);
		await sent;
		expect(await webGranted(chat)).toBe(true);
		const events: unknown[] = [];
		const off = h.assistant.service.watch((event) => events.push(event));
		await owner.mutate("assistant.grants.revokeWeb", { chatId: chat });
		off();
		expect(await webGranted(chat)).toBe(false);
		expect(
			events.some(
				(event) =>
					(event as { type?: string; chat?: { webGranted?: boolean } }).type ===
						"chat" &&
					(event as { chat: { webGranted: boolean } }).chat.webGranted ===
						false,
			),
		).toBe(true);
		const row = auditRows().find((r) => r.action === "assistant.web.revoke");
		expect(row).toMatchObject({ target: chat });
		expect(row?.actor).not.toBe("assistant");
		const second = owner.send(chat, { text: "second" });
		const pending = await openApproval();
		expect(pending.tool).toBe("web_access");
		await answer(pending, "deny");
		await second;
	});

	test("an unknown chat is refused", async () => {
		await start();
		expect(
			(await owner.mutate("assistant.grants.revokeWeb", { chatId: "nope" }))
				.status,
		).toBe(404);
	});
});

describe("the audit of what the web tools did", () => {
	test("each search and fetch is a row of the actor assistant with the query or address, never the page", async () => {
		await start();
		h.fake.script([
			{
				content: [
					{
						type: "server_tool_use",
						name: "web_search",
						input: { query: "debian 13 release notes" },
					},
					{
						type: "web_search_tool_result",
						results: [{ url: "https://www.debian.org/", title: "Debian" }],
					},
					{
						type: "server_tool_use",
						name: "web_fetch",
						input: { url: "https://www.debian.org/releases/trixie/" },
					},
					{
						type: "web_fetch_tool_result",
						url: "https://www.debian.org/releases/trixie/",
						text: "PAGE-BODY-SECRET-MARKER",
					},
					{ type: "text", text: "summary" },
				],
			},
		]);
		const chat = await owner.createChat({ level: "auto" });
		await owner.send(chat, { text: "go" });
		const rows = auditRows().filter((r) =>
			r.action.startsWith("assistant.web."),
		);
		expect(rows.map((r) => [r.action, r.target, r.actor])).toEqual([
			["assistant.web.search debian 13 release notes", chat, "assistant"],
			[
				"assistant.web.fetch https://www.debian.org/releases/trixie/",
				chat,
				"assistant",
			],
		]);
		expect(JSON.stringify(rows)).not.toContain("PAGE-BODY-SECRET-MARKER");
	});
});
