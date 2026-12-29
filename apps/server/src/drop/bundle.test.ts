import { DropLinkBundleInput } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { dropItem, dropLink } from "../db/schema.js";
import { STAGING_MARGIN_BYTES } from "./storage.js";
import { type DropHarness, makeDrop, pieces } from "./test-support.js";

// Several items as one link: neod copies them into one folder that no list shows, and that goes with the link.

let h: DropHarness;
beforeEach(() => {
	h = makeDrop({ publicHostname: "drop.example.test" });
});
afterEach(() => h.cleanup());

const DAY = 24 * 60 * 60 * 1000;
const owner = { by: "owner" as const, deviceId: "dev1" };

const ownerFile = (name: string, data: string) =>
	h.uploads.ingest("owner", "owner", owner, {
		name,
		body: pieces(Buffer.from(data)),
		maxBytes: 1024,
	});

const ownerFolder = (name: string, files: Record<string, string>) =>
	h.uploads.ingestFiles("owner", "owner", owner, {
		name,
		kind: "folder",
		files: Object.entries(files).map(([path, data]) => ({
			path,
			size: Buffer.byteLength(data),
			open: () => pieces(Buffer.from(data)),
		})),
	});

const rows = () => h.db.select().from(dropItem).all();
const links = () => h.db.select().from(dropLink).all();

const bundle = (itemIds: string[]) =>
	h.links.bundle({ itemIds }, { by: "owner", deviceId: "dev1" });

async function made(itemIds: string[]) {
	const started = await bundle(itemIds);
	if (started.state !== "done") throw new Error("not done at once");
	return started.created;
}

/** What is in the copy a link hands out: path below the folder to the file's text. */
async function contents(itemId: string): Promise<Record<string, string>> {
	const row = rows().find((r) => r.id === itemId);
	const root = String(row?.relPath);
	const { files } = await h.storage.listFiles(root, 100);
	const out: Record<string, string> = {};
	for (const file of files) {
		const { stream } = await h.storage.openRead(`${root}/${file.path}`);
		const parts: Buffer[] = [];
		for await (const piece of stream) parts.push(piece as Buffer);
		out[file.path] = Buffer.concat(parts).toString();
	}
	return out;
}

describe("the call", () => {
	test("takes 2 to 100 items", () => {
		expect(DropLinkBundleInput.safeParse({ itemIds: ["a"] }).success).toBe(
			false,
		);
		const many = Array.from({ length: 101 }, (_, i) => `i${i}`);
		expect(DropLinkBundleInput.safeParse({ itemIds: many }).success).toBe(
			false,
		);
		expect(DropLinkBundleInput.safeParse({ itemIds: ["a", "b"] }).success).toBe(
			true,
		);
	});
});

