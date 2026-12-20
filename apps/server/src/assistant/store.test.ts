import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createStore, modelRows, type StoredMessage } from "./store.js";

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const state = { now: 1_000, n: 0 };
	const store = createStore(
		db,
		() => state.now++,
		() => `id${++state.n}`,
	);
	return { db, store, state };
}
const text = (value: string) => [{ type: "text", text: value }];

describe("chats", () => {
	test("creates, reads, lists newest first, and edits a chat", () => {
		const { store } = setup();
		const a = store.createChat({ model: "claude-sonnet-5-5", level: "normal" });
		const b = store.createChat({
			model: "claude-opus-5-5",
			level: "ask",
			title: "second",
		});
		expect(a).toMatchObject({
			id: "id1",
			title: "",
			state: "idle",
			costMicros: 0,
			needsYou: false,
			grantedMachines: [],
			leafId: null,
		});
		expect(b.title).toBe("second");
		expect(store.listChats().map((c) => c.id)).toEqual([b.id, a.id]);
		store.setTitle(a.id, "renamed");
		store.setModel(a.id, "claude-haiku-5-5");
		store.setLevel(a.id, "auto");
		store.setChatState(a.id, "running");
		store.setNeedsYou(a.id, true);
		expect(store.getChat(a.id)).toMatchObject({
			title: "renamed",
			model: "claude-haiku-5-5",
			level: "auto",
			state: "running",
			needsYou: true,
		});
		// Settings do not count as activity: the order is by the last message.
		expect(store.listChats().map((c) => c.id)).toEqual([b.id, a.id]);
		store.append(a.id, null, { role: "user", content: text("hi") });
		expect(store.listChats().map((c) => c.id)).toEqual([a.id, b.id]);
		expect(store.getChat("nope")).toBeUndefined();
	});

	test("machine grants are kept per chat, without duplicates, and can be revoked", () => {
		const { store } = setup();
		const a = store.createChat({ model: "claude-sonnet-5-5", level: "normal" });
		const b = store.createChat({ model: "claude-sonnet-5-5", level: "normal" });
		store.grantMachine(a.id, "vm1");
		store.grantMachine(a.id, "vm1");
		store.grantMachine(a.id, "vm2");
		expect(store.getChat(a.id)?.grantedMachines).toEqual(["vm1", "vm2"]);
		expect(store.getChat(b.id)?.grantedMachines).toEqual([]);
		store.revokeMachine(a.id, "vm1");
		expect(store.getChat(a.id)?.grantedMachines).toEqual(["vm2"]);
	});

	test("deleting a chat removes its messages, runs and usage", () => {
		const { db, store } = setup();
		const chat = store.createChat({
			model: "claude-sonnet-5-5",
			level: "normal",
		});
		store.append(chat.id, null, { role: "user", content: text("hi") });
		store.createRun(chat.id);
		store.deleteChat(chat.id);
		expect(store.getChat(chat.id)).toBeUndefined();
		expect(
			db.$client.prepare("select count(*) as n from assistant_message").get(),
		).toEqual({ n: 0 });
		expect(
			db.$client.prepare("select count(*) as n from assistant_run").get(),
		).toEqual({ n: 0 });
	});
});

describe("runs", () => {
	test("a run is created running and updated with its steps and end", () => {
		const { store } = setup();
		const chat = store.createChat({
			model: "claude-sonnet-5-5",
			level: "normal",
		});
		const run = store.createRun(chat.id);
		expect(store.getRun(run.id)).toMatchObject({
			chatId: chat.id,
			state: "running",
			steps: 0,
			endedAt: null,
		});
		store.updateRun(run.id, { state: "done", steps: 4, ended: true });
		expect(store.getRun(run.id)).toMatchObject({ state: "done", steps: 4 });
		expect(store.getRun(run.id)?.endedAt).toBeTypeOf("number");
		expect(store.getRun("nope")).toBeUndefined();
	});
});

