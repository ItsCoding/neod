// A page with much unsent text, or much on it, opens without freezing the tab; and the quick comparison of ranges says
// what the first, letter by letter, way said.
import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createKeeper, fits, setPlace } from "./unsent";

const NOTE = "n00000000001";
const root = (doc: Y.Doc) => doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
const vector = (doc: Y.Doc) => Y.decodeStateVector(Y.encodeStateVector(doc));
const copy = (doc: Y.Doc) => {
	const made = new Y.Doc();
	Y.applyUpdate(made, Y.encodeStateAsUpdate(doc));
	return made;
};
function block(doc: Y.Doc, text: string) {
	const made = new Y.XmlText();
	root(doc).insertEmbed(root(doc).length, made);
	made.insert(0, text);
	return made;
}
function line(into: Y.XmlText, text: string) {
	const made = new Y.XmlText();
	into.insertEmbed(into.length, made);
	made.insert(0, text);
	return made;
}
/** A block that holds blocks. */
function tab(into: Y.XmlText, text: string) {
	const made = new Y.XmlText();
	into.insertEmbed(into.length, made);
	made.setAttribute("type", "tab");
	line(made, text);
}
const every = (
	of: Y.XmlText,
): { parent: Y.XmlText; index: number; node: Y.XmlText }[] =>
	(of.toDelta() as { insert: unknown }[]).flatMap(({ insert }, index) =>
		insert instanceof Y.XmlText
			? [{ parent: of, index, node: insert }, ...every(insert)]
			: [],
	);
const timed = (run: () => unknown) => {
	const from = performance.now();
	run();
	return performance.now() - from;
};

/** A keeper of `doc`, which has from the server what `server` holds. */
function keeper(doc: Y.Doc, server: Y.Doc) {
	const made = createKeeper(doc, NOTE);
	made.serverHas(vector(server), true);
	return made;
}

/** Times writing the copy of what `edit` types, and opening the page with it again. */
function measure(server: Y.Doc, edit: (doc: Y.Doc) => void) {
	const typing = copy(server);
	const first = keeper(typing, server);
	typing.on("update", () => first.typed());
	edit(typing);
	const write = timed(() => first.store());
	const opened = copy(server);
	const second = keeper(opened, server);
	let loaded = false;
	const load = timed(() => {
		loaded = second.load();
	});
	expect(loaded).toBe(true);
	expect(root(opened).toDelta().length).toBe(root(typing).toDelta().length);
	return { write, load };
}

beforeEach(() => {
	localStorage.clear();
	setPlace("neod-one");
});

describe("the time of the kept copy", () => {
	it("is small for 200,000 unsent letters in 2,000 pieces", () => {
		const server = new Y.Doc();
		block(server, "");
		const { write, load } = measure(server, (doc) => {
			const text = (root(doc).toDelta() as { insert: Y.XmlText }[])[0]
				?.insert as Y.XmlText;
			// In front each time: the pieces stay apart.
			doc.transact(() => {
				for (let i = 0; i < 2000; i++) text.insert(0, "abcde ".repeat(17));
			});
		});
		// The goal is 1 s; five times that, so that a busy computer does not fail.
		expect(write).toBeLessThan(5000);
		expect(load).toBeLessThan(5000);
	}, 300_000);

	it("is small for one letter on a page of 1 MB with 5,000 blocks", () => {
		const server = new Y.Doc();
		server.transact(() => {
			for (let i = 0; i < 5000; i++) block(server, "words ".repeat(33));
		});
		const { write, load } = measure(server, (doc) => {
			const text = (root(doc).toDelta() as { insert: Y.XmlText }[])[2500]
				?.insert as Y.XmlText;
			text.insert(3, "Z");
		});
		// The goal is 50 ms.
		expect(write).toBeLessThan(250);
		expect(load).toBeLessThan(250);
	}, 300_000);

	it("is small for blocks taken away on a page of 5,000 blocks in tabs, with a long past", () => {
		const server = new Y.Doc();
		server.transact(() => {
			for (let i = 0; i < 1000; i++) {
				tab(root(server), "words ".repeat(33));
				const holder = every(root(server)).at(-2)?.node as Y.XmlText;
				for (let n = 0; n < 4; n++) line(holder, "words ".repeat(33));
			}
		});
		// many places deleted before, so that the copy's list has many ranges
		server.transact(() => {
			for (const { node } of every(root(server)))
				if (node.getAttribute("type") !== "tab") node.delete(3, 1);
		});
		const { load } = measure(server, (doc) => {
			root(doc).delete(0, 500);
		});
		expect(load).toBeLessThan(1000);
	}, 300_000);
});

type Struct = {
	id: { client: number; clock: number };
	length: number;
	content?: { str?: string };
};

