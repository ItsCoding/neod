import { afterEach, describe, expect, test } from "vitest";
import { fixtureProbe } from "./fixtures.js";
import { pathKey, type ScannedFile } from "./store.js";
import { mediaRig } from "./test-support.js";
import { verdictOf } from "./tv-profile.js";

const rigs: Array<() => void> = [];
afterEach(() => {
	for (const c of rigs.splice(0)) c();
});
function rig() {
	const r = mediaRig();
	rigs.push(r.close);
	return r;
}

const probe = fixtureProbe("av1-hdr10");
const file = (
	relPath: string,
	over: Partial<ScannedFile> = {},
): ScannedFile => ({
	stack: "jellyfin",
	bindHost: "/mnt/neo/movies",
	relPath,
	size: 100,
	mtimeMs: 5,
	probe,
	verdict: verdictOf(probe),
	status: "needs",
	...over,
});

describe("MediaStore", () => {
	test("upsert inserts, lists in path order and round-trips the probe and verdict", () => {
		const { store } = rig();
		store.upsert(file("b/B.mkv"));
		store.upsert(file("a/A.mkv"));
		store.upsert(file("x/X.mkv", { stack: "other" }));
		const rows = store.list("jellyfin");
		expect(rows.map((r) => r.relPath)).toEqual(["a/A.mkv", "b/B.mkv"]);
		expect(rows[0]).toMatchObject({
			bindHost: "/mnt/neo/movies",
			size: 100,
			mtimeMs: 5,
			status: "needs",
			statusDetail: null,
			progress: null,
			queuedAt: null,
			partJob: null,
		});
		expect(rows[0]?.probe).toEqual(probe);
		expect(rows[0]?.verdict.kind).toBe("video");
		expect(store.get(rows[0]?.id ?? "")?.relPath).toBe("a/A.mkv");
		expect(store.get("nope")).toBeNull();
	});

	test("upsert of the same path updates the row and resets a finished status", () => {
		const { store } = rig();
		const first = store.upsert(file("a/A.mkv"));
		store.update(first.id, { status: "failed", statusDetail: "boom" });
		const again = store.upsert(file("a/A.mkv", { size: 200, status: "needs" }));
		expect(again.id).toBe(first.id);
		expect(again).toMatchObject({
			size: 200,
			status: "needs",
			statusDetail: null,
		});
		expect(store.list("jellyfin")).toHaveLength(1);
	});

	test("a queued or converting row keeps its status and place when the file is probed again", () => {
		const { store } = rig();
		const a = store.upsert(file("a/A.mkv"));
		const b = store.upsert(file("b/B.mkv"));
		store.queue([a.id, b.id]);
		store.update(b.id, { status: "converting", progress: 0.4 });
		store.upsert(file("a/A.mkv", { size: 300, status: "plays" }));
		store.upsert(file("b/B.mkv", { size: 300, status: "plays" }));
		expect(store.get(a.id)).toMatchObject({ status: "queued", size: 300 });
		expect(store.get(a.id)?.queuedAt).not.toBeNull();
		expect(store.get(b.id)).toMatchObject({
			status: "converting",
			progress: 0.4,
		});
	});

	test("the queue is oldest first and resets go back to needs", () => {
		const { store } = rig();
		const ids = ["a", "b", "c"].map(
			(n) => store.upsert(file(`${n}/${n}.mkv`)).id,
		);
		store.queue([ids[2] as string, ids[0] as string]);
		expect(store.nextQueued("jellyfin")?.id).toBe(ids[2]);
		store.update(ids[2] as string, { status: "converting" });
		expect(store.nextQueued("jellyfin")?.id).toBe(ids[0]);
		expect(store.resetQueued("jellyfin")).toBe(1);
		expect(store.nextQueued("jellyfin")).toBeNull();
		expect(store.get(ids[2] as string)?.status).toBe("converting");
		expect(store.resetActive()).toBe(1);
		expect(store.list("jellyfin").map((r) => r.status)).toEqual([
			"needs",
			"needs",
			"needs",
		]);
	});

	test("getMany keeps the order of the ids and drops other stacks' rows", () => {
		const { store } = rig();
		const a = store.upsert(file("a/A.mkv"));
		const o = store.upsert(file("o/O.mkv", { stack: "other" }));
		const b = store.upsert(file("b/B.mkv"));
		expect(
			store.getMany("jellyfin", [b.id, o.id, "zz", a.id]).map((r) => r.id),
		).toEqual([b.id, a.id]);
		expect(store.getMany("jellyfin", [])).toEqual([]);
	});

	test("prune drops missing files of walked binds and rows of binds the stack no longer has, and keeps unwalked binds", () => {
		const { store } = rig();
		store.upsert(file("a/A.mkv"));
		store.upsert(file("b/B.mkv"));
		store.upsert(file("c/C.mkv", { bindHost: "/mnt/neo/other" }));
		store.upsert(file("d/D.mkv", { bindHost: "/mnt/neo/gone" }));
		const removed = store.prune("jellyfin", {
			currentBinds: ["/mnt/neo/movies", "/mnt/neo/other"],
			walkedBinds: ["/mnt/neo/movies"],
			seen: new Set([pathKey("/mnt/neo/movies", "a/A.mkv")]),
		});
		expect(removed).toBe(2);
		expect(store.list("jellyfin").map((r) => r.relPath)).toEqual([
			"a/A.mkv",
			"c/C.mkv",
		]);
	});

	test("counts per status", () => {
		const { store } = rig();
		const a = store.upsert(file("a/A.mkv"));
		store.upsert(file("b/B.mkv", { status: "plays" }));
		store.update(a.id, { status: "done" });
		expect(store.counts("jellyfin")).toMatchObject({
			done: 1,
			plays: 1,
			needs: 0,
		});
	});
});
