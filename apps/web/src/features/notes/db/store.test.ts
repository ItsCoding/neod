import { type DbEntry, type DbSchema, orderBetween } from "@neo/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";
import { DbStore } from "./store";

const COST = "costaaaaaaaa";
const VIEW = "viewaaaaaaaa";
const schema = (): DbSchema => ({
	titleName: "Name",
	columns: [{ id: COST, name: "Cost", type: "number" }],
	views: [{ id: VIEW, name: "Table", kind: "table", sums: { [COST]: "sum" } }],
	roles: {},
});

const stores: DbStore[] = [];
afterEach(() => {
	for (const s of stores.splice(0)) s.stop();
});

async function setup(entries = [fakeEntry("Roof", { [COST]: 2 }, "1")]) {
	const api = new FakeNotesDbApi(schema(), entries);
	const messages: string[] = [];
	const store = new DbStore(api, DB_ID, {
		onMessage: (m) => messages.push(m),
	});
	stores.push(store);
	store.start();
	await vi.waitFor(() => expect(store.getSnapshot().status).toBe("ready"));
	const id = entries[0]?.id as string;
	const value = () =>
		store.getSnapshot().rows.find((r) => r.id === id)?.values[COST];
	const set = (v: unknown) =>
		store.send([{ op: "entry.set", entry: id, column: COST, value: v }]);
	return { api, store, messages, id, value, set };
}

const settled = (store: DbStore) =>
	vi.waitFor(() => expect(store.getSnapshot().saving).toBe(false));

