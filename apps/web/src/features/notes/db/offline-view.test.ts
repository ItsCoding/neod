import type { DbSchema } from "@neo/shared";
import { TRPCClientError } from "@trpc/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";
import { ReadAnswers } from "./offline-view";
import { DbStore } from "./store";

const COST = "costaaaaaaaa";
const ALL = "viewaaaaaaaa";
const CHEAP = "viewbbbbbbbb";
const schema: DbSchema = {
	titleName: "Name",
	columns: [{ id: COST, name: "Cost", type: "number" }],
	views: [
		{ id: ALL, name: "Table", kind: "table", sums: { [COST]: "sum" } },
		{
			id: CHEAP,
			name: "Cheap",
			kind: "table",
			filter: {
				match: "all",
				conditions: [{ column: COST, op: "lt", value: 5 }],
			},
			sorts: [{ column: COST, dir: "asc" }],
			sums: { [COST]: "sum" },
		},
	],
	roles: {},
};

const stores: DbStore[] = [];
afterEach(() => {
	for (const s of stores.splice(0)) s.stop();
});

async function setup(pageSize = 100) {
	const api = new FakeNotesDbApi(schema, [
		fakeEntry("Roof", { [COST]: 9 }, "1"),
		fakeEntry("Tap", { [COST]: 3 }, "2"),
		fakeEntry("Lamp", { [COST]: 1 }, "3"),
	]);
	api.pageSize = pageSize;
	const store = new DbStore(api, DB_ID, {});
	stores.push(store);
	store.start();
	await vi.waitFor(() => expect(store.getSnapshot().status).toBe("ready"));
	const names = () => store.getSnapshot().rows.map((r) => r.title);
	const read = api.entries.bind(api);
	const offline = () => {
		api.entries = () => Promise.reject(new TRPCClientError("Failed to fetch"));
		store.setOnline(false);
	};
	const online = () => {
		api.entries = read;
		store.setOnline(true);
	};
	return { api, store, names, offline, online };
}

describe("another question without a connection", () => {
	it("is answered from the rows here when they are all of them", async () => {
		const { store, names, offline } = await setup();
		offline();
		store.setQuery({ viewId: CHEAP });
		expect(names()).toEqual(["Lamp", "Tap"]);
		expect(store.getSnapshot().sums[COST]).toBe(4);
		expect(store.getSnapshot().total).toBe(2);
		expect(store.getSnapshot().unread).toBe(false);
		store.setQuery({ search: "ta" });
		expect(names()).toEqual(["Tap"]);
		store.setQuery({ viewId: ALL });
		expect(names()).toEqual(["Roof", "Tap", "Lamp"]);
	});

	it("says it cannot be read when rows are missing, and keeps what was read", async () => {
		const { store, names, offline, online } = await setup(2);
		offline();
		store.setQuery({ viewId: CHEAP });
		expect(names()).toEqual([]);
		await vi.waitFor(() => expect(store.getSnapshot().unread).toBe(true));
		store.setQuery({ viewId: ALL });
		expect(names()).toEqual(["Roof", "Tap"]);
		expect(store.getSnapshot().unread).toBe(false);
		expect(store.getSnapshot().hasMore).toBe(true);
		store.setQuery({ search: "la" });
		expect(names()).toEqual([]);
		expect(store.getSnapshot().unread).toBe(true);
		online();
		await vi.waitFor(() => expect(names()).toEqual(["Lamp"]));
		expect(store.getSnapshot().unread).toBe(false);
	});

	it("is said also when the loss of the connection is noticed only by the read", async () => {
		const { api, store } = await setup(2);
		api.entries = () => Promise.reject(new TRPCClientError("Failed to fetch"));
		store.setQuery({ viewId: CHEAP });
		await vi.waitFor(() => expect(store.getSnapshot().unread).toBe(true));
	});
});

it("keeps only the last few answers", () => {
	const read = new ReadAnswers();
	const ask = (search: string) => ({ viewId: null, search });
	const answer = {
		list: [],
		page: { total: 0, next: null, sums: {} },
		sumsFor: {},
	};
	for (let i = 0; i < 40; i++) read.remember(ask(`s${i}`), 1, answer, 5);
	const kept = (search: string) =>
		read.answer(ask(search), 1, schema, { timeZone: "UTC", now: 0 });
	expect(kept("s39")).not.toBeNull();
	expect(kept("s20")).not.toBeNull();
	expect(kept("s19")).toBeNull();
});
