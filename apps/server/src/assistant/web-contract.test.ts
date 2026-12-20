import {
	AssistantApproval,
	AssistantDataPart,
	AssistantErrorPart,
	AssistantWatchEvent,
	StoredToolOutcome,
} from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { testPng } from "../../../../tests/support/png.js";
import {
	type AppHarness,
	createAppHarness,
	type Session,
	until,
} from "../../test/assistant-app.js";
import { appRouter } from "../routers/index.js";
import type { ToolDef } from "./registry.js";

// What the page reads from the server (R5, "Web contract" of INT2-report.md): the approval card's data (exact input, machine), what a
// stored run says of each call, the steps and the machine of a run after a reload, the events for a deleted chat, an export that does
// not count as seeing, the attention item's link, and the error body of a refused send. Driven through the real server against the fake
// Anthropic, the way the page drives it.

let h: AppHarness;
let owner: Session;
const logs: string[] = [];
afterEach(async () => {
	await h?.close();
	logs.length = 0;
});

const say = (text: string) => ({ content: [{ type: "text" as const, text }] });
const call = (name: string, input: Record<string, unknown> = {}) => ({
	content: [{ type: "tool_use" as const, name, input }],
});
const SECRET = "hunter2-typed-into-a-guest-form";
const LONG = `${SECRET} ${"x".repeat(400)}`;
const PNG = testPng(40, 30, 9);

/** A control call on the active machine, like `computer`: the input names none. */
const act: ToolDef<{ action: string; text?: string }> = {
	name: "act",
	description: "Acts on the active machine.",
	risk: "control",
	input: z.object({ action: z.string(), text: z.string().optional() }),
	machine: (_input, run) => run.active,
	async execute() {
		return { text: "acted" };
	},
};
const machineUse: ToolDef<{ name: string }> = {
	name: "machine_use",
	description: "Chooses the machine.",
	risk: "safe",
	input: z.object({ name: z.string() }),
	async execute(input, ctx) {
		ctx.machines.setActive(input.name);
		return { text: `using ${input.name}` };
	},
};
const shell: ToolDef<{ command: string }> = {
	name: "sh",
	description: "A shell.",
	risk: "shell",
	input: z.object({ command: z.string() }),
	async execute() {
		return { text: "ran" };
	},
};
const shoot: ToolDef<{ machine: string }> = {
	name: "shoot",
	description: "Takes a screenshot and clicks.",
	risk: "read",
	input: z.object({ machine: z.string() }),
	async execute(input, ctx) {
		const { id } = await ctx.shots.save(PNG, {
			machine: input.machine,
			stepNo: 1,
		});
		ctx.emit({
			type: "data-console-action",
			data: {
				machine: input.machine,
				kind: "left_click",
				x: 12,
				y: 34,
				label: "Click OK",
				at: 1,
			},
		});
		return { text: "clicked", shotIds: [id] };
	},
};

async function start(options: Parameters<typeof createAppHarness>[0] = {}) {
	h = await createAppHarness({
		tools: [act, machineUse, shell, shoot] as unknown as ToolDef<never>[],
		logs,
		...options,
	});
	owner = await h.login();
}

const pendingApproval = async () => {
	await until(
		() => h.assistant.service.approvals.pending().length === 1,
		5000,
		"an approval",
	);
	const [pending] = h.assistant.service.approvals.pending();
	if (!pending) throw new Error("no approval");
	return pending;
};
const answer = (
	pending: { chatId: string; approvalId: string },
	decision: "allow" | "deny",
) =>
	owner.mutate("assistant.approve", {
		chatId: pending.chatId,
		approvalId: pending.approvalId,
		decision,
	});
const detail = async (chat: string) => {
	const res = await owner.query("assistant.chats.get", { id: chat });
	return res.body.result.data as {
		chat: { id: string; needsYou: boolean; state: string };
		messages: Array<{
			role: string;
			status: string;
			content: Array<Record<string, unknown> & { type: string }>;
		}>;
		approvals: Array<Record<string, unknown>>;
		machine: string | null;
	};
};
const parts = (messages: Awaited<ReturnType<typeof detail>>["messages"]) =>
	messages.flatMap((message) => message.content);
