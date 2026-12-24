// Whether the server holds all of a document: asked after every pause in typing, so it may not take longer on a page with a
// long past.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { serverHolds } from "./collab";

/** The first way, range against every range: slow on a long past, but plain. It only lives here. */
function slowly(doc: Y.Doc, answer: Uint8Array): boolean {
	const theirs = Y.decodeUpdate(answer);
	const ends = new Map<number, number>();
	for (const struct of theirs.structs) {
		if (struct instanceof Y.Skip) continue;
		const { client, clock } = struct.id;
		ends.set(client, Math.max(ends.get(client) ?? 0, clock + struct.length));
	}
	for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(doc)))
		if ((ends.get(client) ?? 0) < clock) return false;
	const mine = Y.decodeUpdate(
		Y.encodeStateAsUpdate(doc, Y.encodeStateVector(doc)),
	).ds;
	for (const [client, items] of mine.clients)
		for (const item of items)
			for (let at = item.clock; at < item.clock + item.len; at++)
				if (
					!(theirs.ds.clients.get(client) ?? []).some(
						(r) => r.clock <= at && at < r.clock + r.len,
					)
				)
					return false;
	return true;
}

/** What the server answers to "all but the last change of each writer". */
function answerOf(server: Y.Doc, mine: Y.Doc): Uint8Array {
	const asked = new Map(Y.decodeStateVector(Y.encodeStateVector(mine)));
	for (const [client, clock] of asked) asked.set(client, clock - 1);
	const out = Y.encodeStateAsUpdate(server, encodeVector(asked));
	return out;
}

function encodeVector(vector: Map<number, number>): Uint8Array {
	const bytes: number[] = [];
	const push = (n: number) => {
		while (n > 127) {
			bytes.push((n % 128) | 128);
			n = Math.floor(n / 128);
		}
		bytes.push(n);
	};
	push(vector.size);
	for (const [client, clock] of vector) {
		push(client);
		push(clock);
	}
	return new Uint8Array(bytes);
}

function random(seed: number) {
	let s = seed;
	return (below: number) => {
		s = (s * 48271) % 2147483647;
		return s % below;
	};
}

describe("whether the server holds the page", () => {
	it("answers as the slow way does, for many random pages", () => {
		const seen = { true: 0, false: 0 };
		for (let seed = 1; seed <= 400; seed++) {
			const next = random(seed);
			const mine = new Y.Doc();
			const server = new Y.Doc();
			const other = new Y.Doc();
			const sync = (from: Y.Doc, to: Y.Doc) =>
				Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
			const edit = (doc: Y.Doc) => {
				const text = doc.getText("t");
				if (text.length > 3 && next(2) === 0) {
					const at = next(text.length - 1);
					text.delete(at, 1 + next(Math.min(4, text.length - at - 1)));
				} else text.insert(next(text.length + 1), "abcd".slice(0, 1 + next(4)));
			};
			for (let step = 0; step < 30; step++) {
				const doc = next(2) === 0 ? mine : other;
				edit(doc);
				if (next(4) === 0) sync(other, mine);
				if (next(4) === 0) sync(mine, other);
			}
			sync(mine, server);
			for (let step = next(4); step > 0; step--) edit(mine);
			const answer = answerOf(server, mine);
			const expected = slowly(mine, answer);
			expect(serverHolds(mine, answer), `seed ${seed}`).toBe(expected);
			seen[`${expected}`]++;
		}
		expect(seen.true).toBeGreaterThan(20);
		expect(seen.false).toBeGreaterThan(20);
	});

	it("is quick on a page with 50,000 old changes", () => {
		const doc = new Y.Doc();
		const text = doc.getText("t");
		text.insert(0, "x".repeat(100_000));
		doc.transact(() => {
			for (let at = 49_999; at >= 0; at--) text.delete(at * 2, 1);
		});
		const server = new Y.Doc();
		Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
		const answer = answerOf(server, doc);
		const from = performance.now();
		expect(serverHolds(doc, answer)).toBe(true);
		const took = performance.now() - from;
		console.log(`serverHolds, 50,000 old changes: ${took.toFixed(1)} ms`);
		// The goal is 20 ms; five times that, so that a busy computer does not fail.
		expect(took).toBeLessThan(100);
	}, 120_000);
});