describe("several items as one link", () => {
	test("makes one link that hands out a copy of all of them", async () => {
		const a = await ownerFile("a.txt", "one");
		const b = await ownerFile("b.txt", "three");
		const created = await made([a.id, b.id]);
		expect(created.url).toMatch(/^https:\/\/drop\.example\.test\/l\//);
		expect(created.link).toMatchObject({
			kind: "download",
			itemName: "a.txt and 1 more",
			itemKind: "folder",
			itemFiles: 2,
			itemSize: 8,
		});
		const copy = String(created.link.itemId);
		expect(await contents(copy)).toEqual({ "a.txt": "one", "b.txt": "three" });
		// the copy is in no list, and the items are where they were
		expect(h.items.get(a.id)).toBeDefined();
		expect(h.items.list({ limit: 50 }).items.map((i) => i.id)).not.toContain(
			copy,
		);
		expect(h.items.list({ limit: 50 }).items).toHaveLength(2);
	});

	test("gives two files of one name two names, and keeps a folder's files under it", async () => {
		const a = await ownerFile("note.txt", "1");
		const b = await ownerFile("Note.txt", "2");
		const folder = await ownerFolder("Trip", { "x/one.txt": "3" });
		const plain = await ownerFile("trip", "4");
		const created = await made([a.id, b.id, folder.id, plain.id]);
		expect(await contents(String(created.link.itemId))).toEqual({
			"note.txt": "1",
			"Note (2).txt": "2",
			"Trip/x/one.txt": "3",
			"trip (2)": "4",
		});
		expect(created.link.itemName).toBe("note.txt and 3 more");
	});

	test("the copy goes with its link", async () => {
		const a = await ownerFile("a.txt", "one");
		const b = await ownerFile("b.txt", "two");
		const created = await made([a.id, b.id]);
		await h.links.revoke(created.link.id);
		expect(rows().filter((r) => r.hidden && r.deletedAt === null)).toEqual([]);
		expect(h.items.get(a.id)).toBeDefined();
		expect(h.items.get(b.id)).toBeDefined();
	});

	test("answers at once when the copy is large, and says how far it is", async () => {
		const small = makeDrop(
			{ publicHostname: "drop.example.test" },
			{ inlineBytes: 1 },
		);
		try {
			const add = (name: string) =>
				small.uploads.ingest("owner", "owner", owner, {
					name,
					body: pieces(Buffer.from("data")),
					maxBytes: 1024,
				});
			const a = await add("a.txt");
			const b = await add("b.txt");
			const started = await small.links.bundle(
				{ itemIds: [a.id, b.id] },
				{ by: "owner", deviceId: "dev1" },
			);
			expect(started).toMatchObject({ state: "running", totalBytes: 8 });
			await expect
				.poll(() => small.links.freezeStatus(started.jobId).state)
				.toBe("done");
		} finally {
			await small.cleanup();
		}
	});

	test("refuses anything it is not sure about, and leaves nothing behind", async () => {
		const a = await ownerFile("a.txt", "one");
		const text = await h.items.addText("hello", owner);
		const guest = await h.uploads.ingest(
			"guest",
			"guest",
			{ by: "guest", linkId: "l1" },
			{
				name: "g.txt",
				body: pieces(Buffer.from("g")),
				maxBytes: 1024,
				expiresAt: h.now.value + 7 * DAY,
			},
		);
		const before = rows().length;
		for (const other of [text.id, guest.id, "nothing", a.id]) {
			await expect(bundle([a.id, other])).rejects.toThrow();
		}
		expect(rows()).toHaveLength(before);
		expect(links()).toEqual([]);
		// kept, a guest's file is the owner's to hand on
		h.items.keep(guest.id);
		await made([a.id, guest.id]);
		// a copy made for a link is not an item of the history
		const copy = rows().find((r) => r.hidden);
		await expect(bundle([a.id, String(copy?.id)])).rejects.toThrow();
	});

	test("says there is no room before anything is copied", async () => {
		const a = await ownerFile("a.txt", "one");
		const b = await ownerFile("b.txt", "two");
		// the disk the copy is staged on keeps 2 GiB free
		h.free.value = STAGING_MARGIN_BYTES + 5;
		await expect(bundle([a.id, b.id])).rejects.toThrow(/disk space/);
		h.free.value = 1e15;
		h.settings.quotaBytes = 10;
		await expect(bundle([a.id, b.id])).rejects.toThrow(/room/);
		expect(rows()).toHaveLength(2);
		expect(links()).toEqual([]);
	});

	test("needs a public address", async () => {
		const a = await ownerFile("a.txt", "one");
		const b = await ownerFile("b.txt", "two");
		h.settings.publicHostname = null;
		await expect(bundle([a.id, b.id])).rejects.toThrow(/hostname/i);
		expect(rows()).toHaveLength(2);
	});
});

describe("where an item is handed out from", () => {
	test("names the links that copy it, until they are taken back", async () => {
		const a = await ownerFile("a.txt", "A");
		const b = await ownerFile("b.txt", "B");
		const c = await ownerFile("c.txt", "C");
		const { link } = await made([a.id, b.id]);
		expect(h.links.copiesOf(a.id)).toEqual([
			{ id: link.id, title: "a.txt and 1 more" },
		]);
		expect(h.links.copiesOf(c.id)).toEqual([]);
		expect(h.links.linksOf(a.id)).toEqual([]);
		const direct = await h.links.create({ kind: "download", itemId: a.id });
		expect(h.links.linksOf(a.id)).toEqual([
			{ id: direct.link.id, title: "a.txt" },
		]);
		// removing the original leaves the copy, and it is still named
		await h.items.remove(a.id);
		expect(h.links.copiesOf(a.id)).toHaveLength(1);
		await h.links.revoke(link.id);
		expect(h.links.copiesOf(a.id)).toEqual([]);
		expect(h.links.copiesOf(b.id)).toEqual([]);
		expect(
			h.db.$client.prepare("select count(*) as n from drop_copy_source").get(),
		).toEqual({ n: 0 });
	});

	test("says in words of the link why it cannot be made", async () => {
		const deep = await ownerFolder("deep", {
			[`${"d/".repeat(31)}f.txt`]: "x",
		});
		const flat = await ownerFile("a.txt", "A");
		await expect(bundle([deep.id, flat.id])).rejects.toThrow(
			"A folder in this is too deep for one link",
		);
		expect(rows().filter((r) => r.hidden)).toEqual([]);
	});
});

describe("an item taken back while the copy is made", () => {
	// a harness of its own: every copy goes on in the background
	let slow: DropHarness;
	beforeEach(() => {
		slow = makeDrop(
			{ publicHostname: "drop.example.test" },
			{ inlineBytes: 0 },
		);
	});
	afterEach(() => slow.cleanup());

	const file = (name: string, data: string) =>
		slow.uploads.ingest("owner", "owner", owner, {
			name,
			body: pieces(Buffer.from(data)),
			maxBytes: 1024,
		});

	/** Runs `between` when the copy of the second item is about to be read: the first one is copied by then. */
	function between(run: () => Promise<unknown> | undefined) {
		const filesOf = slow.items.filesOf.bind(slow.items);
		let call = 0;
		slow.items.filesOf = async (row, limit) => {
			const files = await filesOf(row, limit);
			if (++call < 2) return files;
			return files.map((f) => ({
				...f,
				open: async function* () {
					await run();
					yield* f.open();
				},
			}));
		};
	}

	const ended = async (jobId: string) => {
		for (;;) {
			const status = slow.links.freezeStatus(jobId);
			if (status.state !== "running") return status;
			await new Promise((done) => setTimeout(done, 5));
		}
	};

	async function copyWhile(run: (id: string) => Promise<unknown> | undefined) {
		const a = await file("tax.pdf", "private");
		const b = await file("video.mp4", "public");
		between(() => run(a.id));
		const started = await slow.links.bundle({ itemIds: [a.id, b.id] }, owner);
		expect(started.state).toBe("running");
		return { a, status: await ended(started.jobId) };
	}

	const nothingIsOut = () => {
		expect(slow.db.select().from(dropLink).all()).toEqual([]);
		expect(
			slow.db
				.select()
				.from(dropItem)
				.all()
				.filter((r) => r.hidden && r.deletedAt === null),
		).toEqual([]);
	};

	test("makes no link, and says which file it was", async () => {
		const { a, status } = await copyWhile((id) => slow.items.remove(id));
		expect(status).toEqual({
			state: "failed",
			jobId: expect.any(String),
			error:
				'"tax.pdf" was taken back while the copy was made. No link was made.',
			gone: [a.id],
		});
		nothingIsOut();
	});

	test("makes no link either while its files are still being deleted", async () => {
		const { status } = await copyWhile(async (id) => {
			// the removal has begun and does not come to its end
			const removeFiles = slow.items.removeFiles.bind(slow.items);
			slow.items.removeFiles = (row) =>
				row.id === id ? new Promise<void>(() => {}) : removeFiles(row);
			void slow.items.remove(id);
		});
		expect(status.state).toBe("failed");
		expect(slow.db.select().from(dropLink).all()).toEqual([]);
	});

	test("answers the same way for a copy made at once", async () => {
		const a = await ownerFile("tax.pdf", "private");
		const b = await ownerFile("video.mp4", "public");
		const filesOf = h.items.filesOf.bind(h.items);
		let call = 0;
		h.items.filesOf = async (row, limit) => {
			const files = await filesOf(row, limit);
			if (++call < 2) return files;
			return files.map((f) => ({
				...f,
				open: async function* () {
					await h.items.remove(a.id);
					yield* f.open();
				},
			}));
		};
		expect(await bundle([a.id, b.id])).toMatchObject({
			state: "failed",
			gone: [a.id],
		});
		expect(links()).toEqual([]);
	});
});

describe("names and limits of the copy", () => {
	test("numbers a doubled name that is all ending without passing what a name may be", async () => {
		const long = `a.${"y".repeat(250)}`;
		const one = await ownerFile(long, "1");
		const two = await ownerFile(long, "2");
		const { link } = await made([one.id, two.id]);
		const names = Object.keys(await contents(String(link.itemId)));
		expect(names).toHaveLength(2);
		for (const name of names) {
			expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
		}
	});

	test("refuses more files than one link may hold, in those words", async () => {
		const a = await ownerFile("a.txt", "A");
		const b = await ownerFile("b.txt", "B");
		h.items.filesOf = async () =>
			Array.from({ length: 10_001 }, (_, i) => ({
				path: `f${i}`,
				size: 0,
				open: () => pieces(Buffer.alloc(0)),
			}));
		await expect(bundle([a.id, b.id])).rejects.toThrow(
			"That is too many files for one link",
		);
		expect(rows().filter((r) => r.hidden)).toEqual([]);
	});
});
