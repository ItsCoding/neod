import {
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { linesOf, repoKeyOf, SnapshotIndexes } from "./snapshot-index.js";

let dir: string;
let now = 1_000_000;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-index-"));
	now = 1_000_000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const SNAP = "a".repeat(64);
const OTHER = "b".repeat(64);
const REPO = repoKeyOf("/mnt/neo/share/backups");

const node = (
	path: string,
	type: "dir" | "file" | "symlink" = "file",
	extra: Record<string, unknown> = {},
) =>
	JSON.stringify({
		message_type: "node",
		struct_type: "node",
		name: path.slice(path.lastIndexOf("/") + 1),
		type,
		path,
		size: type === "file" ? 5 : 0,
		mtime: "2026-01-02T03:04:05Z",
		...extra,
	});

function make(
	opts: Partial<ConstructorParameters<typeof SnapshotIndexes>[0]> = {},
) {
	return new SnapshotIndexes({ dir, clock: () => now, ...opts });
}

function build(
	idx: SnapshotIndexes,
	lines: string[],
	id = SNAP,
	repo = REPO,
): boolean {
	const b = idx.begin(repo, id);
	if (!b) throw new Error("no builder");
	for (const line of lines)
		if (!b.add(line)) {
			b.abort();
			return false;
		}
	b.commit();
	return true;
}

describe("the index of a snapshot", () => {
	test("answers a folder with its children and its own node", () => {
		const idx = make();
		expect(
			build(idx, [
				JSON.stringify({ message_type: "snapshot", id: SNAP }),
				node("/data", "dir"),
				node("/data/a.txt"),
				node("/data/sub", "dir"),
				node("/data/sub/b.txt"),
				node("/data/link", "symlink", { linktarget: "a.txt" }),
				"not json",
			]),
		).toBe(true);
		const top = idx.children(REPO, SNAP, "/");
		expect(top?.self).toBeNull();
		expect(top?.nodes.map((n) => n.path)).toEqual(["/data"]);
		const data = idx.children(REPO, SNAP, "/data");
		expect(data?.self?.type).toBe("dir");
		expect(data?.nodes.map((n) => [n.name, n.type, n.size, n.target])).toEqual([
			["a.txt", "file", 5, undefined],
			["link", "symlink", 0, "a.txt"],
			["sub", "dir", 0, undefined],
		]);
		expect(data?.nodes[0]?.mtime).toBe(Date.parse("2026-01-02T03:04:05Z"));
		expect(idx.children(REPO, SNAP, "/data/sub")?.nodes).toHaveLength(1);
		expect(idx.children(REPO, SNAP, "/data/none")).toEqual({
			self: null,
			nodes: [],
			more: false,
		});
	});

	test("a snapshot without an index, another repository or a bad id has none", () => {
		const idx = make();
		build(idx, [node("/x")]);
		expect(idx.children(REPO, OTHER, "/")).toBeNull();
		expect(idx.children(repoKeyOf("/other"), SNAP, "/")).toBeNull();
		expect(idx.children(REPO, "../etc/passwd", "/")).toBeNull();
		expect(idx.begin(REPO, "../etc/passwd")).toBeNull();
		expect(idx.has(REPO, SNAP)).toBe(true);
	});

	test("nothing is visible before commit, and an aborted build leaves nothing", () => {
		const idx = make();
		const b = idx.begin(REPO, SNAP);
		b?.add(node("/x"));
		expect(idx.has(REPO, SNAP)).toBe(false);
		b?.abort();
		expect(idx.has(REPO, SNAP)).toBe(false);
		expect(readdirSync(join(dir, REPO))).toEqual([]);
	});

	test("more entries than the cap: the build says stop, and no index is left", () => {
		const idx = make({ maxEntries: 3 });
		expect(build(idx, [node("/a"), node("/b"), node("/c"), node("/d")])).toBe(
			false,
		);
		expect(idx.has(REPO, SNAP)).toBe(false);
		expect(readdirSync(join(dir, REPO))).toEqual([]);
		// exactly the cap is fine
		expect(build(idx, [node("/a"), node("/b"), node("/c")])).toBe(true);
	});

	test("a folder with more children than the limit says so", () => {
		const idx = make();
		const lines = [node("/big", "dir")];
		for (let i = 0; i < 20_005; i += 1) lines.push(node(`/big/f${i}`));
		build(idx, lines);
		const out = idx.children(REPO, SNAP, "/big");
		expect(out?.nodes).toHaveLength(20_000);
		expect(out?.more).toBe(true);
	});

	test("the files and folders are private to neod", () => {
		const idx = make();
		build(idx, [node("/x")]);
		expect(statSync(dir).mode & 0o777).toBe(0o700);
		expect(statSync(join(dir, REPO)).mode & 0o777).toBe(0o700);
		expect(statSync(join(dir, REPO, `${SNAP}.db`)).mode & 0o777).toBe(0o600);
	});

	test("a damaged file is thrown away and reads as no index", () => {
		const errors: string[] = [];
		const idx = make({ onError: (what) => errors.push(what) });
		build(idx, [node("/x")]);
		const file = join(dir, REPO, `${SNAP}.db`);
		rmSync(file);
		// not an sqlite file
		const bad = idx.begin(REPO, SNAP);
		bad?.abort();
		const garbage = join(dir, REPO, `${SNAP}.db`);
		writeFileSync(garbage, "this is not a database at all");
		expect(idx.children(REPO, SNAP, "/")).toBeNull();
		expect(errors).toHaveLength(1);
		expect(idx.has(REPO, SNAP)).toBe(false);
	});

	test("too big is remembered", () => {
		const idx = make();
		expect(idx.tooBig(REPO, SNAP)).toBe(false);
		idx.markTooBig(REPO, SNAP);
		expect(idx.tooBig(REPO, SNAP)).toBe(true);
		expect(make().tooBig(REPO, SNAP)).toBe(true);
	});
});

describe("clearing out", () => {
	test("indexes of snapshots that are gone are removed, the others stay", () => {
		const idx = make();
		build(idx, [node("/x")], SNAP);
		build(idx, [node("/y")], OTHER);
		idx.markTooBig(REPO, "c".repeat(64));
		const removed = idx.prune({ repo: REPO, ids: new Set([SNAP]) });
		expect(removed).toBe(2);
		expect(idx.has(REPO, SNAP)).toBe(true);
		expect(idx.has(REPO, OTHER)).toBe(false);
		expect(idx.tooBig(REPO, "c".repeat(64))).toBe(false);
	});

	test("the least recently used go first when the folder is over its size", () => {
		const big = make();
		const lines = (n: number) =>
			Array.from({ length: n }, (_, i) => node(`/dir/file-${i}`));
		build(big, lines(200), SNAP);
		build(big, lines(200), OTHER);
		const size = statSync(join(dir, REPO, `${SNAP}.db`)).size;
		// SNAP is the older use
		const old = new Date(Date.now() - 3_600_000);
		utimesSync(join(dir, REPO, `${SNAP}.db`), old, old);
		const small = make({ maxBytes: Math.floor(size * 1.5) });
		expect(small.prune(null)).toBe(1);
		expect(small.has(REPO, SNAP)).toBe(false);
		expect(small.has(REPO, OTHER)).toBe(true);
	});

	test("a snapshot that alone is over the size is not kept", () => {
		const idx = make({ maxBytes: 1000 });
		build(
			idx,
			Array.from({ length: 200 }, (_, i) => node(`/f${i}`)),
		);
		expect(idx.has(REPO, SNAP)).toBe(false);
		expect(idx.tooBig(REPO, SNAP)).toBe(true);
	});
});

describe("lines of a stream", () => {
	async function* chunks(...parts: (string | Buffer)[]) {
		for (const p of parts) yield Buffer.from(p);
	}
	const all = async (it: AsyncIterable<string>) => {
		const out: string[] = [];
		for await (const l of it) out.push(l);
		return out;
	};

	test("lines are rejoined across chunks, a letter cut in the middle stays whole", async () => {
		const euro = Buffer.from("€");
		expect(
			await all(
				linesOf(
					chunks(
						"ab",
						"c\nde",
						"f\n",
						euro.subarray(0, 1),
						euro.subarray(1),
						"\nlast",
					),
				),
			),
		).toEqual(["abc", "def", "€", "last"]);
	});

	test("a line over the limit is dropped, the lines around it stay", async () => {
		expect(
			await all(
				linesOf(chunks("ok\n", "x".repeat(50), "y".repeat(50), "\nnext\n"), 40),
			),
		).toEqual(["ok", "next"]);
	});
});
