// Changes of other devices, a connection that breaks, and what is on its way when it does.
import type { DbEntry, DbSchema } from "@neo/shared";
import { TRPCClientError } from "@trpc/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";
import { DbStore, type DbStoreOptions, storeOf } from "./store";

const COST = "costaaaaaaaa";
const VIEW = "viewaaaaaaaa";
const OTHER = "viewbbbbbbbb";
const schema = (): DbSchema => ({
	titleName: "Name",
	columns: [{ id: COST, name: "Cost", type: "number" }],
	views: [
		{ id: VIEW, name: "Table", kind: "table", sums: { [COST]: "sum" } },
		{ id: OTHER, name: "Second", kind: "table" },
	],
	roles: {},
});
const lost = () => new TRPCClientError("fetch failed");

const stores: DbStore[] = [];
afterEach(() => {
	for (const s of stores.splice(0)) s.stop();
	vi.useRealTimers();
});

async function setup(
	entries = [fakeEntry("Roof", { [COST]: 2 }, "1")],
	options: Partial<DbStoreOptions> = {},
) {
	const api = new FakeNotesDbApi(schema(), entries);
	const messages: string[] = [];
	const store = new DbStore(api, DB_ID, {
		onMessage: (m) => messages.push(m),
		...options,
	});
	stores.push(store);
	store.start();
	await vi.waitFor(() => expect(store.getSnapshot().status).toBe("ready"));
	const id = entries[0]?.id as string;
	const row = () => store.getSnapshot().rows.find((r) => r.id === id);
	const set = (v: unknown) =>
		store.send([{ op: "entry.set", entry: id, column: COST, value: v }]);
	return { api, store, messages, id, row, set };
}

const settled = (store: DbStore) =>
	vi.waitFor(() => expect(store.getSnapshot().saving).toBe(false));
const ids = (api: FakeNotesDbApi) =>
	api.called<{ commandId: string }>("change").map((c) => c.commandId);

describe("changes from elsewhere", () => {
	it("does not let an old event of a new connection take newer values away", async () => {
		const { api, store, row, set, id } = await setup();
		const old = api.state.entries.get(id) as DbEntry;
		set(5);
		await settled(store);
		for (const watcher of api.watchers)
			watcher.onEvent({
				rev: 1,
				commandId: "someone",
				device: "x",
				entries: [old],
				gone: [],
			});
		expect(row()?.values[COST]).toBe(5);
	});

	it("shows an entry that is pinned and deleted elsewhere as deleted", async () => {
		const { api, store, id } = await setup();
		store.pin(id);
		api.remote([{ op: "entry.delete", entry: id, at: 9 }]);
		await store.reload();
		expect(store.getSnapshot().entry(id)?.deletedAt).toBe(9);
		expect(store.getSnapshot().gone(id)).toBe(false);
	});

	it("knows that a pinned entry is gone for good", async () => {
		const { api, store, id } = await setup();
		store.pin(id);
		api.purge(id);
		await vi.waitFor(() => expect(store.getSnapshot().gone(id)).toBe(true));
		expect(store.getSnapshot().entry(id)?.title).toBe("Roof");
	});

	it("says quietly when the view that is shown was deleted", async () => {
		const { api, store, messages } = await setup();
		store.setQuery({ viewId: OTHER });
		await vi.waitFor(() => expect(store.getSnapshot().settled).toBe(true));
		api.remote([{ op: "view.delete", view: OTHER }]);
		await vi.waitFor(() => expect(store.getSnapshot().viewId).toBe(VIEW));
		expect(messages).toEqual(["The view “Second” was deleted meanwhile."]);
	});

	it("reads all anew after a gap and shows nothing twice", async () => {
		const { api, store } = await setup();
		api.remote([
			{
				op: "entry.add",
				entry: fakeEntry("Gutter", {}, "2"),
			},
		]);
		for (const watcher of api.watchers) watcher.onEvent({ reset: true });
		await vi.waitFor(() =>
			expect(store.getSnapshot().rows.map((r) => r.title)).toEqual([
				"Roof",
				"Gutter",
			]),
		);
	});

	it("reads a long list anew when its order goes by the titles of pages, which only neod knows", async () => {
		const entries = Array.from({ length: 250 }, (_, i) =>
			fakeEntry(`E ${i}`, { [COST]: 1 }, String(i).padStart(4, "0")),
		);
		const { api, store } = await setup(entries, { lightFrom: 200 });
		api.state = {
			...api.state,
			schema: {
				...api.state.schema,
				columns: [
					...api.state.schema.columns,
					{ id: "refaaaaaaaaa", name: "See", type: "page" },
				],
			},
		};
		store.setQuery({ sorts: [{ column: "refaaaaaaaaa", dir: "asc" }] });
		await vi.waitFor(() => expect(store.getSnapshot().settled).toBe(true));
		await vi.waitFor(() => expect(store.getSnapshot().hasMore).toBe(true));
		await store.loadMore();
		await store.loadMore();
		expect(store.getSnapshot().rows).toHaveLength(250);
		const before = api.called("entries").length;
		api.remote([
			{
				op: "entry.set",
				entry: (entries[249] as DbEntry).id,
				column: COST,
				value: 100,
			},
		]);
		await vi.waitFor(() =>
			expect(api.called("entries").length).toBe(before + 3),
		);
	});

	it("does not read a long list page by page again for one change", async () => {
		const entries = Array.from({ length: 250 }, (_, i) =>
			fakeEntry(`E ${i}`, { [COST]: 1 }, String(i).padStart(4, "0")),
		);
		const { api, store } = await setup(entries, { lightFrom: 200 });
		await store.loadMore();
		await store.loadMore();
		expect(store.getSnapshot().rows).toHaveLength(250);
		const before = api.called("entries").length;
		const last = entries[249] as DbEntry;
		api.remote([
			{ op: "entry.set", entry: last.id, column: COST, value: 100 },
			{ op: "entry.delete", entry: (entries[3] as DbEntry).id, at: 1 },
		]);
		// the sums follow at once; the first part is read again after
		expect(store.getSnapshot().sums[COST]).toBe(348);
		await vi.waitFor(() =>
			expect(api.called("entries").length).toBe(before + 1),
		);
		expect(store.getSnapshot().rows).toHaveLength(249);
		expect(store.getSnapshot().entry(last.id)?.values[COST]).toBe(100);
	});

	it("finds the entry of a page, and only in this database", async () => {
		const wanted = { ...fakeEntry("Roof", {}, "1"), pageId: "pageaaaaaaa1" };
		const { api, store } = await setup([wanted]);
		expect(await store.findByPage("pageaaaaaaa1")).toBe(wanted.id);
		expect(await store.findByPage("pageaaaaaaa2")).toBeNull();
		api.databaseId = "otheraaaaaaa";
		expect(await store.findByPage("pageaaaaaaa1")).toBeNull();
	});
});