describe("the store of a database", () => {
	it("reads the columns, the first entries and the sums", async () => {
		const { store } = await setup();
		const snapshot = store.getSnapshot();
		expect(snapshot.schema?.titleName).toBe("Name");
		expect(snapshot.rows).toHaveLength(1);
		expect(snapshot.sums[COST]).toBe(2);
		expect(snapshot.viewId).toBe(VIEW);
	});

	it("says when it cannot be read", async () => {
		const api = new FakeNotesDbApi(schema());
		api.failNext.set("get", new Error("No answer"));
		const store = new DbStore(api, DB_ID, {});
		stores.push(store);
		store.start();
		await vi.waitFor(() => expect(store.getSnapshot().status).toBe("error"));
		expect(store.getSnapshot().error).toBe("No answer");
		await store.reload();
		expect(store.getSnapshot().status).toBe("ready");
	});

	it("shows a change at once and then reads the sums again", async () => {
		const { api, store, value, set } = await setup();
		let release = () => {};
		api.holding = new Promise<void>((r) => {
			release = r;
		});
		set(7);
		expect(value()).toBe(7);
		release();
		await vi.waitFor(() => expect(store.getSnapshot().sums[COST]).toBe(7));
	});

	it("turns a date into text in the server's zone before neod has answered", async () => {
		const DATE = "dateaaaaaaaa";
		const TEXT = "textaaaaaaaa";
		// 00:30 on 16 January in Berlin, still the 15th in UTC.
		const at = Date.parse("2027-01-15T23:30:00Z");
		const api = new FakeNotesDbApi(
			{ ...schema(), columns: [{ id: DATE, name: "Due", type: "date" }] },
			[fakeEntry("Call", { [DATE]: { time: true, start: at } }, "1")],
		);
		api.zone = "Europe/Berlin";
		const store = new DbStore(api, DB_ID, {});
		stores.push(store);
		store.start();
		await vi.waitFor(() => expect(store.getSnapshot().status).toBe("ready"));
		api.holding = new Promise<void>(() => {});
		store.send([
			{
				op: "column.changeType",
				column: DATE,
				to: { id: TEXT, name: "Due", type: "text" },
			},
		]);
		expect(store.getSnapshot().rows[0]?.values[TEXT]).toMatch(
			/2027-01-16.*00:30/,
		);
	});

	it("puts a refused change back and says why", async () => {
		const { api, store, value, set, messages } = await setup();
		api.failNext.set("change", new Error("This database is full."));
		set(9);
		await settled(store);
		expect(value()).toBe(2);
		expect(messages).toEqual(["This database is full."]);
	});

	it("does not send what the rules refuse", async () => {
		const { api, value, set, messages } = await setup();
		expect(set("many")).toBe(false);
		expect(value()).toBe(2);
		expect(messages).toEqual(["This needs a number."]);
		expect(api.called("change")).toHaveLength(0);
	});

	it("undoes and redoes its own changes", async () => {
		const { store, value, set } = await setup();
		set(3);
		set(4);
		await settled(store);
		store.undo();
		await settled(store);
		expect(value()).toBe(3);
		store.undo();
		await settled(store);
		expect(value()).toBe(2);
		expect(store.getSnapshot().canUndo).toBe(false);
		store.redo();
		await settled(store);
		expect(value()).toBe(3);
		expect(store.getSnapshot().canRedo).toBe(true);
	});

	it("leaves alone, and says so, what another device changed since", async () => {
		const { api, store, value, set, id, messages } = await setup();
		set(3);
		await settled(store);
		api.remote([{ op: "entry.set", entry: id, column: COST, value: 8 }]);
		store.undo();
		await settled(store);
		expect(value()).toBe(8);
		expect(messages.at(-1)).toContain("Another device");
	});

	it("counts and sums what another device added, also when the connection goes right after", async () => {
		const { api, store } = await setup();
		const added = fakeEntry("Tap", { [COST]: 5 }, "2");
		api.remote([{ op: "entry.add", entry: added }]);
		api.online(false);
		const snapshot = store.getSnapshot();
		expect(snapshot.rows).toHaveLength(2);
		expect(snapshot.total).toBe(2);
		expect(snapshot.sums[COST]).toBe(7);
		api.remote([{ op: "entry.delete", entry: added.id, at: 1 }]);
		expect(store.getSnapshot().total).toBe(1);
		expect(store.getSnapshot().sums[COST]).toBe(2);
	});

	it("does not work out count or sums from a part of the entries", async () => {
		const entries = [1, 2, 3].map((n) =>
			fakeEntry(`E${n}`, { [COST]: n }, String(n)),
		);
		const api = new FakeNotesDbApi(schema(), entries);
		api.pageSize = 2;
		const store = new DbStore(api, DB_ID, {});
		stores.push(store);
		store.start();
		await vi.waitFor(() => expect(store.getSnapshot().status).toBe("ready"));
		expect(store.getSnapshot().total).toBe(3);
		expect(store.getSnapshot().sums[COST]).toBe(6);
	});

	it("shows what another device changes", async () => {
		const { api, store, value, id } = await setup();
		api.remote([{ op: "entry.set", entry: id, column: COST, value: 8 }]);
		expect(value()).toBe(8);
		await vi.waitFor(() => expect(store.getSnapshot().sums[COST]).toBe(8));
	});

	it("keeps the pinned entry in its place when it is gone elsewhere", async () => {
		const { api, store, id } = await setup();
		store.pin(id);
		api.remote([{ op: "entry.delete", entry: id, at: 5 }]);
		await vi.waitFor(() => expect(store.getSnapshot().total).toBe(0));
		expect(store.getSnapshot().rows.map((r) => r.id)).toEqual([id]);
		store.pin(null);
		await vi.waitFor(() => expect(store.getSnapshot().rows).toHaveLength(0));
	});

	it("reads in parts and keeps the parts read when it reads again", async () => {
		const entries = ["1", "2", "3"].map((n) => fakeEntry(n, {}, n));
		const api = new FakeNotesDbApi(schema(), entries);
		api.pageSize = 2;
		const store = new DbStore(api, DB_ID, {});
		stores.push(store);
		store.start();
		await vi.waitFor(() => expect(store.getSnapshot().rows).toHaveLength(2));
		await store.loadMore();
		expect(store.getSnapshot().rows).toHaveLength(3);
		await store.reload();
		expect(store.getSnapshot().rows).toHaveLength(3);
		expect(store.getSnapshot().hasMore).toBe(false);
	});

	it("searches all entries", async () => {
		const { store } = await setup([
			fakeEntry("Roof", {}, "1"),
			fakeEntry("Tap", {}, "2"),
		]);
		store.setQuery({ search: "tap" });
		await vi.waitFor(() =>
			expect(store.getSnapshot().rows.map((r) => r.title)).toEqual(["Tap"]),
		);
	});

	it("changes nothing when read only", async () => {
		const { api, store, set, value } = await setup();
		store.setReadOnly(true);
		expect(set(5)).toBe(false);
		expect(value()).toBe(2);
		expect(api.called("change")).toHaveLength(0);
	});

	it("knows when the connection is gone, and reads again when it is back", async () => {
		const { api, store } = await setup();
		api.online(false);
		expect(store.getSnapshot().online).toBe(false);
		const before = api.called("get").length;
		api.online(true);
		await vi.waitFor(() =>
			expect(api.called("get").length).toBeGreaterThan(before),
		);
	});

	it("reads one entry for the panel, also one the view does not show", async () => {
		const { api, store } = await setup([
			fakeEntry("Roof", {}, "1"),
			fakeEntry("Tap", {}, "2"),
		]);
		const tap = api.entryList()[1] as DbEntry;
		store.setQuery({ search: "roof" });
		await vi.waitFor(() => expect(store.getSnapshot().rows).toHaveLength(1));
		expect(await store.show(tap.id)).toBe(true);
		expect(store.getSnapshot().entry(tap.id)?.title).toBe("Tap");
		expect(await store.show("nothinghere0")).toBe(false);
	});

	it("asks for a page only after what is queued is saved", async () => {
		const { api, store, set, id } = await setup();
		let release = () => {};
		api.holding = new Promise<void>((resolve) => {
			release = resolve;
		});
		set(9);
		const made = store.openPage(id);
		await Promise.resolve();
		expect(api.called("openPage")).toHaveLength(0);
		release();
		const pageId = await made;
		expect(api.calls.map((c) => c.name).indexOf("change")).toBeLessThan(
			api.calls.map((c) => c.name).indexOf("openPage"),
		);
		expect(store.getSnapshot().entry(id)?.pageId).toBe(pageId);
	});
});

