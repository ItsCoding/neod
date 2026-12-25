import { type DbEntry, type DbSchema, orderBetween } from "@neo/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "../fake-db-api";
import { DbStore } from "../store";
import { groupsNow } from "./board-model";

const STATUS = "status000001";
const BOARD = "board0000001";
const TABLE = "table0000001";
const schema = (): DbSchema => ({
	titleName: "Name",
	columns: [
		{
			id: STATUS,
			name: "Status",
			type: "choice",
			options: [
				{ id: "idea00000001", name: "Idea", colour: "gray" },
				{ id: "done00000001", name: "Done", colour: "green" },
			],
		},
	],
	views: [
		{ id: BOARD, name: "Board", kind: "board", groupBy: STATUS },
		{ id: TABLE, name: "Table", kind: "table" },
	],
	roles: {},
});

function entries(ideas: number, done = 0): DbEntry[] {
	let sort: string | null = null;
	return Array.from({ length: ideas + done }, (_, i) => {
		sort = orderBetween(sort, null);
		const value = i < ideas ? "idea00000001" : "done00000001";
		return fakeEntry(`E${i + 1}`, { [STATUS]: value }, sort);
	});
}

const stores: DbStore[] = [];
afterEach(() => {
	for (const s of stores.splice(0)) s.stop();
});

async function setup(list: DbEntry[]) {
	const api = new FakeNotesDbApi(schema(), list);
	const store = new DbStore(api, DB_ID, {});
	stores.push(store);
	store.start();
	await vi.waitFor(() => expect(store.getSnapshot().status).toBe("ready"));
	const groups = () => {
		const s = store.getSnapshot();
		return groupsNow({
			schema: s.schema as DbSchema,
			column: (s.schema as DbSchema).columns[0] as never,
			rows: s.rows,
			read: s.board,
			sorts: [],
			ctx: { timeZone: "UTC", now: 0 },
		});
	};
	const shape = () =>
		groups().map((g) => [g.name, g.count, g.entries.length, g.more]);
	return { api, store, groups, shape };
}

describe("the store behind a board", () => {
	it("reads 50 of each group and more of one on demand", async () => {
		const { api, store, shape } = await setup(entries(120, 60));
		expect(shape()).toEqual([
			["Idea", 120, 50, true],
			["Done", 60, 50, true],
		]);
		expect(api.called("entries")[0]).toMatchObject({ perGroup: 50 });
		await store.loadGroup("idea00000001");
		expect(shape()).toEqual([
			["Idea", 120, 100, true],
			["Done", 60, 50, true],
		]);
		// Reading again reads as many as are shown.
		await store.reload();
		expect(shape()).toEqual([
			["Idea", 120, 100, true],
			["Done", 60, 50, true],
		]);
		await store.loadGroup("done00000001");
		await store.loadGroup("done00000001");
		expect(shape()[1]).toEqual(["Done", 60, 60, false]);
	});

	it("moves a card and the counts at once, before neod answers", async () => {
		const list = entries(70);
		const { api, store, shape } = await setup(list);
		let release = () => {};
		api.holding = new Promise<void>((r) => {
			release = r;
		});
		store.send([
			{
				op: "entry.set",
				entry: list[0]?.id as string,
				column: STATUS,
				value: "done00000001",
			},
		]);
		expect(shape()).toEqual([
			["Idea", 69, 49, true],
			["Done", 1, 1, false],
		]);
		release();
		// neod has it: the group is filled up again from what follows.
		await vi.waitFor(() =>
			expect(shape()).toEqual([
				["Idea", 69, 50, true],
				["Done", 1, 1, false],
			]),
		);
	});

	it("reads as a table again after a change of kind, and as a board once more", async () => {
		const { store, shape } = await setup(entries(3, 1));
		store.setQuery({ viewId: TABLE });
		await vi.waitFor(() => {
			expect(store.getSnapshot().settled).toBe(true);
			expect(store.getSnapshot().rows).toHaveLength(4);
		});
		expect(store.getSnapshot().board).toBeUndefined();
		store.send([
			{
				op: "view.change",
				view: TABLE,
				patch: { kind: "board", groupBy: STATUS },
			},
		]);
		await vi.waitFor(() =>
			expect(store.getSnapshot().board?.groups).toHaveLength(3),
		);
		expect(shape()).toEqual([
			["Idea", 3, 3, false],
			["Done", 1, 1, false],
		]);
	});

	it("follows what another window does to a card", async () => {
		const list = entries(60);
		const { api, shape } = await setup(list);
		api.remote([
			{
				op: "entry.set",
				entry: list[1]?.id as string,
				column: STATUS,
				value: "done00000001",
			},
		]);
		await vi.waitFor(() =>
			expect(shape()).toEqual([
				["Idea", 59, 50, true],
				["Done", 1, 1, false],
			]),
		);
		api.purge(list[0]?.id as string);
		await vi.waitFor(() => expect(shape()[0]).toEqual(["Idea", 58, 50, true]));
	});
});