/** The letters that are there to read, by their place; letter by letter and only for the test. */
function letters(of: Y.Doc | Y.XmlText): Set<string> {
	const found = new Set<string>();
	type Item = Struct & {
		deleted: boolean;
		right: Item | null;
		content: { str?: string; type?: object };
	};
	const walk = (type: object) => {
		let item = (type as unknown as { _start: Item | null })._start;
		for (; item; item = item.right) {
			if (item.deleted) continue;
			if (item.content.str !== undefined)
				for (let i = 0; i < item.length; i++)
					found.add(`${item.id.client}:${item.id.clock + i}`);
			else if (item.content.type) walk(item.content.type);
		}
	};
	walk(of instanceof Y.Doc ? root(of) : of);
	return found;
}

function slowly(
	doc: Y.Doc,
	server: ReadonlyMap<number, number>,
	record: { base: [number, number][]; update: string },
): boolean {
	const has = new Map(server);
	for (const [client, clock] of vector(doc))
		has.set(client, Math.max(clock, has.get(client) ?? 0));
	if (record.base.some(([client, clock]) => (has.get(client) ?? 0) < clock))
		return false;
	const update = Buffer.from(record.update, "base64");
	const trial = copy(doc);
	Y.applyUpdate(trial, update);
	if (trial.store.pendingStructs || trial.store.pendingDs) return false;
	const there = letters(trial);
	const { structs, ds } = Y.decodeUpdate(update);
	const named = (client: number, at: number) =>
		(ds.clients.get(client) ?? []).some(
			(d) => d.clock <= at && at < d.clock + d.len,
		);
	// A block the copy takes away, at any depth, with a letter in it that it does not name: somebody else wrote that.
	const unseen = (of: Y.XmlText, going: boolean): boolean =>
		(of.toDelta() as { insert: unknown }[]).some(({ insert }) => {
			if (!(insert instanceof Y.XmlText)) return false;
			const { id } = (insert as unknown as { _item: Struct })._item;
			const goes = going || named(id.client, id.clock);
			return unseen(insert, goes);
		}) ||
		(going &&
			[...letters(of)].some((at) => {
				const [client, clock] = at.split(":").map(Number) as [number, number];
				return !named(client, clock);
			}));
	if (unseen(root(doc), false)) return false;
	for (const struct of structs as unknown as Struct[]) {
		if (struct.content?.str === undefined) continue;
		const { client, clock } = struct.id;
		for (
			let at = Math.max(clock, has.get(client) ?? 0);
			at < clock + struct.length;
			at++
		)
			if (
				!there.has(`${client}:${at}`) &&
				!(ds.clients.get(client) ?? []).some(
					(d) => d.clock <= at && at < d.clock + d.len,
				)
			)
				return false;
	}
	return true;
}

describe("whether a copy still fits a page", () => {
	it("is answered as letter by letter, for many random documents", () => {
		const seen = { true: 0, false: 0 };
		for (let seed = 1; seed <= 300; seed++) {
			let s = seed;
			const next = (n: number) => {
				s = (s * 48271) % 2147483647;
				return s % n;
			};
			const server = new Y.Doc();
			for (let i = 0; i < 3; i++) block(server, "start ");
			tab(root(server), "start ");
			const mine = copy(server);
			const other = copy(server);
			const edit = (doc: Y.Doc) => {
				const all = every(root(doc));
				const lines = all.filter((b) => b.node.getAttribute("type") !== "tab");
				const holders = all.filter(
					(b) => b.node.getAttribute("type") === "tab",
				);
				const text = lines[next(lines.length || 1)]?.node;
				const action = next(14);
				const gone = all[next(all.length || 1)];
				if (action === 0 && gone && all.length > 1)
					gone.parent.delete(gone.index, 1);
				else if (action === 1 || !text) block(doc, "new ");
				else if (action === 2) tab(root(doc), "in ");
				else if (action === 3 && holders.length > 0)
					line(holders[next(holders.length)]?.node as Y.XmlText, "more ");
				else if (action < 7 && text.length > 1) {
					const from = next(text.length - 1);
					text.delete(from, 1 + next(Math.min(3, text.length - from - 1)));
				} else text.insert(next(text.length + 1), "xyz".slice(0, 1 + next(3)));
			};
			const base = vector(server);
			for (let step = next(12) + 1; step > 0; step--) edit(mine);
			for (let step = next(4); step > 0; step--) edit(other);
			const bytes = Y.encodeStateAsUpdate(mine, Y.encodeStateVector(server));
			const record = {
				v: 2 as const,
				base: [...base],
				update: Buffer.from(bytes).toString("base64"),
				text: "",
				at: 1,
			};
			const now = copy(server);
			Y.applyUpdate(now, Y.encodeStateAsUpdate(other));
			const expected = slowly(now, vector(now), record);
			expect(fits(now, vector(now), record), `seed ${seed}`).toBe(expected);
			seen[`${expected}`]++;
		}
		expect(seen.true).toBeGreaterThan(10);
		expect(seen.false).toBeGreaterThan(10);
	}, 60_000);
});