describe("undo after the own order got new keys", () => {
	it("takes back and repeats every step, on this device and on another", async () => {
		const long = (end: string) => `b${"0".repeat(97)}${end}`;
		const entries = [
			fakeEntry("A", {}, "a1"),
			fakeEntry("B", {}, long("1")),
			fakeEntry("C", {}, long("2")),
			fakeEntry("D", {}, "d1"),
			fakeEntry("E", {}, "e1"),
			fakeEntry("F", {}, "f1"),
		];
		const [, b, c, d, e, f] = entries.map((x) => x.id) as string[];
		const { api, store, messages } = await setup(entries);
		const second = new DbStore(api, DB_ID, {
			onMessage: (m) => messages.push(m),
		});
		stores.push(second);
		second.start();
		await vi.waitFor(() => expect(second.getSnapshot().status).toBe("ready"));
		const sortOf = (id: string) => api.state.entries.get(id)?.sort as string;
		const order = (of: DbStore) =>
			of
				.getSnapshot()
				.rows.map((r) => r.title)
				.join("");
		const move = async (of: DbStore, id: string, lo: string, hi: string) => {
			const sort = orderBetween(sortOf(lo), sortOf(hi));
			of.send([{ op: "entry.move", entry: id, sort }]);
			await settled(of);
			await vi.waitFor(() => expect(of.getSnapshot().rev).toBe(api.rev));
		};
		const b0 = b as string;

		// The other device puts E between B and C.
		await move(second, e as string, b0, c as string);
		const seen = [order(second)];
		await vi.waitFor(() => expect(order(store)).toBe(seen[0]));
		// This one puts entries right behind B until neod gives new keys.
		let next = e as string;
		for (let i = 0; sortOf(b0) === long("1"); i++) {
			expect(i).toBeLessThan(20);
			const moving = (i % 2 ? f : d) as string;
			await move(store, moving, b0, next);
			next = moving;
			seen.push(order(store));
		}
		expect(seen.length).toBeGreaterThan(3);

		for (let i = seen.length - 2; i >= 0; i--) {
			store.undo();
			await settled(store);
			expect(order(store)).toBe(seen[i]);
		}
		for (let i = 1; i < seen.length; i++) {
			store.redo();
			await settled(store);
			expect(order(store)).toBe(seen[i]);
		}
		for (let i = seen.length - 2; i >= 0; i--) {
			store.undo();
			await settled(store);
		}
		await vi.waitFor(() => expect(order(second)).toBe(seen[0]));
		second.undo();
		await settled(second);
		expect(order(second)).toBe("ABCDEF");
		expect(messages).toEqual([]);
	});
});

describe("an answer that is older than what is here", () => {
	it("does not put older entries back", async () => {
		const { api, store, id, value, set } = await setup();
		const change = api.change.bind(api);
		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		// neod does the change at once, its answer is slow.
		api.change = async (input) => {
			const answer = await change(input);
			await held;
			return answer;
		};
		set(7);
		await vi.waitFor(() => expect(api.rev).toBe(2));
		api.remote([{ op: "entry.set", entry: id, column: COST, value: 9 }]);
		release();
		await settled(store);
		expect(value()).toBe(9);
		expect(store.getSnapshot().rev).toBe(3);
	});
});