describe("message tree", () => {
	test("append stores a message under its parent and makes it the chat's leaf", () => {
		const { store } = setup();
		const chat = store.createChat({
			model: "claude-sonnet-5-5",
			level: "normal",
		});
		const first = store.append(chat.id, null, {
			role: "user",
			content: text("one"),
		});
		const second = store.append(chat.id, first.id, {
			role: "assistant",
			content: text("two"),
			runId: "r1",
		});
		expect(first).toMatchObject({
			parentId: null,
			status: "complete",
			role: "user",
		});
		expect(second).toMatchObject({ parentId: first.id, runId: "r1" });
		expect(store.getChat(chat.id)?.leafId).toBe(second.id);
		expect(store.getMessage(chat.id, second.id)?.content).toEqual(text("two"));
		// Another chat's id does not find the message.
		const other = store.createChat({
			model: "claude-sonnet-5-5",
			level: "normal",
		});
		expect(store.getMessage(other.id, second.id)).toBeUndefined();
	});

	test("path returns the line from the first message to the leaf, oldest first", () => {
		const { store } = setup();
		const chat = store.createChat({
			model: "claude-sonnet-5-5",
			level: "normal",
		});
		const m1 = store.append(chat.id, null, {
			role: "user",
			content: text("1"),
		});
		const m2 = store.append(chat.id, m1.id, {
			role: "assistant",
			content: text("2"),
		});
		const m3 = store.append(chat.id, m2.id, {
			role: "user",
			content: text("3"),
		});
		expect(store.path(chat.id, m3.id).map((m) => m.id)).toEqual([
			m1.id,
			m2.id,
			m3.id,
		]);
		expect(store.path(chat.id, m2.id).map((m) => m.id)).toEqual([m1.id, m2.id]);
		expect(store.path(chat.id, "nope")).toEqual([]);
		const other = store.createChat({
			model: "claude-sonnet-5-5",
			level: "normal",
		});
		expect(store.path(other.id, m3.id)).toEqual([]);
	});

	test("a second answer under an earlier message is a branch; each line reads on its own and the leaf follows the last write", () => {
		const { store } = setup();
		const chat = store.createChat({
			model: "claude-sonnet-5-5",
			level: "normal",
		});
		const q = store.append(chat.id, null, { role: "user", content: text("q") });
		const a1 = store.append(chat.id, q.id, {
			role: "assistant",
			content: text("a1"),
		});
		const a2 = store.append(chat.id, q.id, {
			role: "assistant",
			content: text("a2"),
		});
		expect(store.children(chat.id, q.id).map((m) => m.id)).toEqual([
			a1.id,
			a2.id,
		]);
		expect(store.path(chat.id, a1.id).map((m) => m.id)).toEqual([q.id, a1.id]);
		expect(store.path(chat.id, a2.id).map((m) => m.id)).toEqual([q.id, a2.id]);
		expect(store.getChat(chat.id)?.leafId).toBe(a2.id);
		store.setLeaf(chat.id, a1.id);
		expect(store.getChat(chat.id)?.leafId).toBe(a1.id);
		expect(store.children(chat.id, null).map((m) => m.id)).toEqual([q.id]);
	});

	test("appendMany stores a chain under the parent in one go and returns the rows in order", () => {
		const { store } = setup();
		const chat = store.createChat({
			model: "claude-sonnet-5-5",
			level: "normal",
		});
		const q = store.append(chat.id, null, { role: "user", content: text("q") });
		const rows = store.appendMany(chat.id, q.id, [
			{ role: "assistant", content: text("s1"), runId: "r" },
			{ role: "assistant", content: text("s2"), runId: "r" },
		]);
		expect(rows.map((r) => r.parentId)).toEqual([q.id, rows[0]?.id]);
		expect(store.getChat(chat.id)?.leafId).toBe(rows[1]?.id);
		expect(store.appendMany(chat.id, q.id, [])).toEqual([]);
		expect(store.getChat(chat.id)?.leafId).toBe(rows[1]?.id);
	});

	test("a stored message survives a reload: content parts, status and run come back as written", () => {
		const { store } = setup();
		const chat = store.createChat({
			model: "claude-sonnet-5-5",
			level: "normal",
		});
		const q = store.append(chat.id, null, { role: "user", content: text("q") });
		const parts = [
			{
				type: "reasoning",
				text: "hm",
				providerMetadata: { anthropic: { signature: "s" } },
			},
			{
				type: "tool-machines_list",
				toolCallId: "c1",
				state: "output-available",
				input: {},
				output: { text: "vm1" },
			},
		];
		store.append(chat.id, q.id, {
			role: "assistant",
			content: parts,
			status: "stopped",
			runId: "r9",
		});
		const again = store.path(chat.id, store.getChat(chat.id)?.leafId ?? "");
		expect(again[1]).toMatchObject({
			status: "stopped",
			runId: "r9",
			content: parts,
		});
	});

	test("a message in the store is cut off from another chat's path", () => {
		const { store } = setup();
		const a = store.createChat({ model: "claude-sonnet-5-5", level: "normal" });
		const b = store.createChat({ model: "claude-sonnet-5-5", level: "normal" });
		const m = store.append(a.id, null, {
			role: "user",
			content: text("secret"),
		});
		expect(() =>
			store.append(b.id, m.id, { role: "assistant", content: text("x") }),
		).toThrow(/not in this chat/);
	});
});