const events = <T extends AssistantWatchEvent["type"]>(type: T) =>
	h.events.filter((event) => event.type === type) as Extract<
		AssistantWatchEvent,
		{ type: T }
	>[];

describe("the approval card's data (C1, I2)", () => {
	test("the event carries the exact input and the machine of a call that names none", async () => {
		await start();
		h.fake.script([
			call("machine_use", { name: "web01" }),
			call("act", { action: "type", text: LONG }),
			say("done"),
		]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		const pending = await pendingApproval();
		const [event] = events("approval");
		expect(event).toMatchObject({
			type: "approval",
			chatId: chat,
			approvalId: pending.approvalId,
			tool: "act",
			risk: "control",
			machine: "web01",
			input: { action: "type", text: LONG },
		});
		// the one-line summary stays cut; the input is whole
		expect(event?.summary.length).toBeLessThan(260);
		expect(event?.summary).not.toContain(LONG);
		await answer(pending, "allow");
		await sent;
	});

	test("a shell call's event carries the exact command and no machine", async () => {
		await start();
		h.fake.script([call("sh", { command: `echo ${LONG}` }), say("done")]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		const pending = await pendingApproval();
		const [event] = events("approval");
		expect(event).toMatchObject({
			tool: "sh",
			risk: "shell",
			input: { command: `echo ${LONG}` },
		});
		expect(event && "machine" in event).toBe(false);
		await answer(pending, "deny");
		await sent;
	});

	test("a page that connects while the call waits gets the whole card, and chats.get gives the same for a reload", async () => {
		await start();
		h.fake.script([
			call("machine_use", { name: "web01" }),
			call("act", { action: "left_click" }),
			say("done"),
		]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		const pending = await pendingApproval();
		const late: AssistantWatchEvent[] = [];
		const off = h.assistant.service.watch((event) => late.push(event));
		off();
		expect(late.map((event) => event.type)).toEqual([
			"slot",
			"machine",
			"approval",
		]);
		expect(late[2]).toMatchObject({
			approvalId: pending.approvalId,
			machine: "web01",
			input: { action: "left_click" },
		});
		const read = await detail(chat);
		expect(read.approvals).toEqual([
			expect.objectContaining({
				chatId: chat,
				approvalId: pending.approvalId,
				tool: "act",
				risk: "control",
				machine: "web01",
				input: { action: "left_click" },
			}),
		]);
		expect(read.machine).toBe("web01");
		// the call that waits is not in the stored thread: the card is hung on the approval, not on a part
		expect(parts(read.messages).some((part) => part.type === "tool-act")).toBe(
			false,
		);
		await answer(pending, "allow");
		await sent;
		const after = await detail(chat);
		expect(after.approvals).toEqual([]);
		expect(after.machine).toBeNull();
	});

	test("another chat sees no approvals of this chat", async () => {
		await start();
		h.fake.script([call("sh", { command: "df" }), say("done")]);
		const chat = await owner.createChat({ level: "normal" });
		const other = await owner.createChat();
		const sent = owner.send(chat, { text: "go" });
		const pending = await pendingApproval();
		expect((await detail(other)).approvals).toEqual([]);
		await answer(pending, "allow");
		await sent;
	});

	test("the data goes to a signed-in owner only", async () => {
		await start();
		h.fake.script([call("sh", { command: `echo ${SECRET}` }), say("done")]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		const pending = await pendingApproval();
		// chats.get without a session: refused, and the body has none of it
		const bare = await h.app.inject({
			url: `/trpc/assistant.chats.get?input=${encodeURIComponent(JSON.stringify({ id: chat }))}`,
		});
		expect(bare.statusCode).toBe(401);
		expect(bare.body).not.toContain(SECRET);
		// the watch without a session: refused before it yields anything
		const signedOut = appRouter.createCaller({
			session: null,
			services: {},
			deps: { auth: { isActive: () => false } },
			csrf: { valid: () => false },
		} as never);
		await expect(
			signedOut.assistant
				.watch()
				.then((stream) => stream[Symbol.asyncIterator]().next()),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		// no other place holds the input: not the audit rows, not the server log
		await answer(pending, "allow");
		await sent;
		const rows = JSON.stringify(
			h.db.$client.prepare("select * from audit").all(),
		);
		expect(rows).not.toContain(SECRET);
		expect(logs.join("\n")).not.toContain(SECRET);
	});

	test("the data part of the stream tells pending, then the answer", async () => {
		await start();
		h.fake.script([
			call("sh", { command: "df" }),
			call("sh", { command: "du" }),
			say("done"),
		]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		const first = await pendingApproval();
		await answer(first, "allow");
		await until(
			() =>
				h.assistant.service.approvals
					.pending()
					.some((item) => item.approvalId !== first.approvalId),
			5000,
			"the second approval",
		);
		const second = await pendingApproval();
		await answer(second, "deny");
		const res = await sent;
		const states = res.chunks
			.filter((chunk) => chunk.type === "data-approval")
			.map(
				(chunk) =>
					(chunk.data as { approvalId: string; state: string }).state +
					((chunk.data as { approvalId: string }).approvalId ===
					first.approvalId
						? ":1"
						: ":2"),
			);
		expect(states).toEqual(["pending:1", "allowed:1", "pending:2", "denied:2"]);
		// each part carries the approval id as its part id, so a later one replaces the earlier one
		expect(
			res.chunks
				.filter((chunk) => chunk.type === "data-approval")
				.every((chunk) => typeof chunk.id === "string"),
		).toBe(true);
	});
});

describe("what a stored run says of each call (C1)", () => {
	test("a denied call is stored as denied with its exact input, after a reload too", async () => {
		await start();
		h.fake.script([call("sh", { command: `echo ${SECRET}` }), say("ok")]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		await answer(await pendingApproval(), "deny");
		await sent;
		const part = parts((await detail(chat)).messages).find(
			(p) => p.type === "tool-sh",
		);
		expect(part).toMatchObject({
			state: "output-available",
			outcome: "denied",
			input: { command: `echo ${SECRET}` },
			output: { denied: true },
		});
	});

	test("a call that Stop ended while it waited is stored as stopped", async () => {
		await start();
		h.fake.script([call("sh", { command: "df" }), say("never")]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		await pendingApproval();
		await owner.mutate("assistant.stop", { chatId: chat });
		const res = await sent;
		const part = parts((await detail(chat)).messages).find(
			(p) => p.type === "tool-sh",
		);
		expect(part).toMatchObject({
			outcome: "stopped",
			input: { command: "df" },
			output: { stopped: true },
		});
		expect(
			res.chunks.filter((chunk) => chunk.type === "data-approval").at(-1),
		).toMatchObject({ data: { state: "ended" } });
		expect((await detail(chat)).approvals).toEqual([]);
	});

	test("every other tab is told when a card closes: allowed, denied, or ended by Stop", async () => {
		await start();
		h.fake.script([
			call("sh", { command: "df" }),
			call("sh", { command: "du" }),
			say("never"),
		]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		const first = await pendingApproval();
		await answer(first, "allow");
		await until(
			() =>
				h.assistant.service.approvals
					.pending()
					.some((item) => item.approvalId !== first.approvalId),
			5000,
			"the second card",
		);
		await owner.mutate("assistant.stop", { chatId: chat });
		await sent;
		const closed = h.events.filter((event) => event.type === "approval-closed");
		expect(closed.map((event) => event.answer)).toEqual(["allow", "ended"]);
		expect(closed[0]).toMatchObject({
			chatId: chat,
			approvalId: first.approvalId,
		});
	});

	test("a call that was allowed says ran", async () => {
		await start();
		h.fake.script([call("sh", { command: "df" }), say("ok")]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		await answer(await pendingApproval(), "allow");
		await sent;
		expect(
			parts((await detail(chat)).messages).find((p) => p.type === "tool-sh"),
		).toMatchObject({ outcome: "ran", input: { command: "df" } });
	});
});

describe("steps and the machine of a run after a reload (I1)", () => {
	test("the step part is stored with the step, the same one the stream had", async () => {
		await start();
		h.fake.script([call("shoot", { machine: "vm1" }), say("done")]);
		const chat = await owner.createChat({ level: "auto" });
		const res = await owner.send(chat, { text: "go" });
		const streamed = res.chunks.filter((chunk) => chunk.type === "data-step");
		expect(streamed).toHaveLength(1);
		const stored = parts((await detail(chat)).messages).filter(
			(p) => p.type === "data-step",
		);
		expect(stored).toHaveLength(1);
		expect(stored[0]).toMatchObject({
			type: "data-step",
			data: {
				stepNo: 1,
				machine: "vm1",
				shotId: expect.any(String),
				x: 12,
				y: 34,
				label: "Click OK",
			},
		});
		expect(stored[0]?.data).toEqual(streamed[0]?.data);
	});

	test("a step without a screenshot or an action stores no step part", async () => {
		await start();
		h.fake.script([call("sh", { command: "df" }), say("done")]);
		const chat = await owner.createChat({ level: "auto" });
		await owner.send(chat, { text: "go" });
		expect(
			parts((await detail(chat)).messages).some((p) => p.type === "data-step"),
		).toBe(false);
	});

	test("the watch tells the machine of the run, and that it left when the run ends", async () => {
		await start();
		h.fake.script([call("machine_use", { name: "web01" }), say("done")]);
		const chat = await owner.createChat({ level: "auto" });
		await owner.send(chat, { text: "go" });
		await until(() => events("machine").length === 2, 5000, "machine events");
		expect(events("machine")).toEqual([
			{ type: "machine", chatId: chat, machine: "web01" },
			{ type: "machine", chatId: chat, machine: null },
		]);
	});
});

describe("the shared schemas describe what the server sends", () => {
	test("every watch event, every data part of the stream and the stored parts parse", async () => {
		await start();
		h.fake.script([
			call("machine_use", { name: "web01" }),
			call("act", { action: "left_click" }),
			call("shoot", { machine: "web01" }),
			call("sh", { command: "df" }),
			{ content: [{ type: "text", text: "cut" }], stopReason: "max_tokens" },
		]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		await answer(await pendingApproval(), "allow");
		await until(
			() => h.assistant.service.approvals.pending().length === 1,
			5000,
			"the shell card",
		);
		await answer(await pendingApproval(), "deny");
		const res = await sent;
		await owner.mutate("assistant.chats.remove", { id: chat });
		for (const event of h.events)
			expect(
				AssistantWatchEvent.safeParse(event).success,
				JSON.stringify(event),
			).toBe(true);
		const dataParts = res.chunks.filter((chunk) =>
			chunk.type.startsWith("data-"),
		);
		expect(dataParts.length).toBeGreaterThan(0);
		for (const part of dataParts)
			expect(
				AssistantDataPart.safeParse(part).success,
				JSON.stringify(part),
			).toBe(true);
	});

	test("the stored failure part and the stored tool outcomes parse", async () => {
		await start();
		h.fake.script([
			call("sh", { command: "df" }),
			{ content: [{ type: "text", text: "cut" }], stopReason: "max_tokens" },
		]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		await answer(await pendingApproval(), "deny");
		await sent;
		const stored = parts((await detail(chat)).messages);
		const error = stored.find((part) => part.type === "error");
		expect(AssistantErrorPart.safeParse(error).success).toBe(true);
		for (const part of stored.filter((p) => p.type.startsWith("tool-")))
			expect(StoredToolOutcome.safeParse(part.outcome).success).toBe(true);
		const read = await detail(chat);
		for (const approval of read.approvals) AssistantApproval.parse(approval);
	});
});

describe("chats that are created and removed (I5)", () => {
	test("a new chat is a chat event, a removed chat is a chat-removed event, and nothing is told for a refusal", async () => {
		await start();
		const chat = await owner.createChat();
		expect(events("chat").map((event) => event.chat.id)).toContain(chat);
		const before = h.events.length;
		await owner.mutate("assistant.chats.remove", { id: chat });
		expect(h.events.slice(before)).toEqual([
			{ type: "chat-removed", chatId: chat },
		]);
		// a chat that holds the slot is refused and says nothing
		const gate = h.fake.holdNext();
		h.fake.script([say("slow")]);
		const busy = await owner.createChat();
		const sent = owner.send(busy, { text: "go" });
		await until(() => h.assistant.service.slot.holds(busy));
		const mark = h.events.length;
		const refused = await owner.mutate("assistant.chats.remove", { id: busy });
		expect(refused.status).toBe(409);
		expect(
			h.events.slice(mark).filter((event) => event.type === "chat-removed"),
		).toEqual([]);
		gate.release();
		await sent;
	});
});

describe("export does not count as seeing (I4)", () => {
	test("chats.export reads the thread and leaves the needs-you mark, the badge and the Home items alone", async () => {
		await start();
		h.fake.script([
			{ content: [{ type: "text", text: "a" }], stopReason: "max_tokens" },
			{ content: [{ type: "text", text: "b" }], stopReason: "max_tokens" },
		]);
		const one = await owner.createChat();
		const two = await owner.createChat();
		await owner.send(one, { text: "x" });
		await owner.send(two, { text: "y" });
		const badge = async () =>
			(
				(await owner.query("assistant.chats.list")).body.result.data as Array<{
					needsYou: boolean;
				}>
			).filter((chat) => chat.needsYou).length;
		const items = async () =>
			(
				(await owner.query("attention.list")).body.result.data as Array<{
					id: string;
				}>
			).filter((item) => item.id.startsWith("assistant-needs-you:")).length;
		expect(await badge()).toBe(2);
		expect(await items()).toBe(2);
		for (const id of [one, two]) {
			const res = await owner.query("assistant.chats.export", { id });
			expect(res.status).toBe(200);
			const data = res.body.result.data as {
				chat: { id: string };
				messages: unknown[];
			};
			expect(data.chat.id).toBe(id);
			expect(data.messages.length).toBeGreaterThan(0);
		}
		expect(await badge()).toBe(2);
		expect(await items()).toBe(2);
		// opening a chat is seeing it
		await detail(one);
		expect(await badge()).toBe(1);
		expect(await items()).toBe(1);
	});

	test("export needs a session and a chat that exists", async () => {
		await start();
		const chat = await owner.createChat();
		const bare = await h.app.inject({
			url: `/trpc/assistant.chats.export?input=${encodeURIComponent(JSON.stringify({ id: chat }))}`,
		});
		expect(bare.statusCode).toBe(401);
		expect(
			(await owner.query("assistant.chats.export", { id: "nope" })).status,
		).toBe(404);
	});

	test("export tells no watcher that the chat changed", async () => {
		await start();
		h.fake.script([
			{ content: [{ type: "text", text: "a" }], stopReason: "max_tokens" },
		]);
		const chat = await owner.createChat();
		await owner.send(chat, { text: "x" });
		const mark = h.events.length;
		await owner.query("assistant.chats.export", { id: chat });
		expect(h.events.length).toBe(mark);
	});
});

describe("the attention item (M3)", () => {
	test("it links to the chat, for a waiting approval and for a failed run", async () => {
		await start();
		h.fake.script([
			call("sh", { command: "df" }),
			{ content: [{ type: "text", text: "cut" }], stopReason: "max_tokens" },
		]);
		const chat = await owner.createChat({ level: "normal" });
		const items = async () =>
			(
				(await owner.query("attention.list")).body.result.data as Array<{
					id: string;
					href: string;
					detail: string;
				}>
			).filter((item) => item.id.startsWith("assistant-needs-you:"));
		const sent = owner.send(chat, { text: "go" });
		const pending = await pendingApproval();
		expect(await items()).toEqual([
			expect.objectContaining({
				id: `assistant-needs-you:${chat}`,
				href: `/assistant/${chat}`,
			}),
		]);
		await answer(pending, "allow");
		await sent;
		const failed = await items();
		expect(failed[0]).toMatchObject({
			href: `/assistant/${chat}`,
			detail: "A run failed.",
		});
	});

	test("the service tells its listeners when an attention item appears or goes", async () => {
		await start();
		h.fake.script([
			call("sh", { command: "df" }),
			{ content: [{ type: "text", text: "cut" }], stopReason: "max_tokens" },
		]);
		let told = 0;
		const off = h.assistant.service.onAttentionChange(() => {
			told += 1;
		});
		const chat = await owner.createChat({ level: "normal" });
		const afterCreate = told;
		const sent = owner.send(chat, { text: "go" });
		const pending = await pendingApproval();
		const afterAsk = told;
		expect(afterAsk).toBeGreaterThan(afterCreate);
		await answer(pending, "allow");
		await sent;
		// The failed run leaves an item; the owner seeing the chat takes it away; so does removing a chat that has one.
		expect(told).toBeGreaterThan(afterAsk);
		const afterRun = told;
		await owner.chat(chat);
		expect(told).toBeGreaterThan(afterRun);
		const other = await owner.createChat();
		h.fake.script([
			{ content: [{ type: "text", text: "cut" }], stopReason: "max_tokens" },
		]);
		await owner.send(other, { text: "again" });
		const beforeRemove = told;
		await owner.mutate("assistant.chats.remove", { id: other });
		expect(told).toBeGreaterThan(beforeRemove);
		off();
		const stopped = told;
		await owner.createChat();
		expect(told).toBe(stopped);
	});
});

describe("the attention watch is woken only by a change of the items (R8 m1)", () => {
	test("steps and cost updates of a run do not wake it; the answer that needs the owner does, once", async () => {
		await start();
		h.fake.script([
			call("machine_use", { name: "a" }),
			call("machine_use", { name: "b" }),
			call("machine_use", { name: "c" }),
			// A failed run always needs the owner (a finished one does not when the sending tab watched it end).
			{ content: [{ type: "text", text: "cut" }], stopReason: "max_tokens" },
		]);
		let told = 0;
		const off = h.assistant.service.onAttentionChange(() => {
			told += 1;
		});
		const chat = await owner.createChat();
		expect(told).toBe(0);
		await owner.send(chat, { text: "go" });
		// Every step and every cost update published the chat (the page draws them); none of them changed an attention item.
		const chatEvents = events("chat").filter((e) => e.chat.id === chat);
		expect(chatEvents.length).toBeGreaterThan(6);
		// The one change: the chat now has an answer for the owner.
		expect(told).toBe(1);
		expect(h.assistant.service.attention()).toHaveLength(1);
		// Seeing the chat removes the item: one more.
		await owner.chat(chat);
		expect(told).toBe(2);
		off();
	});

	test("an approval opening wakes it, and its answer too", async () => {
		await start();
		h.fake.script([call("sh", { command: "df" }), say("done")]);
		let told = 0;
		const off = h.assistant.service.onAttentionChange(() => {
			told += 1;
		});
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		const pending = await pendingApproval();
		expect(told).toBe(1);
		await answer(pending, "allow");
		await sent;
		// The card closed (the item went, or turned into the answer item), and the run ended: the watch saw the change.
		expect(told).toBeGreaterThan(1);
		off();
	});

	test("a listener that is added later starts from the items as they are", async () => {
		await start();
		h.fake.script([
			{ content: [{ type: "text", text: "cut" }], stopReason: "max_tokens" },
		]);
		const chat = await owner.createChat();
		await owner.send(chat, { text: "go" });
		expect(h.assistant.service.attention()).toHaveLength(1);
		let told = 0;
		const off = h.assistant.service.onAttentionChange(() => {
			told += 1;
		});
		// A republished chat with the same items does not wake the new listener.
		await owner.createChat();
		expect(told).toBe(0);
		await owner.chat(chat);
		expect(told).toBe(1);
		off();
	});
});

describe("a refused send answers a readable error (I3)", () => {
	const errorOf = (res: { text: string }) =>
		(JSON.parse(res.text) as { error: { code: string; message: string } })
			.error;

	test("no key: 412 no_key", async () => {
		await start({ apiKey: null });
		const chat = await owner.createChat();
		const res = await owner.send(chat, { text: "hi" });
		expect(res.status).toBe(412);
		expect(errorOf(res)).toEqual({
			code: "no_key",
			message:
				"No Anthropic API key is set. Add one in the Assistant settings.",
		});
	});

	test("a busy slot: 409 slot_busy for another chat, chat_busy for the same chat", async () => {
		await start();
		const gate = h.fake.holdNext();
		h.fake.script([say("slow")]);
		const a = await owner.createChat();
		const b = await owner.createChat();
		const sent = owner.send(a, { text: "go" });
		await until(() => h.assistant.service.slot.holds(a));
		const other = await owner.send(b, { text: "me too" });
		expect([other.status, errorOf(other).code]).toEqual([409, "slot_busy"]);
		const same = await owner.send(a, { text: "again" });
		expect([same.status, errorOf(same).code]).toEqual([409, "chat_busy"]);
		gate.release();
		await sent;
	});

	test("a file that is not waiting for this message: 400 bad_attachment", async () => {
		await start();
		const chat = await owner.createChat();
		const res = await owner.send(chat, { text: "x", attachments: ["nope"] });
		expect(res.status).toBe(400);
		expect(errorOf(res)).toEqual({
			code: "bad_attachment",
			message: "That file is not waiting for this message.",
		});
	});

	test("a body that is not valid: 400 invalid; a message to answer again that is not the owner's: 400 invalid", async () => {
		await start();
		const chat = await owner.createChat();
		for (const body of [{}, { text: "" }]) {
			const res = await owner.send(chat, body);
			expect([res.status, errorOf(res).code]).toEqual([400, "invalid"]);
		}
		h.fake.script([say("ok")]);
		await owner.send(chat, { text: "hello" });
		const read = await owner.chat(chat);
		const assistant = read.messages.find((m) => m.role === "assistant");
		const again = await owner.send(chat, {
			parentId: (assistant as unknown as { id: string }).id,
		});
		expect([again.status, errorOf(again).code]).toEqual([400, "invalid"]);
	});

	test("an unknown chat or message: 404 not_found", async () => {
		await start();
		const missing = await owner.send("nope", { text: "hi" });
		expect([missing.status, errorOf(missing).code]).toEqual([404, "not_found"]);
		const chat = await owner.createChat();
		const noParent = await owner.send(chat, { text: "hi", parentId: "ghost" });
		expect([noParent.status, errorOf(noParent).code]).toEqual([
			404,
			"not_found",
		]);
	});

	test("no session: 401 unauthorized; no or a wrong CSRF token: 403 csrf", async () => {
		await start();
		const chat = await owner.createChat();
		const bare = await h.app.inject({
			method: "POST",
			url: `/api/assistant/chats/${chat}/messages`,
			headers: {
				origin: "https://neo.test",
				"content-type": "application/json",
			},
			payload: JSON.stringify({ text: "hi" }),
		});
		expect(bare.statusCode).toBe(401);
		expect(errorOf({ text: bare.body }).code).toBe("unauthorized");
		const noCsrf = await owner.send(
			chat,
			{ text: "hi" },
			{ "x-neo-csrf": undefined },
		);
		expect([noCsrf.status, errorOf(noCsrf).code]).toEqual([403, "csrf"]);
	});

	test("with the feature off the route does not exist at all (the server's own 404, no code)", async () => {
		await start({ features: ["home"] });
		const off = await owner.send("c", { text: "hi" });
		expect(off.status).toBe(404);
	});

	test("a refused send stores nothing and starts nothing", async () => {
		await start({ apiKey: null });
		const chat = await owner.createChat();
		await owner.send(chat, { text: "hi" });
		expect((await owner.chat(chat)).messages).toEqual([]);
		expect(h.fake.requests()).toEqual([]);
	});
});