describe("a connection that breaks", () => {
	it("says that a change made without one is not saved", async () => {
		const { store, set, messages, row } = await setup();
		store.setOnline(false);
		expect(set(3)).toBe(false);
		expect(messages).toEqual(["Not saved: you are offline."]);
		expect(row()?.values[COST]).toBe(2);
	});

	it("keeps what was on its way, turns read only, and sends it again with the same id", async () => {
		const { api, store, set, row, messages } = await setup();
		api.failNext.set("change", lost());
		set(7);
		await vi.waitFor(() => expect(store.getSnapshot().online).toBe(false));
		expect(row()?.values[COST]).toBe(7);
		expect(store.getSnapshot().saving).toBe(true);
		expect(messages).toEqual([]);
		window.dispatchEvent(new Event("online"));
		await settled(store);
		expect(store.getSnapshot().online).toBe(true);
		expect(ids(api)).toHaveLength(2);
		expect(new Set(ids(api)).size).toBe(1);
		expect(api.state.entries.get(row()?.id as string)?.values[COST]).toBe(7);
	});

	it("goes on by itself when no event says that it is back", async () => {
		const { api, store, set } = await setup();
		vi.useFakeTimers();
		api.failNext.set("change", lost());
		set(7);
		await vi.advanceTimersByTimeAsync(1_100);
		expect(ids(api)).toHaveLength(2);
		expect(store.getSnapshot().saving).toBe(false);
	});

	it("says plainly that a change is not saved when it waited too long to be sent again", async () => {
		let now = 0;
		const { api, store, set, messages, row } = await setup(undefined, {
			now: () => now,
		});
		api.failNext.set("change", lost());
		set(7);
		await vi.waitFor(() => expect(store.getSnapshot().online).toBe(false));
		now = 2 * 3_600_000;
		window.dispatchEvent(new Event("online"));
		await settled(store);
		expect(ids(api)).toHaveLength(1);
		expect(messages).toEqual([
			"Not saved: the connection was away too long. Make the change to “Roof” again.",
		]);
		await vi.waitFor(() => expect(row()?.values[COST]).toBe(2));
	});

	it("goes on sending when its page is closed, and is the same store when it is opened again", async () => {
		const { api, store, set, id } = await setup();
		api.failNext.set("change", lost());
		set(7);
		await vi.waitFor(() => expect(store.getSnapshot().online).toBe(false));
		store.stop();
		expect(storeOf(api, DB_ID)).toBe(store);
		window.dispatchEvent(new Event("online"));
		await settled(store);
		expect(api.state.entries.get(id)?.values[COST]).toBe(7);
		expect(storeOf(api, DB_ID)).not.toBe(store);
	});

	it("asks before the tab closes while something is not saved", async () => {
		const { api, store, set } = await setup();
		const leave = () => {
			const event = new Event("beforeunload", { cancelable: true });
			window.dispatchEvent(event);
			return event.defaultPrevented;
		};
		expect(leave()).toBe(false);
		api.failNext.set("change", lost());
		set(7);
		await vi.waitFor(() => expect(store.getSnapshot().online).toBe(false));
		expect(leave()).toBe(true);
		window.dispatchEvent(new Event("online"));
		await settled(store);
		expect(leave()).toBe(false);
	});
});

describe("a change for one revision", () => {
	it("is refused when the database moved on, and says so to the one who asked", async () => {
		const { api, store, messages } = await setup();
		const rev = store.getSnapshot().rev;
		api.rev += 1;
		const done = await store.sendFor(
			[{ op: "column.delete", column: COST }],
			rev,
		);
		expect(done).toMatchObject({ ok: false });
		expect(messages).toEqual([]);
		expect(api.state.schema.columns).toHaveLength(1);
		await store.reload();
		expect(
			await store.sendFor(
				[{ op: "column.delete", column: COST }],
				store.getSnapshot().rev,
			),
		).toEqual({ ok: true });
	});
});