describe("modelRows", () => {
	const row = (
		id: string,
		role: StoredMessage["role"],
		content: unknown,
		status = "complete",
	) =>
		({
			id,
			chatId: "c",
			parentId: null,
			role,
			content,
			status,
			runId: null,
			createdAt: 0,
		}) as StoredMessage;

	test("drops the empty placeholder a cut-short turn leaves", () => {
		const rows = [
			row("1", "user", text("q")),
			row("2", "assistant", text("   "), "stopped"),
			row("3", "user", text("again")),
		];
		expect(modelRows(rows).map((r) => r.id)).toEqual(["1", "3"]);
	});

	test("a placeholder that holds only an error banner or data parts is empty to the model", () => {
		const rows = [
			row("1", "user", text("q")),
			row(
				"2",
				"assistant",
				[{ type: "error", reason: "step-limit", text: "stopped" }],
				"failed",
			),
			row("3", "assistant", [{ type: "data-step", data: {} }]),
			row("4", "user", text("go on")),
		];
		expect(modelRows(rows).map((r) => r.id)).toEqual(["1", "4"]);
	});

	test("keeps a system note that an assistant turn follows, and the one built for the current turn (last)", () => {
		const rows = [
			row("1", "user", text("q")),
			row("2", "system", text("note")),
			row("3", "assistant", text("a")),
			row("4", "user", text("q2")),
			row("5", "system", text("note 2")),
		];
		expect(modelRows(rows).map((r) => r.id)).toEqual(["1", "2", "3", "4", "5"]);
	});

	test("leaves out a system note whose turn gave no answer, and logs it once", () => {
		const log: string[] = [];
		const rows = [
			row("1", "user", text("q")),
			row("2", "system", text("old note")),
			row("3", "assistant", text("a")),
			row("4", "user", text("q2")),
			row("5", "system", text("lost note")),
			row("6", "user", text("q3")),
		];
		expect(modelRows(rows, (m) => log.push(m)).map((r) => r.id)).toEqual([
			"1",
			"2",
			"3",
			"4",
			"6",
		]);
		modelRows(rows, (m) => log.push(m));
		expect(log).toHaveLength(1);
	});

	test("a note followed only by the empty placeholder of its own turn is left out quietly", () => {
		const log: string[] = [];
		const rows = [
			row("1", "user", text("q")),
			row("2", "system", text("note")),
			row("3", "assistant", text(""), "stopped"),
			row("4", "user", text("q2")),
		];
		expect(modelRows(rows, (m) => log.push(m)).map((r) => r.id)).toEqual([
			"1",
			"4",
		]);
		expect(log).toHaveLength(0);
	});
});
