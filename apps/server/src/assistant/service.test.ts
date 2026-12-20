import type { AutonomyLevel, ToolRisk } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";
import {
	type AppHarness,
	createAppHarness,
	type Session,
	until,
} from "../../test/assistant-app.js";
import { assistantChat, assistantRun, audit, setting } from "../db/schema.js";
import { shellGateOf } from "./gates.js";
import type { ToolDef } from "./registry.js";
import { DENIED_TOOL } from "./runner.js";

// The run slot, the approvals, pause and resume, continuing after the step limit, the attention items and the audit rows: driven
// through the real server against the fake Anthropic, the way the page drives them.

let h: AppHarness;
let owner: Session;
const ran: string[] = [];
const gates = new Map<string, () => void>();

afterEach(async () => {
	for (const release of gates.values()) release();
	gates.clear();
	await h?.close();
	ran.length = 0;
});

const say = (text: string) => ({
	content: [{ type: "text" as const, text }],
});
const call = (name: string, input: Record<string, unknown> = {}) => ({
	content: [{ type: "tool_use" as const, name, input }],
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A tool of a given class that records that it ran. */
function tool(
	name: string,
	risk: ToolRisk,
	machine = false,
): ToolDef<{ machine?: string; name?: string }> {
	return {
		name,
		description: `test tool ${name}`,
		risk,
		input: z.object({
			machine: z.string().optional(),
			name: z.string().optional(),
		}),
		...(machine && { machine: (input) => input.machine }),
		async execute(input, ctx) {
			ran.push(`${name}:${input.machine ?? input.name ?? ""}`);
			if (name === "vm_create" && input.name) ctx.machines.created(input.name);
			return { text: `${name} done` };
		},
	};
}

const baseTools = (): ToolDef<never>[] =>
	[
		tool("look", "read"),
		tool("make", "safe"),
		tool("vm_create", "safe"),
		tool("poke", "control", true),
		tool("sh", "shell"),
		tool("wipe", "always"),
		tool("drop", "always", true),
	] as unknown as ToolDef<never>[];

async function start(
	options: Parameters<typeof createAppHarness>[0] = {},
	tools: ToolDef<never>[] = baseTools(),
) {
	h = await createAppHarness({ tools, ...options });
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
	grantMachine?: boolean,
) =>
	owner.mutate("assistant.approve", {
		chatId: pending.chatId,
		approvalId: pending.approvalId,
		decision,
		...(grantMachine !== undefined && { grantMachine }),
	});

const stateOf = async (chat: string) => (await owner.chat(chat)).chat.state;
const listed = async (chat: string) => {
	const res = await owner.query("assistant.chats.list");
	return (
		res.body.result.data as Array<{
			id: string;
			state: string;
			needsYou: boolean;
		}>
	).find((item) => item.id === chat);
};

describe("the autonomy table, through a run", () => {
	const table: Array<
		[AutonomyLevel, string, Record<string, unknown>, boolean]
	> = [
		["ask", "look", {}, false],
		["ask", "make", {}, true],
		["ask", "poke", { machine: "vm1" }, true],
		["ask", "sh", {}, true],
		["ask", "wipe", {}, true],
		["normal", "look", {}, false],
		["normal", "make", {}, false],
		["normal", "poke", { machine: "vm1" }, true],
		["normal", "sh", {}, true],
		["normal", "wipe", {}, true],
		["auto", "look", {}, false],
		["auto", "make", {}, false],
		["auto", "poke", { machine: "vm1" }, false],
		["auto", "sh", {}, false],
		["auto", "wipe", {}, true],
	];
	for (const [level, name, input, asks] of table) {
		test(`${level}: ${name} ${asks ? "asks" : "runs"}`, async () => {
			await start();
			h.fake.script([call(name, input), say("done")]);
			const chat = await owner.createChat({ level });
			const sent = owner.send(chat, { text: "go" });
			if (asks) {
				const pending = await openApproval();
				expect(ran).toEqual([]);
				expect((await answer(pending, "allow")).status).toBe(200);
			}
			const res = await sent;
			expect(res.status).toBe(200);
			expect(ran).toHaveLength(1);
			expect((await owner.chat(chat)).chat.state).toBe("idle");
		});
	}

	test("normal: a machine this chat created is granted, another one is not", async () => {
		await start();
		h.fake.script([
			call("vm_create", { name: "vm9" }),
			call("poke", { machine: "vm9" }),
			call("poke", { machine: "vm1" }),
			say("done"),
		]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		// vm_create (safe) and poke on vm9 (granted by creation) run without a card; vm1 asks
		const pending = await openApproval();
		expect(pending).toMatchObject({
			tool: "poke",
			machine: "vm1",
			risk: "control",
		});
		expect(ran).toEqual(["vm_create:vm9", "poke:vm9"]);
		await answer(pending, "allow");
		await sent;
		expect(ran).toEqual(["vm_create:vm9", "poke:vm9", "poke:vm1"]);
		expect((await owner.chat(chat)).chat.grantedMachines).toEqual(["vm9"]);
	});

	test("normal: allow for this chat adds the machine and later calls on it do not ask", async () => {
		await start();
		h.fake.script([
			call("poke", { machine: "vm1" }),
			call("poke", { machine: "vm1" }),
			say("done"),
		]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		const pending = await openApproval();
		const res = await answer(pending, "allow", true);
		expect(res.status).toBe(200);
		await sent;
		// asked once; the second call ran on the grant
		expect(ran).toEqual(["poke:vm1", "poke:vm1"]);
		expect((await owner.chat(chat)).chat.grantedMachines).toEqual(["vm1"]);
		// the grant stays with the chat: a later run asks nothing
		h.fake.script([call("poke", { machine: "vm1" }), say("again")]);
		await owner.send(chat, { text: "once more" });
		expect(ran).toHaveLength(3);
		// and it can be taken back
		const revoked = await owner.mutate("assistant.grants.revoke", {
			chatId: chat,
			machine: "vm1",
		});
		expect(revoked.status).toBe(200);
		expect((await owner.chat(chat)).chat.grantedMachines).toEqual([]);
	});

	test("a machine that is deleted takes the chats' grants for its name with it, so a later machine of that name asks again", async () => {
		await start();
		h.fake.script([
			call("poke", { machine: "vm1" }),
			say("first"),
			call("poke", { machine: "vm1" }),
			say("second"),
		]);
		const chat = await owner.createChat({ level: "normal" });
		const other = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		await answer(await openApproval(), "allow", true);
		await sent;
		// the second chat holds a grant of the same name and one for another machine
		h.db
			.update(assistantChat)
			.set({ grantedMachines: ["vm1", "vm2"] })
			.where(eq(assistantChat.id, other))
			.run();
		expect((await owner.chat(chat)).chat.grantedMachines).toEqual(["vm1"]);
		// the machine is deleted and made again with the same name
		h.assistant.service.machineDeleted("vm1");
		expect((await owner.chat(chat)).chat.grantedMachines).toEqual([]);
		expect((await owner.chat(other)).chat.grantedMachines).toEqual(["vm2"]);
		// the new machine of that name is not controlled without asking
		const again = owner.send(chat, { text: "again" });
		const pending = await openApproval();
		expect(pending).toMatchObject({ tool: "poke", machine: "vm1" });
		await answer(pending, "deny");
		await again;
		expect(ran).toEqual(["poke:vm1"]);
		// deleting a name nobody holds changes nothing
		h.assistant.service.machineDeleted("nope");
		expect((await owner.chat(other)).chat.grantedMachines).toEqual(["vm2"]);
	});

	test("an always-ask call asks in Auto and with a grant on its machine", async () => {
		await start();
		h.fake.script([call("drop", { machine: "vm1" }), say("done")]);
		const chat = await owner.createChat({ level: "auto" });
		const sent = owner.send(chat, { text: "go" });
		const pending = await openApproval();
		expect(pending.risk).toBe("always");
		// a grant cannot be given for it
		const refused = await answer(pending, "allow", true);
		expect(refused.status).toBe(400);
		expect((await owner.chat(chat)).chat.grantedMachines).toEqual([]);
		await answer(pending, "allow");
		await sent;
		expect(ran).toEqual(["drop:vm1"]);
		// with a grant on vm1 in Normal an always-ask call still asks
		h.fake.script([call("drop", { machine: "vm1" }), say("done")]);
		const other = await owner.createChat({ level: "normal" });
		h.db
			.update(assistantChat)
			.set({ grantedMachines: ["vm1"] })
			.where(eq(assistantChat.id, other))
			.run();
		const sent2 = owner.send(other, { text: "go" });
		const second = await openApproval();
		expect(second.risk).toBe("always");
		await answer(second, "deny");
		await sent2;
	});

	test("Auto is read at each call: switching to Auto mid-run takes effect", async () => {
		await start();
		h.fake.script([
			call("poke", { machine: "vm1" }),
			call("poke", { machine: "vm2" }),
			say("done"),
		]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		const pending = await openApproval();
		await owner.mutate("assistant.chats.setLevel", { id: chat, level: "auto" });
		await answer(pending, "allow");
		await sent;
		expect(ran).toEqual(["poke:vm1", "poke:vm2"]);
	});
});

describe("approvals", () => {
	test("a denied call does not run and the model is told so", async () => {
		await start();
		h.fake.script([call("sh", { name: "rm" }), say("ok, not doing it")]);
		const chat = await owner.createChat({ level: "ask" });
		const sent = owner.send(chat, { text: "go" });
		const pending = await openApproval();
		await answer(pending, "deny");
		const res = await sent;
		expect(res.status).toBe(200);
		expect(ran).toEqual([]);
		const second = JSON.stringify(h.fake.requests()[1]?.body.messages);
		expect(second).toContain(DENIED_TOOL);
		const detail = await owner.chat(chat);
		expect(detail.chat.state).toBe("idle");
	});

	test("an approval cannot be answered by another chat, another id, or twice", async () => {
		await start();
		h.fake.script([call("poke", { machine: "vm1" }), say("done")]);
		const chat = await owner.createChat({ level: "normal" });
		const other = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		const pending = await openApproval();
		// the right id, the wrong chat
		const wrongChat = await owner.mutate("assistant.approve", {
			chatId: other,
			approvalId: pending.approvalId,
			decision: "allow",
		});
		expect(wrongChat.status).toBe(404);
		// the right chat, an id that names nothing
		const wrongId = await owner.mutate("assistant.approve", {
			chatId: chat,
			approvalId: "not-a-call",
			decision: "allow",
		});
		expect(wrongId.status).toBe(404);
		// nothing happened: the card is still open and the tool did not run
		expect(h.assistant.service.approvals.pending()).toHaveLength(1);
		expect(ran).toEqual([]);
		expect((await answer(pending, "allow")).status).toBe(200);
		await sent;
		// answered already, and the run is over
		expect((await answer(pending, "allow")).status).toBe(404);
		expect((await answer(pending, "deny")).status).toBe(404);
	});

	test("an approval of an earlier run is not an approval of the next one", async () => {
		await start();
		h.fake.script([call("poke", { machine: "vm1" }), say("one")]);
		const chat = await owner.createChat({ level: "normal" });
		const first = owner.send(chat, { text: "go" });
		const old = await openApproval();
		await answer(old, "allow");
		await first;
		h.fake.script([call("poke", { machine: "vm2" }), say("two")]);
		const second = owner.send(chat, { text: "again" });
		const fresh = await openApproval();
		expect(fresh.approvalId).not.toBe(old.approvalId);
		expect((await answer(old, "allow")).status).toBe(404);
		expect(ran).toEqual(["poke:vm1"]);
		await answer(fresh, "deny");
		await second;
	});

	test("every control call needs the session and the CSRF token", async () => {
		await start();
		const chat = await owner.createChat();
		for (const [path, input] of [
			[
				"assistant.approve",
				{ chatId: chat, approvalId: "x", decision: "allow" },
			],
			["assistant.stop", { chatId: chat }],
			["assistant.pause", { chatId: chat }],
			["assistant.resume", { chatId: chat }],
			["assistant.continueRun", { chatId: chat }],
			["assistant.grants.revoke", { chatId: chat, machine: "vm1" }],
			["assistant.chats.remove", { id: chat }],
			["assistant.chats.setLevel", { id: chat, level: "auto" }],
		] as const) {
			const noCsrf = await owner.mutate(path, input, {
				"x-neo-csrf": undefined,
			});
			expect(noCsrf.status, `${path} without csrf`).toBe(403);
			const noCookie = await owner.mutate(path, input, {
				cookie: "neo_session=bad",
			});
			expect(noCookie.status, `${path} without a session`).toBe(401);
			const foreign = await owner.mutate(path, input, {
				origin: "https://evil.test",
			});
			expect(foreign.status, `${path} from another origin`).toBe(403);
		}
		expect((await owner.chat(chat)).chat.level).toBe("normal");
	});
});

describe("the run slot", () => {
	test("one run at a time: another chat and this chat are refused while it runs", async () => {
		await start();
		const gate = h.fake.holdNext();
		h.fake.script([say("slow")]);
		const a = await owner.createChat();
		const b = await owner.createChat();
		const sent = owner.send(a, { text: "go" });
		await until(() => h.assistant.service.slot.holds(a));
		const busy = await owner.send(b, { text: "me too" });
		expect(busy.status).toBe(409);
		expect(JSON.parse(busy.text).error).toMatchObject({
			code: "slot_busy",
			message: expect.stringContaining("Another chat"),
		});
		const same = await owner.send(a, { text: "again" });
		expect(same.status).toBe(409);
		expect(JSON.parse(same.text).error).toMatchObject({
			code: "chat_busy",
			message: expect.stringContaining("already answering"),
		});
		// nothing was stored for the refused ones
		expect((await owner.chat(b)).messages).toHaveLength(0);
		gate.release();
		await sent;
		h.fake.script([say("now")]);
		expect((await owner.send(b, { text: "my turn" })).status).toBe(200);
	});

	test("a run that waits for an approval keeps the slot", async () => {
		await start();
		h.fake.script([call("poke", { machine: "vm1" }), say("done")]);
		const a = await owner.createChat({ level: "normal" });
		const b = await owner.createChat();
		const sent = owner.send(a, { text: "go" });
		const pending = await openApproval();
		expect(h.assistant.service.slot.current()).toMatchObject({
			chatId: a,
			state: "waiting",
		});
		expect((await listed(a))?.state).toBe("waiting");
		const busy = await owner.send(b, { text: "me too" });
		expect(busy.status).toBe(409);
		// deleting the chat that owns the slot is refused, and so is a second run on it
		const removal = await owner.mutate("assistant.chats.remove", { id: a });
		expect(removal.status).toBe(409);
		await answer(pending, "allow");
		await sent;
		expect(h.assistant.service.slot.current()).toBeNull();
		const removed = await owner.mutate("assistant.chats.remove", { id: a });
		expect(removed.status).toBe(200);
		expect((await owner.query("assistant.chats.get", { id: a })).status).toBe(
			404,
		);
	});

	test("while a run is stopping a new run is refused; after it ended one is accepted", async () => {
		// a tool that does not look at its signal, so the stop takes the grace period
		const stubborn: ToolDef<never> = {
			name: "stubborn",
			description: "ignores stop",
			risk: "read",
			input: z.object({}) as never,
			async execute() {
				gates.set("stubborn-started", () => undefined);
				await sleep(400);
				return { text: "late" };
			},
		};
		await start({ stopGraceMs: 150 }, [stubborn]);
		h.fake.script([call("stubborn"), say("never")]);
		const a = await owner.createChat();
		const b = await owner.createChat();
		const sent = owner.send(a, { text: "go" });
		await until(() => gates.has("stubborn-started"));
		const stopped = await owner.mutate("assistant.stop", { chatId: a });
		expect(stopped.body.result.data).toEqual({ stopped: true });
		expect(h.assistant.service.slot.current()?.state).toBe("stopping");
		expect((await listed(a))?.state).toBe("stopping");
		const refused = await owner.send(b, { text: "now?" });
		expect(refused.status).toBe(409);
		expect(JSON.parse(refused.text).error).toMatchObject({
			code: "run_stopping",
			message: expect.stringContaining("stopping"),
		});
		const res = await sent;
		expect(
			res.chunks.filter((chunk) => chunk.type === "data-run-state").at(-1)?.data
				.state,
		).toBe("done");
		expect(h.assistant.service.slot.current()).toBeNull();
		h.fake.script([say("fine")]);
		expect((await owner.send(b, { text: "now" })).status).toBe(200);
	});

	test("Stop that arrives before the run exists is carried out when it does", async () => {
		const gate = { release: () => {} };
		const hold = new Promise<void>((resolve) => {
			gate.release = resolve;
		});
		h = await createAppHarness({
			tools: [],
			modules: [
				(registry) => {
					(
						registry as unknown as import("./registry.js").Registry
					).registerHook("beforeTurn", () => hold);
				},
			],
		});
		owner = await h.login();
		h.fake.script([say("this should not be asked for")]);
		const chat = await owner.createChat();
		const sent = owner.send(chat, { text: "go" });
		await until(() => h.assistant.service.slot.holds(chat));
		// the turn is still in its hooks: no handle yet
		const stopped = await owner.mutate("assistant.stop", { chatId: chat });
		expect(stopped.body.result.data).toEqual({ stopped: true });
		expect(h.assistant.service.slot.current()?.state).toBe("stopping");
		gate.release();
		await sent;
		const detail = await owner.chat(chat);
		expect(detail.chat.state).toBe("idle");
		expect(detail.messages.at(-1)?.status).toBe("stopped");
		expect(h.assistant.service.slot.current()).toBeNull();
	});

	test("Stop while an approval waits ends the run and closes the card", async () => {
		await start();
		h.fake.script([call("sh", { name: "x" }), say("never")]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		await openApproval();
		await owner.mutate("assistant.stop", { chatId: chat });
		await sent;
		expect(h.assistant.service.approvals.pending()).toEqual([]);
		expect(ran).toEqual([]);
		expect(h.assistant.service.slot.current()).toBeNull();
		expect((await owner.chat(chat)).chat.needsYou).toBe(false);
	});

	test("Stop for a chat that does not run is harmless", async () => {
		await start();
		const chat = await owner.createChat();
		const res = await owner.mutate("assistant.stop", { chatId: chat });
		expect(res.body.result.data).toEqual({ stopped: false });
	});

	test("after a restart a run that was active is interrupted and its chat is reset", async () => {
		h = await createAppHarness({
			tools: baseTools(),
			seed: (db) => {
				db.insert(assistantChat)
					.values({
						id: "c-wait",
						title: "t",
						model: "claude-sonnet-5-5",
						level: "normal",
						state: "waiting",
						needsYou: true,
						createdAt: 1,
						updatedAt: 1,
					})
					.run();
				db.insert(assistantRun)
					.values({
						id: "r-wait",
						chatId: "c-wait",
						state: "waiting",
						startedAt: 1,
					})
					.run();
				db.insert(assistantRun)
					.values({
						id: "r-old",
						chatId: "c-wait",
						state: "done",
						startedAt: 0,
						endedAt: 1,
					})
					.run();
			},
		});
		owner = await h.login();
		const runs = h.db.select().from(assistantRun).all();
		expect(runs.find((run) => run.id === "r-wait")).toMatchObject({
			state: "interrupted",
		});
		expect(runs.find((run) => run.id === "r-wait")?.endedAt).not.toBeNull();
		expect(runs.find((run) => run.id === "r-old")?.state).toBe("done");
		const chat = h.db
			.select()
			.from(assistantChat)
			.where(eq(assistantChat.id, "c-wait"))
			.get();
		expect(chat).toMatchObject({ state: "idle", needsYou: false });
		// the slot is free, and the chat can run again
		expect(h.assistant.service.slot.current()).toBeNull();
		h.fake.script([say("back")]);
		expect((await owner.send("c-wait", { text: "hello" })).status).toBe(200);
	});
});

describe("pause and resume", () => {
	/** A tool that waits for its gate, then says whether the owner had the console. */
	function waiter(): ToolDef<never> {
		return {
			name: "wait_here",
			description: "waits",
			risk: "read",
			input: z.object({}) as never,
			async execute(_input, ctx) {
				await new Promise<void>((resolve) => {
					gates.set("wait_here", resolve);
				});
				ran.push(`controls:${ctx.ownerControls()}`);
				return { text: "waited" };
			},
		};
	}

	test("pause lands at the step boundary, the tool sees the owner's control, resume goes on", async () => {
		await start({}, [waiter()]);
		h.fake.script([call("wait_here"), say("finished")]);
		const chat = await owner.createChat();
		const sent = owner.send(chat, { text: "go" });
		await until(() => gates.has("wait_here"));
		expect(
			(await owner.mutate("assistant.pause", { chatId: chat })).status,
		).toBe(200);
		gates.get("wait_here")?.();
		await until(async () => (await stateOf(chat)) === "paused");
		expect(ran).toEqual(["controls:true"]);
		// held: the model has been asked once, not twice
		await sleep(100);
		expect(h.fake.requests()).toHaveLength(1);
		expect(h.assistant.service.slot.current()).toMatchObject({
			chatId: chat,
			state: "paused",
		});
		// a second run is still refused: the paused run keeps the slot
		const other = await owner.createChat();
		expect((await owner.send(other, { text: "x" })).status).toBe(409);
		await owner.mutate("assistant.resume", { chatId: chat });
		const res = await sent;
		expect(h.fake.requests()).toHaveLength(2);
		const states = res.chunks
			.filter((chunk) => chunk.type === "data-run-state")
			.map((chunk) => chunk.data.state);
		expect(states).toEqual(["running", "paused", "running", "done"]);
		expect(h.assistant.service.slot.current()).toBeNull();
	});

	test("Stop while paused ends the run without another model call", async () => {
		await start({}, [waiter()]);
		h.fake.script([call("wait_here"), say("never asked")]);
		const chat = await owner.createChat();
		const sent = owner.send(chat, { text: "go" });
		await until(() => gates.has("wait_here"));
		await owner.mutate("assistant.pause", { chatId: chat });
		gates.get("wait_here")?.();
		await until(async () => (await stateOf(chat)) === "paused");
		await owner.mutate("assistant.stop", { chatId: chat });
		await sent;
		expect(h.fake.requests()).toHaveLength(1);
		expect(h.assistant.service.slot.current()).toBeNull();
		expect((await owner.chat(chat)).chat.state).toBe("idle");
	});

	test("pause needs a running chat, and resume without a pause does nothing", async () => {
		await start();
		const chat = await owner.createChat();
		expect(
			(await owner.mutate("assistant.pause", { chatId: chat })).status,
		).toBe(409);
		expect(
			(await owner.mutate("assistant.resume", { chatId: chat })).status,
		).toBe(200);
	});
});

describe("continue after the step limit", () => {
	test("a run that hits the limit stores the notice, and continue runs 30 more steps", async () => {
		await start();
		h.db
			.insert(setting)
			.values({
				key: "assistant.settings",
				value: { maxSteps: 2 },
				updatedAt: 1,
			})
			.run();
		h.fake.script([call("look"), call("look"), call("look"), say("all done")]);
		const chat = await owner.createChat();
		const first = await owner.send(chat, { text: "loop" });
		const states = first.chunks
			.filter((chunk) => chunk.type === "data-run-state")
			.map((chunk) => chunk.data.state);
		expect(states.at(-1)).toBe("failed");
		let detail = await owner.chat(chat);
		const last = detail.messages.at(-1);
		expect(last?.status).toBe("failed");
		expect(
			last?.content.find((part) => part.type === "data-step-limit"),
		).toEqual({
			type: "data-step-limit",
			data: { steps: 2, limit: 2 },
		});
		expect(h.fake.requests()).toHaveLength(2);
		// the continuation
		const res = await owner.mutate("assistant.continueRun", { chatId: chat });
		expect(res.status).toBe(200);
		await until(
			async () =>
				(await listed(chat))?.state === "idle" &&
				h.fake.requests().length === 4,
		);
		expect(h.assistant.service.slot.current()).toBeNull();
		detail = await owner.chat(chat);
		expect(detail.messages.at(-1)?.content[0]).toMatchObject({
			text: "all done",
		});
		expect(h.fake.violations()).toEqual([]);
		// there is nothing left to continue
		const again = await owner.mutate("assistant.continueRun", { chatId: chat });
		expect(again.status).toBe(409);
	});

	test("continue needs an idle slot and a chat that stopped at the limit", async () => {
		await start();
		const chat = await owner.createChat();
		h.fake.script([say("hi")]);
		await owner.send(chat, { text: "hello" });
		const nothing = await owner.mutate("assistant.continueRun", {
			chatId: chat,
		});
		expect(nothing.status).toBe(409);
		expect(JSON.stringify(nothing.body)).toContain("nothing to continue");
		expect(h.assistant.service.slot.current()).toBeNull();
	});
});

describe("attention and the watch stream", () => {
	const attention = async () =>
		(
			(await owner.query("attention.list")).body.result.data as Array<{
				id: string;
				level: string;
				href: string;
				title: string;
				detail: string;
			}>
		).filter((item) => item.id.startsWith("assistant-needs-you:"));

	test("a waiting approval is an attention item that clears when it is answered", async () => {
		await start();
		h.fake.script([call("poke", { machine: "vm1" }), say("done")]);
		const chat = await owner.createChat({ level: "normal" });
		expect(await attention()).toEqual([]);
		const sent = owner.send(chat, { text: "please poke" });
		const pending = await openApproval();
		const items = await attention();
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			id: `assistant-needs-you:${chat}`,
			level: "warn",
			href: `/assistant/${chat}`,
		});
		expect(items[0]?.detail).toContain("waits for your answer");
		expect((await listed(chat))?.needsYou).toBe(true);
		await answer(pending, "allow");
		await sent;
		expect(await attention()).toEqual([]);
	});

	test("a run that ended while nobody watched is an item until the chat is opened", async () => {
		await start();
		h.db
			.insert(setting)
			.values({
				key: "assistant.settings",
				value: { maxSteps: 1 },
				updatedAt: 1,
			})
			.run();
		h.fake.script([call("look"), call("look"), say("fin")]);
		const chat = await owner.createChat();
		await owner.send(chat, { text: "x" });
		// failed at the step limit: needs the owner at once
		expect(await attention()).toHaveLength(1);
		await owner.chat(chat);
		expect(await attention()).toEqual([]);
		await owner.mutate("assistant.continueRun", { chatId: chat });
		await until(
			async () =>
				(await listed(chat))?.state === "idle" &&
				h.fake.requests().length === 3,
		);
		// no browser read this one: the answer is waiting
		await until(async () => (await attention()).length === 1);
		expect((await attention())[0]?.detail).toContain("answer for you");
		await owner.chat(chat);
		expect(await attention()).toEqual([]);
	});

	test("the watch stream tells the slot, the card and the cost; a late watcher gets the open card", async () => {
		await start();
		h.fake.script([call("poke", { machine: "vm1" }), say("done")]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		const pending = await openApproval();
		const approval = h.events.find((event) => event.type === "approval");
		expect(approval).toMatchObject({
			chatId: chat,
			approvalId: pending.approvalId,
			tool: "poke",
			risk: "control",
		});
		const late: unknown[] = [];
		const off = h.assistant.service.watch((event) => late.push(event));
		expect(late[0]).toEqual({ type: "slot", owner: chat, state: "waiting" });
		expect(late[1]).toMatchObject({
			type: "approval",
			approvalId: pending.approvalId,
		});
		await answer(pending, "allow");
		await sent;
		off();
		expect(h.events.at(-1)).toMatchObject({ type: "chat", chat: { id: chat } });
		expect(
			h.events.filter((event) => event.type === "cost").length,
		).toBeGreaterThan(0);
		const slots = h.events.filter((event) => event.type === "slot");
		expect(slots.at(-1)).toEqual({ type: "slot", owner: null, state: "idle" });
	});
});

describe("the audit log", () => {
	test("rows carry the actor, name the chat or machine, and never hold chat text or tool input", async () => {
		await start();
		h.fake.script([
			call("poke", { machine: "vm1", name: "SECRET-INPUT" }),
			say("done"),
		]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "SECRET-CHAT-TEXT please" });
		const pending = await openApproval();
		await answer(pending, "allow", true);
		await sent;
		await owner.mutate("assistant.grants.revoke", {
			chatId: chat,
			machine: "vm1",
		});
		await owner.mutate("assistant.chats.setLevel", { id: chat, level: "auto" });
		const rows = h.db
			.select()
			.from(audit)
			.all()
			.filter((row) => row.action.startsWith("assistant."));
		const byAction = (action: string) =>
			rows.filter((row) => row.action === action);
		expect(byAction("assistant.run.start")).toEqual([
			expect.objectContaining({
				target: chat,
				actor: expect.not.stringMatching(/^assistant$/),
			}),
		]);
		expect(byAction("assistant.approve poke")).toEqual([
			expect.objectContaining({ target: chat }),
		]);
		expect(byAction(`assistant.grant chat ${chat}`)).toEqual([
			expect.objectContaining({ target: "vm1" }),
		]);
		expect(byAction("assistant.grant.revoke")[0]).toMatchObject({
			target: "vm1",
		});
		expect(byAction("assistant.level auto")[0]).toMatchObject({ target: chat });
		// the tool call is the assistant's own row, about the machine
		expect(byAction("assistant.tool.ran poke")).toEqual([
			expect.objectContaining({ actor: "assistant", target: "vm1" }),
		]);
		// an approval is the owner's act, not the assistant's
		expect(byAction("assistant.approve poke")[0]?.actor).not.toBe("assistant");
		const everything = JSON.stringify(h.db.select().from(audit).all());
		expect(everything).not.toContain("SECRET-CHAT-TEXT");
		expect(everything).not.toContain("SECRET-INPUT");
	});

	test("a denied call is audited as denied, and Stop as the owner's act", async () => {
		await start();
		h.fake.script([call("sh", { name: "x" }), say("ok")]);
		const chat = await owner.createChat({ level: "normal" });
		const sent = owner.send(chat, { text: "go" });
		const pending = await openApproval();
		await answer(pending, "deny");
		await sent;
		const rows = h.db.select().from(audit).all();
		expect(
			rows.find((row) => row.action === "assistant.deny sh"),
		).toMatchObject({ target: chat });
		expect(
			rows.find((row) => row.action === "assistant.tool.denied sh"),
		).toMatchObject({
			actor: "assistant",
			target: chat,
		});
		await owner.mutate("assistant.stop", { chatId: chat });
		// nothing ran, so there was nothing to stop and no row
		expect(rows.some((row) => row.action === "assistant.run.stop")).toBe(false);
	});
});

describe("chats", () => {
	test("create, list, set the model and the level, get and remove", async () => {
		await start();
		const id = await owner.createChat({
			model: "claude-haiku-5-5",
			level: "ask",
		});
		const list = (await owner.query("assistant.chats.list")).body.result.data;
		expect(list).toEqual([
			expect.objectContaining({
				id,
				model: "claude-haiku-5-5",
				level: "ask",
				state: "idle",
			}),
		]);
		const model = await owner.mutate("assistant.chats.setModel", {
			id,
			model: "claude-opus-5-5",
		});
		expect(model.body.result.data.model).toBe("claude-opus-5-5");
		const bad = await owner.mutate("assistant.chats.setModel", {
			id,
			model: "gpt-4",
		});
		expect(bad.status).toBe(400);
		const level = await owner.mutate("assistant.chats.setLevel", {
			id,
			level: "auto",
		});
		expect(level.body.result.data.level).toBe("auto");
		expect((await owner.mutate("assistant.chats.remove", { id })).status).toBe(
			200,
		);
		expect(
			(await owner.query("assistant.chats.list")).body.result.data,
		).toEqual([]);
	});

	test("the config says the models, the defaults and the limits; the usage summary the month", async () => {
		await start();
		const config = (await owner.query("assistant.config")).body.result.data;
		expect(config).toMatchObject({
			models: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
			defaults: { model: "claude-sonnet-5-5", level: "normal" },
			maxSteps: 150,
			continueSteps: 30,
			keySet: true,
		});
		expect(JSON.stringify(config)).not.toContain("sk-test");
		h.fake.script([say("hi")]);
		const chat = await owner.createChat();
		await owner.send(chat, { text: "x" });
		const summary = (await owner.query("assistant.usage.summary")).body.result
			.data;
		expect(summary.monthMicros).toBeGreaterThan(0);
		expect(
			(await owner.query("assistant.settings.get")).body.result.data,
		).toMatchObject({ maxSteps: 150 });
	});

	test("the router does not exist with the feature off, and the whole API needs a session", async () => {
		await start({ features: ["home"] });
		expect((await owner.query("assistant.chats.list")).status).toBe(404);
		await h.close();
		await start();
		const anonymous = await h.app.inject({ url: "/trpc/assistant.chats.list" });
		expect(anonymous.statusCode).toBe(401);
	});
});

describe("a model that fails", () => {
	test("the run ends failed and needs the owner", async () => {
		await start();
		h.fake.refuseNext(5, { status: 500 });
		const chat = await owner.createChat();
		const res = await owner.send(chat, { text: "x" });
		const states = res.chunks
			.filter((chunk) => chunk.type === "data-run-state")
			.map((chunk) => chunk.data.state);
		expect(states.at(-1)).toBe("failed");
		expect((await listed(chat))?.needsYou).toBe(true);
		expect(h.assistant.service.slot.current()).toBeNull();
	});
});

describe("a tool behind the shell gate", () => {
	const typing = (): ToolDef<never> =>
		({
			name: "typing",
			description: "types into a machine",
			risk: "control",
			input: z.object({ machine: z.string() }),
			machine: (input: { machine: string }) => input.machine,
			async execute(
				_input: unknown,
				ctx: Parameters<ToolDef<never>["execute"]>[1],
			) {
				await h.assistant.shellGate(ctx);
				ran.push("typed");
				return { text: "typed" };
			},
		}) as unknown as ToolDef<never>;

	test("a login hours old makes the run wait for nothing: the tool types at once", async () => {
		await start({}, [typing()]);
		h.fake.script([call("typing", { machine: "vm1" }), say("done")]);
		const chat = await owner.createChat({ level: "auto" });
		h.clock.now += 13 * 3_600_000;
		await owner.send(chat, { text: "type it" });
		expect(ran).toEqual(["typed"]);
		expect((await listed(chat))?.state).toBe("idle");
		expect((await listed(chat))?.needsYou).toBe(false);
		expect(
			h.db
				.select()
				.from(audit)
				.all()
				.some((row) => row.action === "terminal.refused recent-login"),
		).toBe(false);
	});
});

describe("what the tool modules are given", () => {
	test("the shell gate and the database, and no secret store, while Notes, Docker and machines are off", async () => {
		let given: Record<string, unknown> = {};
		h = await createAppHarness({
			modules: [
				(_registry, deps) => {
					given = deps;
				},
			],
		});
		// a tool of a feature that is off gets nothing of it: no notes service, no secret values, no VM driver
		expect(Object.keys(given).sort()).toEqual(["db", "shellGate"]);
		expect(shellGateOf(given)).toBe(h.assistant.shellGate);
	});

	const FULL: Parameters<typeof createAppHarness>[0] = {
		features: ["home", "assistant", "notes", "machines", "docker"],
	};

	test("with Notes, Docker and machines on, each gets what its module reads and no more: the Notes service with its live editor, the secret values, the VM driver with the gate", async () => {
		let given: Record<string, unknown> = {};
		h = await createAppHarness({
			...FULL,
			modules: [
				(_registry, deps) => {
					given = deps;
				},
			],
		});
		expect(Object.keys(given).sort()).toEqual([
			"apps",
			"db",
			"dockerSecretValues",
			"notes",
			"shellGate",
			"vm",
		]);
		expect(shellGateOf(given)).toBe(h.assistant.shellGate);
		// the VM tools: the driver's guest calls and the same gate, nothing else
		const vm = given.vm as {
			driver: Record<string, unknown>;
			shellGate: unknown;
		};
		expect(Object.keys(vm).sort()).toEqual(["driver", "shellGate"]);
		expect(vm.shellGate).toBe(h.assistant.shellGate);
		for (const name of ["get", "screenshot", "input", "guestExec"])
			expect(typeof vm.driver[name]).toBe("function");
		// Notes: the service the app serves, with the live editor set (it is set after the sync socket is registered)
		const notes = given.notes as { store?: unknown; live?: { edit?: unknown } };
		expect(notes.store).toBeDefined();
		expect(typeof notes.live?.edit).toBe("function");
		// the secret values of a stack that does not exist: none
		expect(
			(given.dockerSecretValues as (s: string) => string[])("nope"),
		).toEqual([]);
		// the app builder's service, for container_exec and the class of its calls
		expect(typeof (given.apps as { appOfDevName?: unknown }).appOfDevName).toBe(
			"function",
		);
	});

	test("the secret values given to the Docker tools are those of the stack's secret variables, and only of that stack", async () => {
		let given: Record<string, unknown> = {};
		// the secret store needs the data key
		h = await createAppHarness({
			...FULL,
			storedKey: true,
			modules: [
				(_registry, deps) => {
					given = deps;
				},
			],
		});
		owner = await h.login();
		const create = (name: string, value: string) =>
			owner.mutate("stacks.create", {
				opId: crypto.randomUUID(),
				name,
				source: { kind: "inline" },
				compose: "services:\n  web:\n    image: nginx:1\n",
				tags: [],
				description: "",
				env: [
					{ key: "DB_PASSWORD", kind: "secret", value },
					{ key: "TZ", kind: "plain", value: "UTC" },
				],
				internal: null,
				publicHostname: null,
				deploy: false,
			});
		expect((await create("alpha", "alpha-pass-123")).status).toBe(200);
		expect((await create("beta", "beta-pass-456")).status).toBe(200);
		const values = given.dockerSecretValues as (stack: string) => string[];
		expect(values("alpha")).toEqual(["alpha-pass-123"]);
		expect(values("beta")).toEqual(["beta-pass-456"]);
		expect(values("missing")).toEqual([]);
	});

	test("no module can reach the host's shell: only the shell module has it", async () => {
		const hostShell = {
			run: async () => {
				throw new Error("a test never runs a command");
			},
		} as unknown as NonNullable<
			Parameters<typeof createAppHarness>[0]
		>["hostShell"];
		const seen: Array<Record<string, unknown>> = [];
		h = await createAppHarness({
			...FULL,
			hostShell,
			modules: [(_registry, deps) => void seen.push(deps)],
		});
		owner = await h.login();
		// Everything a module can reach from its deps, down the properties (the objects, not the prototypes).
		const reachable = new Set<unknown>();
		const walk = (value: unknown, depth: number) => {
			if (value === null || typeof value !== "object" || depth > 4) return;
			if (reachable.has(value)) return;
			reachable.add(value);
			for (const key of Object.keys(value)) {
				try {
					walk((value as Record<string, unknown>)[key], depth + 1);
				} catch {
					// a getter that throws leads nowhere
				}
			}
		};
		for (const deps of seen) walk(deps, 0);
		expect(seen.length).toBeGreaterThan(0);
		expect(reachable.has(hostShell)).toBe(false);
		for (const deps of seen) {
			expect(Object.keys(deps)).not.toContain("hostShell");
			expect(Object.keys(deps)).not.toContain("shell");
		}
		// ... while the shell tool is registered, with the shell as its own argument
		h.fake.script([say("hi")]);
		await owner.send(await owner.createChat(), { text: "hi" });
		const names = (
			(h.fake.requests()[0]?.body.tools ?? []) as Array<{
				name: string;
			}>
		).map((t) => t.name);
		expect(names).toContain("host_shell");
	});

	test("the notes tools work through the wiring: the real owner context, the live editor, and every write is the Assistant's", async () => {
		await start(FULL, []);
		h.fake.script([
			call("notes_create", {
				title: "From the Assistant",
				text: "hello there",
			}),
			say("done"),
		]);
		const chat = await owner.createChat({ level: "auto" });
		await owner.send(chat, { text: "make a note" });
		const tree = (await owner.query("notes.tree")).body.result.data as Array<{
			id: string;
			title: string;
		}>;
		const made = tree.find((n) => n.title === "From the Assistant");
		expect(made).toBeDefined();
		// the text went in through the live editor (the search text is brought up to date with each edit)
		const found = await owner.query("notes.search", { query: "hello" });
		expect(JSON.stringify(found.body)).toContain(made?.id);
		// every row of the run: the router's (actor assistant, the chat in the detail) and the turn's
		const rows = h.db
			.select()
			.from(audit)
			.all()
			.filter(
				(row) =>
					row.action.startsWith("notes.") ||
					row.action.startsWith("assistant.tool"),
			);
		expect(rows.length).toBeGreaterThan(0);
		for (const row of rows) expect(row.actor).toBe("assistant");
		expect(rows.map((row) => row.action)).toContain(
			"assistant.tool.ran notes_create",
		);
	});
});
