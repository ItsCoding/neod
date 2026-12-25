// What a store keeps of a grouped view (a board, a to-do list) when another view is asked for.
import { type DbEntry, type DbSchema, orderBetween } from "@neo/shared";
import { TRPCClientError } from "@trpc/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";
import { DbStore } from "./store";

const AREA = "area00000001";
const ROOF = "roof00000001";
const HALL = "hall00000001";
const DONE = "donecol00001";
const DUE = "duecol000001";
const BOARD = "board0000001";
const TODO = "todo00000001";
const TABLE = "table0000001";

const schema = (): DbSchema => ({
	titleName: "Name",
	columns: [
		{
			id: AREA,
			name: "Area",
			type: "choices",
			options: [
				{ id: ROOF, name: "Roof", colour: "gray" },
				{ id: HALL, name: "Hall", colour: "blue" },
			],
		},
		{ id: DONE, name: "Done", type: "checkbox" },
		{ id: DUE, name: "Due", type: "date" },
	],
	views: [
		{ id: BOARD, name: "Board", kind: "board", groupBy: AREA },
		{ id: TODO, name: "To do", kind: "todo" },
		{ id: TABLE, name: "Table", kind: "table" },
	],
	roles: { done: { column: DONE }, due: { column: DUE } },
});

function entries(count: number, values: (i: number) => DbEntry["values"]) {
	let sort: string | null = null;
	return Array.from({ length: count }, (_, i) => {
		sort = orderBetween(sort, null);
		return fakeEntry(`E${i + 1}`, values(i), sort);
	});
}

const stores: DbStore[] = [];
afterEach(() => {
	for (const s of stores.splice(0)) s.stop();
});

async function setup(list: DbEntry[], viewId = BOARD) {
	const api = new FakeNotesDbApi(schema(), list);
	const store = new DbStore(api, DB_ID, { lightFrom: 10 });
	stores.push(store);
	store.showView(viewId);
	store.start();
	await vi.waitFor(() => expect(store.getSnapshot().status).toBe("ready"));
	const read = api.entries.bind(api);
	const offline = () => {
		api.entries = () => Promise.reject(new TRPCClientError("Failed to fetch"));
		store.setOnline(false);
	};
	const titles = () => store.getSnapshot().rows.map((e) => e.title);
	return { api, store, offline, read, titles };
}

describe("a board of several choices, then without a connection", () => {
	it("has every entry once in the table, with the right count", async () => {
		const { store, offline, titles } = await setup(
			entries(3, () => ({ [AREA]: [ROOF, HALL] })),
		);
		offline();
		store.setQuery({ viewId: TABLE });
		expect(titles()).toEqual(["E1", "E2", "E3"]);
		expect(store.getSnapshot().total).toBe(3);
		expect(store.getSnapshot().unread).toBe(false);
	});

	it("never takes a part for all of them, also when it is as long as all", async () => {
		// Read: 50 under Roof and 50 under Hall, 100 lines of 100 entries, of which 50 are not read.
		const { store, offline } = await setup(
			entries(100, (i) => ({ [AREA]: i < 50 ? [ROOF, HALL] : [ROOF] })),
		);
		offline();
		store.setQuery({ viewId: TABLE });
		expect(store.getSnapshot().unread).toBe(true);
	});
});

describe("a to-do view that becomes a table", () => {
	it("does not show the part read for the list as if it were all", async () => {
		const { api, store } = await setup(
			entries(150, () => ({})),
			TODO,
		);
		expect(store.getSnapshot().rows).toHaveLength(100);
		api.remote([{ op: "view.change", view: TODO, patch: { kind: "table" } }]);
		await vi.waitFor(() => expect(store.getSnapshot().due).toBeNull());
		await vi.waitFor(() => {
			const now = store.getSnapshot();
			expect([now.rows.length, now.total, now.hasMore]).toEqual([
				100,
				150,
				true,
			]);
		});
	});
});
