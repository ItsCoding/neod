import {
	appendFile,
	chmod,
	mkdir,
	readFile,
	stat,
	truncate,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { memoryDevice, memorySession } from "../db/schema.js";
import { MemoryLater, MemoryStopped } from "./errors.js";
import {
	createRawStore,
	type RawSession,
	type RawStoreDeps,
} from "./raw-store.js";
import {
	bytesBelow,
	filesBelow,
	makeStorage,
	row,
	type StorageHarness,
} from "./test-support.js";

let h: StorageHarness;
beforeEach(async () => {
	h = await makeStorage();
});
afterEach(async () => {
	await h.cleanup();
});

const store = (extra: Partial<RawStoreDeps> = {}) =>
	createRawStore({
		db: h.db,
		keys: h.keys,
		places: h.places,
		...extra,
	});
const stored = (session: RawSession) =>
	h.db
		.select()
		.from(memorySession)
		.where(eq(memorySession.id, session.id))
		.get();
const fileOf = (session: RawSession, root = h.disk) =>
	join(root, session.projectId, `${session.id}.mem`);
const uuids = async (s: ReturnType<typeof store>, session: RawSession) =>
	(await s.read(session, 1, 500)).map((r) => r.uuid);

/** A write that puts half of the data down and then fails, while `fail()` says so. */
const failing =
	(fail: () => boolean): RawStoreDeps["write"] =>
	async (handle, data, position) => {
		if (!fail()) {
			await handle.write(data, 0, data.length, position);
			return;
		}
		await handle.write(data, 0, Math.floor(data.length / 2), position);
		throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
	};

describe("storing rows", () => {
	test("rows come back in order; the count and length are kept in the session", async () => {
		const s = store();
		const a = h.session();
		expect(await s.append(a, [row("u1"), row("u2")])).toEqual({
			stored: 2,
			known: 0,
		});
		expect(await s.append(a, [row("u3")])).toEqual({ stored: 1, known: 0 });
		expect(await s.read(a, 1, 500)).toEqual([row("u1"), row("u2"), row("u3")]);
		expect(await s.read(a, 2, 1)).toEqual([row("u2")]);
		expect(await s.read(a, 4, 10)).toEqual([]);
		expect(stored(a)?.rows).toBe(3);
		expect(stored(a)?.bytes).toBe((await stat(fileOf(a))).size);
	});

	test("files are 0600 and folders 0700, and the text is nowhere in them", async () => {
		const s = store();
		const a = h.session();
		await s.append(a, [row("u1", "MARKER-4711 the launch code word")]);
		expect((await stat(fileOf(a))).mode & 0o777).toBe(0o600);
		expect((await stat(join(h.disk, a.projectId))).mode & 0o777).toBe(0o700);
		expect((await stat(h.disk)).mode & 0o777).toBe(0o700);
		expect((await bytesBelow(h.dir)).includes("MARKER-4711")).toBe(false);
		expect(h.db.$client.serialize().includes("MARKER-4711")).toBe(false);
	});

	test("a row is stored once: in one delivery, in a repeated one, and after a restart", async () => {
		const s = store();
		const a = h.session();
		expect(await s.append(a, [row("u1"), row("u1"), row("u2")])).toEqual({
			stored: 2,
			known: 1,
		});
		expect(await s.append(a, [row("u1"), row("u2")])).toEqual({
			stored: 0,
			known: 2,
		});
		expect(await store().append(a, [row("u2"), row("u3")])).toEqual({
			stored: 1,
			known: 1,
		});
		expect(await uuids(s, a)).toEqual(["u1", "u2", "u3"]);
	});

	test("rows are found again in every part of one session in the project, and only there", async () => {
		const s = store();
		const first = h.session("p1", "claude-1");
		h.db
			.insert(memoryDevice)
			.values({
				id: "dev2",
				name: "other",
				platform: "linux",
				tokenId: "tok2",
				createdAt: h.now.value,
			})
			.run();
		const second = h.session("p1", "claude-1", "dev2");
		const unrelated = h.session("p1", "claude-2");
		await s.append(first, [row("u1"), row("u2")]);
		expect(await s.append(second, [row("u1"), row("u2"), row("u3")])).toEqual({
			stored: 1,
			known: 2,
		});
		expect(await store().append(first, [row("u3"), row("u4")])).toEqual({
			stored: 1,
			known: 1,
		});
		expect(await uuids(s, first)).toEqual(["u1", "u2", "u4"]);
		expect(await uuids(s, second)).toEqual(["u3"]);
		expect(await s.append(unrelated, [row("u1")])).toEqual({
			stored: 1,
			known: 0,
		});
	});

	test("two appends at once store every row once", async () => {
		const s = store();
		const a = h.session();
		const many = (from: number) =>
			Array.from({ length: 40 }, (_, i) => row(`u${from + i}`));
		const [x, y] = await Promise.all([
			s.append(a, many(0)),
			s.append(a, many(20)),
		]);
		expect(x.stored + y.stored).toBe(60);
		expect(x.known + y.known).toBe(20);
		expect(new Set(await uuids(s, a)).size).toBe(60);
		expect(stored(a)?.rows).toBe(60);
	});

	test("the cache of row ids is bounded and still finds doubles", async () => {
		const s = store({ cacheSessions: 1, cacheUuids: 2 });
		const a = h.session("p1");
		const b = h.session("p1");
		await s.append(a, [row("u1"), row("u2"), row("u3")]);
		await s.append(b, [row("u1")]);
		expect(await s.append(a, [row("u3"), row("u4")])).toEqual({
			stored: 1,
			known: 1,
		});
	});

	test("a file longer than the session says is cut back at the next write", async () => {
		const s = store();
		const a = h.session();
		await s.append(a, [row("u1")]);
		const before = (await stat(fileOf(a))).size;
		// half a frame, as a crash leaves it
		await appendFile(fileOf(a), Buffer.from([200, 0, 0, 0, 1, 2, 3]));
		expect(await s.read(a, 1, 500)).toEqual([row("u1")]);
		await s.append(a, [row("u2")]);
		expect(await uuids(s, a)).toEqual(["u1", "u2"]);
		expect(stored(a)?.bytes).toBe((await stat(fileOf(a))).size);
		expect((await stat(fileOf(a))).size).toBeGreaterThan(before);
	});

	test("a file shorter than the session says loses those rows only; numbers are not used again", async () => {
		const s = store();
		const a = h.session();
		await s.append(a, [row("u1")]);
		const one = (await stat(fileOf(a))).size;
		await s.append(a, [row("u2"), row("u3")]);
		// a restore with a file older than the database
		await truncate(fileOf(a), one + 5);
		expect(await uuids(s, a)).toEqual(["u1"]);
		const again = store();
		expect(await again.append(a, [row("u3"), row("u4")])).toEqual({
			stored: 2,
			known: 0,
		});
		const rows = await again.read(a, 1, 500);
		expect(rows.map((r) => r.uuid)).toEqual([
			"u1",
			"lost-2",
			"lost-3",
			"u3",
			"u4",
		]);
		expect(stored(a)?.rows).toBe(5);
	});

	test("disk full in the middle of a write: 'later', the file stays readable, the next try works", async () => {
		let full = false;
		const s = store({ write: failing(() => full) });
		const a = h.session();
		await s.append(a, [row("u1")]);
		const size = (await stat(fileOf(a))).size;
		full = true;
		await expect(s.append(a, [row("u2")])).rejects.toBeInstanceOf(MemoryLater);
		expect((await stat(fileOf(a))).size).toBe(size);
		expect(stored(a)?.rows).toBe(1);
		expect(await s.read(a, 1, 500)).toEqual([row("u1")]);
		full = false;
		expect(await s.append(a, [row("u2")])).toEqual({ stored: 1, known: 0 });
		expect(await uuids(s, a)).toEqual(["u1", "u2"]);
		// a first write that fails leaves no file behind
		full = true;
		const b = h.session("p2");
		await expect(s.append(b, [row("u1")])).rejects.toBeInstanceOf(MemoryLater);
		expect(await filesBelow(h.disk)).toEqual([`${a.projectId}/${a.id}.mem`]);
	});

	test("nothing is stored when it stops being allowed, before or while writing", async () => {
		let allowed = true;
		let during: (() => void) | undefined;
		const s = store({
			write: async (handle, data, position) => {
				during?.();
				await handle.write(data, 0, data.length, position);
			},
		});
		const a = h.session();
		await s.append(a, [row("u1")]);
		const size = (await stat(fileOf(a))).size;
		const options = { allowed: () => allowed };
		during = () => {
			allowed = false;
		};
		await expect(s.append(a, [row("u2")], options)).rejects.toBeInstanceOf(
			MemoryStopped,
		);
		during = undefined;
		await expect(s.append(a, [row("u3")], options)).rejects.toBeInstanceOf(
			MemoryStopped,
		);
		expect((await stat(fileOf(a))).size).toBe(size);
		expect(stored(a)?.rows).toBe(1);
		expect(await uuids(s, a)).toEqual(["u1"]);
	});

	test("a session that is gone is 'later', not 'stop'", async () => {
		const a = h.session();
		h.db.delete(memorySession).run();
		await expect(store().append(a, [row("u1")])).rejects.toBeInstanceOf(
			MemoryLater,
		);
		expect(await filesBelow(h.disk)).toEqual([]);
	});

	test("an id that could be a path is refused", async () => {
		await expect(
			store().removeSession({ id: "../x", projectId: "p" }),
		).rejects.toThrow();
		await expect(store().removeProject("..")).rejects.toThrow();
	});
});

describe("the seal", () => {
	test("a wrong or a missing key opens nothing and adds nothing", async () => {
		const s = store();
		const a = h.session();
		await s.append(a, [row("u1")]);
		const size = (await stat(fileOf(a))).size;
		h.keys.remove(a.projectId);
		await expect(store().read(a, 1, 1)).rejects.toThrow();
		await expect(store().append(a, [row("u2")])).rejects.toBeInstanceOf(
			MemoryLater,
		);
		h.keys.ensure(a.projectId);
		await expect(store().read(a, 1, 1)).rejects.toThrow();
		await expect(store().append(a, [row("u2")])).rejects.toBeInstanceOf(
			MemoryLater,
		);
		expect((await stat(fileOf(a))).size).toBe(size);
	});

	test("a frame does not open as another session's, project's or number's", async () => {
		const s = store();
		const a = h.session("p1");
		const b = h.session("p1");
		const c = h.session("p2");
		await s.append(a, [row("u1"), row("u2")]);
		await s.append(b, [row("x1")]);
		const bytes = await readFile(fileOf(a));
		// into another session of the same project (the same key)
		await writeFile(fileOf(b), bytes);
		h.db
			.update(memorySession)
			.set({ bytes: bytes.length, rows: 2 })
			.where(eq(memorySession.id, b.id))
			.run();
		await expect(store().read(b, 1, 1)).rejects.toThrow();
		// the same frames in another order
		const first = 4 + 12 + bytes.readUInt32LE(0);
		await writeFile(
			fileOf(a),
			Buffer.concat([bytes.subarray(first), bytes.subarray(0, first)]),
		);
		await expect(store().read(a, 1, 1)).rejects.toThrow();
		// under another project's folder
		await s.append(c, [row("u1")]);
		h.secrets.put(`memory/project/p2`, h.keys.ensure("p1").toString("base64"));
		await expect(store().read(c, 1, 1)).rejects.toThrow();
	});
});

describe("removing", () => {
	test("a session's file goes, the project's others stay", async () => {
		const s = store();
		const a = h.session("p1");
		const b = h.session("p1");
		await s.append(a, [row("u1")]);
		await s.append(b, [row("u1")]);
		await s.removeSession(a);
		expect(await filesBelow(h.disk)).toEqual([`p1/${b.id}.mem`]);
		expect(h.keys.get("p1")).not.toBeNull();
	});

	test("a half written copy of a cut-off move goes with its session", async () => {
		const s = store();
		const a = h.session("p1");
		await s.append(a, [row("u1")]);
		await writeFile(`${fileOf(a)}.part`, "sealed bytes of the session");
		await s.removeSession(a);
		expect(await filesBelow(h.disk)).toEqual([]);
	});

	test("a move that overtakes a removal does not keep what is being removed", async () => {
		h.neoShare();
		const s = store();
		const a = h.session("p1");
		await s.append(a, [row("u1")]);
		await s.moveTo("nas");
		// the removal's look at the share is slow; the move back to the disk is not
		const mounted = h.nas.ensureMounted;
		let release = () => {};
		const slow = new Promise<void>((resolve) => {
			release = resolve;
		});
		let first = true;
		h.nas.ensureMounted = async (name: string) => {
			if (first) {
				first = false;
				await slow;
			}
			return mounted(name);
		};
		const removed = s.removeSession(a);
		const moved = s.moveTo("disk");
		setTimeout(release, 200);
		await Promise.all([removed, moved]);
		expect(await filesBelow(h.disk)).toEqual([]);
	});

	test("a project's files and key go", async () => {
		const s = store();
		const a = h.session("p1");
		const b = h.session("p2");
		await s.append(a, [row("u1")]);
		await s.append(b, [row("u1")]);
		await s.removeProject("p1");
		expect(await filesBelow(h.disk)).toEqual([`p2/${b.id}.mem`]);
		expect(h.keys.get("p1")).toBeNull();
		expect(h.keys.get("p2")).not.toBeNull();
	});

	test("with the NAS gone the key still goes, and the caller hears 'later'", async () => {
		h.neoShare();
		const s = store();
		const a = h.session("p1");
		await s.moveTo("nas");
		await s.append(a, [row("u1")]);
		h.nas.state.gone = true;
		await expect(s.removeProject("p1")).rejects.toBeInstanceOf(MemoryLater);
		expect(h.keys.get("p1")).toBeNull();
	});
});

describe("moving", () => {
	const nasRoot = () => join(h.nasRoot, "nas1/box1/memory");

	test("to the NAS and back: the same rows, nothing left behind, progress reported", async () => {
		h.neoShare();
		const s = store();
		const a = h.session("p1");
		const b = h.session("p2");
		await s.append(a, [row("u1"), row("u2")]);
		await s.append(b, [row("u3")]);
		const seen: [number, number][] = [];
		await s.moveTo("nas", (p) => seen.push([p.doneBytes, p.totalBytes]));
		const total = (stored(a)?.bytes ?? 0) + (stored(b)?.bytes ?? 0);
		expect(seen.at(-1)).toEqual([total, total]);
		expect(h.places.state()).toEqual({ at: h.places.target("nas") });
		expect(await filesBelow(h.disk)).toEqual([]);
		expect((await stat(fileOf(a, nasRoot()))).mode & 0o777).toBe(0o600);
		expect(await uuids(s, a)).toEqual(["u1", "u2"]);
		await s.append(a, [row("u4")]);
		await s.moveTo("disk");
		expect(h.places.state()).toEqual({ at: { location: "disk" } });
		expect(await filesBelow(nasRoot())).toEqual([]);
		expect(await uuids(s, a)).toEqual(["u1", "u2", "u4"]);
		expect(await uuids(s, b)).toEqual(["u3"]);
	});

	test("broken off half way it stays where it was, and starting again finishes it", async () => {
		h.neoShare();
		let writes = 0;
		let fail = false;
		const s = store({ write: failing(() => fail && ++writes > 1) });
		const sessions = [h.session("p1"), h.session("p1"), h.session("p2")];
		for (const session of sessions) await s.append(session, [row("u1")]);
		fail = true;
		await expect(s.moveTo("nas")).rejects.toBeInstanceOf(MemoryLater);
		expect(h.places.state().at).toEqual({ location: "disk" });
		expect(h.places.state().moving).toEqual(h.places.target("nas"));
		for (const session of sessions)
			expect(await uuids(s, session)).toEqual(["u1"]);
		// meanwhile more arrives, and after a restart the move goes on by itself
		fail = false;
		const next = store();
		await next.append(sessions[0] as RawSession, [row("u2")]);
		await next.resume();
		expect(h.places.state()).toEqual({ at: h.places.target("nas") });
		expect(await filesBelow(h.disk)).toEqual([]);
		expect(await uuids(next, sessions[0] as RawSession)).toEqual(["u1", "u2"]);
		expect(await filesBelow(nasRoot())).toHaveLength(4); // three sessions and the mark
	});

	test("rows that arrive while a move copies are moved too", async () => {
		h.neoShare();
		let meanwhile: (() => Promise<unknown>) | undefined;
		const s = store({
			write: async (handle, data, position) => {
				const extra = meanwhile;
				meanwhile = undefined;
				const later = extra?.();
				await handle.write(data, 0, data.length, position);
				void later;
			},
		});
		const a = h.session("p1");
		const b = h.session("p2");
		await s.append(a, [row("u1")]);
		await s.append(b, [row("u1")]);
		let added: Promise<unknown> | undefined;
		// while b (copied second) is written, a (already copied) gets a row
		let copies = 0;
		const watch = () => {
			meanwhile = async () => {
				if (++copies === 2) added = s.append(a, [row("u2")]);
				else watch();
			};
		};
		watch();
		await s.moveTo("nas");
		await added;
		expect(await uuids(s, a)).toEqual(["u1", "u2"]);
		expect(await filesBelow(h.disk)).toEqual([]);
	});

	test("NAS gone in the middle: what is there stays readable, later it works", async () => {
		h.neoShare();
		const s = store();
		const a = h.session("p1");
		await s.moveTo("nas");
		await s.append(a, [row("u1")]);
		h.nas.state.gone = true;
		await expect(s.append(a, [row("u2")])).rejects.toBeInstanceOf(MemoryLater);
		await expect(s.moveTo("disk")).rejects.toBeInstanceOf(MemoryLater);
		h.nas.state.gone = false;
		expect(await uuids(s, a)).toEqual(["u1"]);
		expect(await s.append(a, [row("u2")])).toEqual({ stored: 1, known: 0 });
		await s.moveTo("disk");
		expect(await uuids(s, a)).toEqual(["u1", "u2"]);
	});

	test("old files that could not be removed go at the next start", async () => {
		h.neoShare();
		const s = store();
		const a = h.session("p1");
		await s.append(a, [row("u1")]);
		await mkdir(join(h.disk, "p1"), { recursive: true });
		await chmod(join(h.disk, "p1"), 0o500); // nothing in it can be removed
		await s.moveTo("nas").catch(() => {});
		expect(h.places.state().at).toEqual(h.places.target("nas"));
		expect(h.places.state().leftover).toEqual({ location: "disk" });
		await chmod(join(h.disk, "p1"), 0o700);
		await store().resume();
		expect(await filesBelow(h.disk)).toEqual([]);
		expect(h.places.state().leftover).toBeUndefined();
		expect(await uuids(s, a)).toEqual(["u1"]);
	});

	test("without a neo share a move is refused and nothing changes", async () => {
		await expect(store().moveTo("nas")).rejects.toThrow(
			"No NAS share is set up",
		);
		expect(h.places.state()).toEqual({ at: { location: "disk" } });
	});

	test("a move that did not finish is called off by choosing where the files are", async () => {
		h.neoShare();
		let fail = false;
		let writes = 0;
		const s = store({ write: failing(() => fail && ++writes > 1) });
		const a = h.session("p1");
		const b = h.session("p2");
		await s.append(a, [row("u1")]);
		await s.append(b, [row("u1")]);
		fail = true;
		await expect(s.moveTo("nas")).rejects.toBeInstanceOf(MemoryLater);
		await s.moveTo("disk");
		expect(h.places.state()).toEqual({ at: { location: "disk" } });
		expect(await filesBelow(nasRoot())).toEqual([]);
		expect(await uuids(s, a)).toEqual(["u1"]);
	});

	test("a second move while one runs is refused", async () => {
		h.neoShare();
		const s = store();
		const a = h.session("p1");
		await s.append(a, [row("u1")]);
		const first = s.moveTo("nas");
		await expect(s.moveTo("disk")).rejects.toThrow();
		await first;
	});
});

describe("deleting for good", () => {
	const gone = (session: RawSession) => () => {
		h.db.delete(memorySession).where(eq(memorySession.id, session.id)).run();
	};

	test("the files, then the rows; the project's key goes with its last session", async () => {
		const s = store();
		const a = h.session("p1");
		const b = h.session("p1");
		await s.append(a, [row("u1")]);
		await s.append(b, [row("u1", "other")]);
		await writeFile(`${fileOf(a)}.part`, "sealed bytes of a cut-off move");
		await s.erase("p1", [a.id], gone(a));
		expect(await filesBelow(h.disk)).toEqual([`p1/${b.id}.mem`]);
		expect(stored(a)).toBeUndefined();
		expect(h.keys.get("p1")).not.toBeNull();
		await s.erase("p1", [b.id], gone(b));
		expect(await filesBelow(h.disk)).toEqual([]);
		expect(h.keys.get("p1")).toBeNull();
	});

	test("an append that is waiting cannot put anything back: the rows go before it gets its turn", async () => {
		const s = store();
		const a = h.session("p1");
		await s.append(a, [row("u1")]);
		const erased = s.erase("p1", [a.id], gone(a));
		const appended = s.append(a, [row("u2")]);
		await erased;
		await expect(appended).rejects.toBeInstanceOf(MemoryLater);
		expect(await filesBelow(h.disk)).toEqual([]);
		expect(h.keys.get("p1")).toBeNull();
	});

	test("a whole project: its folder, its key, then what `rows` deletes", async () => {
		const s = store();
		const a = h.session("p1");
		const b = h.session("p2");
		await s.append(a, [row("u1")]);
		await s.append(b, [row("u1")]);
		const order: string[] = [];
		await s.erase("p1", null, () => {
			order.push(`rows, key ${h.keys.get("p1") === null ? "gone" : "there"}`);
		});
		expect(order).toEqual(["rows, key gone"]);
		expect(await filesBelow(h.disk)).toEqual([`p2/${b.id}.mem`]);
		await expect(stat(join(h.disk, "p1"))).rejects.toThrow();
	});

	test("with the NAS gone the rows still go, and the caller hears 'later'", async () => {
		h.neoShare();
		const s = store();
		const a = h.session("p1");
		await s.moveTo("nas");
		await s.append(a, [row("u1")]);
		h.nas.state.gone = true;
		await expect(s.erase("p1", [a.id], gone(a))).rejects.toBeInstanceOf(
			MemoryLater,
		);
		expect(stored(a)).toBeUndefined();
		expect(h.keys.get("p1")).toBeNull();
	});
});

describe("stopping a move", () => {
	const nasRoot = () => join(h.nasRoot, "nas1/box1/memory");

	async function three() {
		h.neoShare();
		const sessions = [h.session("p1"), h.session("p1"), h.session("p2")];
		const s = store();
		for (const session of sessions) await s.append(session, [row("u1")]);
		return { s, sessions };
	}

	test("an abort (the server stops) leaves the move to be gone on with", async () => {
		const { s } = await three();
		const stop = new AbortController();
		await expect(
			s.moveTo("nas", () => stop.abort(), stop.signal),
		).rejects.toThrow();
		expect(h.places.state().at).toEqual({ location: "disk" });
		expect(h.places.state().moving).toEqual(h.places.target("nas"));
		expect(await filesBelow(h.disk)).toHaveLength(3);
		await store().resume();
		expect(h.places.state()).toEqual({ at: h.places.target("nas") });
	});

	test("Stop: everything stays where it was, and what was copied goes", async () => {
		const { s, sessions } = await three();
		let stopped: Promise<void> | undefined;
		const moving = s.moveTo("nas", () => {
			stopped ??= s.stopMove();
		});
		moving.catch(() => {});
		await expect(moving).rejects.toThrow();
		await stopped;
		expect(h.places.state()).toEqual({ at: { location: "disk" } });
		expect(await filesBelow(nasRoot())).toEqual([]);
		for (const session of sessions)
			expect(await uuids(s, session)).toEqual(["u1"]);
		// and a new move works
		await s.moveTo("nas");
		expect(h.places.state()).toEqual({ at: h.places.target("nas") });
	});

	test("with no move running it calls off one that did not finish, or does nothing", async () => {
		const { s } = await three();
		await s.stopMove();
		expect(h.places.state()).toEqual({ at: { location: "disk" } });
		const stop = new AbortController();
		await s.moveTo("nas", () => stop.abort(), stop.signal).catch(() => {});
		await s.stopMove();
		expect(h.places.state()).toEqual({ at: { location: "disk" } });
		expect(await filesBelow(nasRoot())).toEqual([]);
	});

	test("old files on a NAS share that cannot be removed yet are not forgotten by a move to another share", async () => {
		const { s } = await three();
		await s.moveTo("nas");
		// the way back works, the files on the old share cannot be removed yet
		await chmod(join(nasRoot(), "p1"), 0o500);
		await s.moveTo("disk").catch(() => {});
		const old = h.places.state().leftover;
		expect(old).toMatchObject({ share: "nas1" });
		h.neoShare("nas2", "box1");
		await expect(s.moveTo("nas")).rejects.toBeInstanceOf(MemoryLater);
		expect(h.places.state().leftover).toEqual(old);
		await chmod(join(nasRoot(), "p1"), 0o700);
		await s.moveTo("nas");
		expect(await filesBelow(nasRoot())).toEqual([]);
		expect(h.places.state().at).toMatchObject({ share: "nas2" });
	});
});
