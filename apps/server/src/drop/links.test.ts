import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { verifyPassword } from "../auth/password.js";
import { dropItem, dropLink } from "../db/schema.js";
import type { ArchiveDownload, Download } from "../files/service.js";
import { DropError } from "./errors.js";
import {
	DropLinks,
	type FreezeSource,
	linkUploadOwner,
	newToken,
} from "./links.js";
import { type DropHarness, makeDrop, pieces } from "./test-support.js";

// The real check, wrapped so the tests can count how many passwords were really checked.
vi.mock("../auth/password.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../auth/password.js")>();
	return { ...original, verifyPassword: vi.fn(original.verifyPassword) };
});

let h: DropHarness;
beforeEach(() => {
	h = makeDrop();
	h.settings.publicHostname = "drop.example.test";
});
afterEach(() => h.cleanup());

const DAY = 24 * 60 * 60 * 1000;
const origin = { by: "owner", deviceId: "dev1" } as const;
const PASSWORD = "correct horse battery";

/** A file of the history (a normal owner item). */
async function historyFile(name = "photo.jpg", data = "some bytes") {
	return h.uploads.ingest("owner", "owner", origin, {
		name,
		body: pieces(Buffer.from(data)),
		maxBytes: 1024 * 1024,
	});
}

const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);
const rows = () => h.db.select().from(dropLink).all();

describe("newToken", () => {
	test("is 128 random bits in base64url, with the SHA-256 hex as its hash", () => {
		const a = newToken();
		const b = newToken();
		expect(a.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
		expect(a.token).not.toBe(b.token);
		expect(a.hash).toBe(createHash("sha256").update(a.token).digest("hex"));
		expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("create", () => {
	test("the token is in the address once and the row keeps only its hash", async () => {
		const item = await historyFile();
		const { link, url } = await h.links.create({
			kind: "download",
			itemId: item.id,
		});
		const token = tokenOf(url);
		expect(url).toBe(`https://drop.example.test/l/${token}`);
		expect(token).toMatch(/^[A-Za-z0-9_-]{22}$/);
		const [row] = rows();
		expect(row?.tokenHash).toBe(
			createHash("sha256").update(token).digest("hex"),
		);
		// nowhere in the row, the view, the list or the audit trail
		expect(JSON.stringify(rows())).not.toContain(token);
		expect(JSON.stringify(link)).not.toContain(token);
		expect(JSON.stringify(h.links.list())).not.toContain(token);
		expect(link).toMatchObject({
			kind: "download",
			itemId: item.id,
			itemName: "photo.jpg",
			title: "photo.jpg",
			hasPassword: false,
			capBytes: null,
			uses: 0,
			state: "active",
		});
		expect(link.expiresAt).toBe(h.now.value + 7 * DAY);
	});

	test("an upload-only link has a title and the default size cap", async () => {
		const { link } = await h.links.create({
			kind: "upload",
			title: "Holiday photos",
		});
		expect(link).toMatchObject({
			kind: "upload",
			title: "Holiday photos",
			itemId: null,
			capBytes: h.settings.defaultCapBytes,
		});
		const own = await h.links.create({
			kind: "upload",
			title: "Small",
			capBytes: 1000,
		});
		expect(own.link.capBytes).toBe(1000);
	});

	test("needs a published hostname", async () => {
		h.settings.publicHostname = null;
		await expect(
			h.links.create({ kind: "upload", title: "x" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(rows()).toEqual([]);
	});

	test("refuses a missing item, a deleted item and a text item", async () => {
		await expect(
			h.links.create({ kind: "download", itemId: "nope" }),
		).rejects.toMatchObject({ reason: "not-found" });
		const text = await h.items.addText("hello", origin);
		await expect(
			h.links.create({ kind: "download", itemId: text.id }),
		).rejects.toMatchObject({ reason: "bad-input" });
		const item = await historyFile();
		await h.items.remove(item.id);
		await expect(
			h.links.create({ kind: "download", itemId: item.id }),
		).rejects.toMatchObject({ reason: "not-found" });
	});

	test("expiry is 1 to 30 days", async () => {
		const item = await historyFile();
		for (const expiresDays of [0, 31, -1, 1.5, Number.NaN]) {
			await expect(
				h.links.create({ kind: "download", itemId: item.id, expiresDays }),
			).rejects.toMatchObject({ reason: "bad-input" });
		}
		for (const expiresDays of [1, 30]) {
			const { link } = await h.links.create({
				kind: "download",
				itemId: item.id,
				expiresDays,
			});
			expect(link.expiresAt).toBe(h.now.value + expiresDays * DAY);
		}
	});

	test("a password has 12 to 512 characters, and is stored as an argon2id hash", async () => {
		const item = await historyFile();
		for (const password of ["x".repeat(11), "x".repeat(513)]) {
			await expect(
				h.links.create({ kind: "download", itemId: item.id, password }),
			).rejects.toMatchObject({ reason: "bad-input" });
		}
		await h.links.create({
			kind: "download",
			itemId: item.id,
			password: "x".repeat(12),
		});
		const { link } = await h.links.create({
			kind: "download",
			itemId: item.id,
			password: "y".repeat(512),
		});
		expect(link.hasPassword).toBe(true);
		const stored = rows().map((r) => r.passwordHash);
		expect(stored.every((p) => p?.startsWith("$argon2id$"))).toBe(true);
		expect(JSON.stringify(rows())).not.toContain("y".repeat(20));
	});

	test("only an upload-only link has a size cap, and it must be positive", async () => {
		const item = await historyFile();
		await expect(
			h.links.create({ kind: "download", itemId: item.id, capBytes: 5 }),
		).rejects.toMatchObject({ reason: "bad-input" });
		await expect(
			h.links.create({ kind: "upload", title: "x", capBytes: 0 }),
		).rejects.toMatchObject({ reason: "bad-input" });
	});

	test("list is newest first, with state", async () => {
		const first = await h.links.create({ kind: "upload", title: "first" });
		h.now.value += 1000;
		const second = await h.links.create({ kind: "upload", title: "second" });
		expect(h.links.list().map((l) => l.id)).toEqual([
			second.link.id,
			first.link.id,
		]);
		h.now.value += 8 * DAY;
		expect(h.links.list().map((l) => l.state)).toEqual(["expired", "expired"]);
		await h.links.revoke(first.link.id);
		expect(h.links.get(first.link.id)?.state).toBe("revoked");
	});
});

describe("resolve", () => {
	const IP = "203.0.113.7";

	test("opens an active link, counts the use and the time", async () => {
		const item = await historyFile();
		const { url } = await h.links.create({ kind: "download", itemId: item.id });
		h.now.value += 5000;
		const result = await h.links.resolve(tokenOf(url), undefined, IP);
		expect(result).toMatchObject({
			ok: true,
			link: { kind: "download", itemId: item.id, uses: 1 },
		});
		h.now.value += 60_000;
		await h.links.resolve(tokenOf(url), undefined, IP);
		expect(rows()[0]).toMatchObject({ uses: 2, lastUsedAt: h.now.value });
	});

	test("every failure is the same answer, byte for byte", async () => {
		const item = await historyFile();
		const expired = await h.links.create({
			kind: "download",
			itemId: item.id,
			expiresDays: 1,
		});
		const revoked = await h.links.create({ kind: "download", itemId: item.id });
		await h.links.revoke(revoked.link.id);
		const gone = await historyFile("gone.txt");
		const goneLink = await h.links.create({
			kind: "download",
			itemId: gone.id,
		});
		await h.items.remove(gone.id);
		h.now.value += 2 * DAY;
		const answers = await Promise.all([
			h.links.resolve("nonsense-token-not-in-the-table", undefined, IP),
			h.links.resolve(tokenOf(expired.url), undefined, IP),
			h.links.resolve(tokenOf(revoked.url), undefined, IP),
			h.links.resolve(tokenOf(goneLink.url), undefined, IP),
			h.links.resolve("", undefined, IP),
			h.links.resolve("x".repeat(5000), undefined, IP),
			h.links.resolve(undefined as unknown as string, undefined, IP),
		]);
		for (const answer of answers) {
			expect(answer).toEqual({ ok: false });
			expect(JSON.stringify(answer)).toBe(JSON.stringify(answers[0]));
		}
		// and none of them counted as a use
		expect(rows().every((r) => r.uses === 0)).toBe(true);
	});

	test("a link with a password asks for it, refuses a wrong one and opens for the right one", async () => {
		const item = await historyFile();
		const { url } = await h.links.create({
			kind: "download",
			itemId: item.id,
			password: PASSWORD,
		});
		const token = tokenOf(url);
		expect(await h.links.resolve(token, undefined, IP)).toEqual({
			ok: "password",
		});
		expect(await h.links.resolve(token, "", IP)).toEqual({ ok: "password" });
		expect(await h.links.resolve(token, "wrong password here", IP)).toEqual({
			ok: "password",
			wrong: true,
		});
		expect(rows()[0]?.uses).toBe(0);
		expect(await h.links.resolve(token, PASSWORD, IP)).toMatchObject({
			ok: true,
		});
		expect(rows()[0]?.uses).toBe(1);
	});

	test("five wrong passwords block an address for 15 minutes, even for the right one, and only that address", async () => {
		const item = await historyFile();
		const { url } = await h.links.create({
			kind: "download",
			itemId: item.id,
			password: PASSWORD,
		});
		const token = tokenOf(url);
		for (let i = 0; i < 4; i++) {
			expect(await h.links.resolve(token, `wrong-${i}-password`, IP)).toEqual({
				ok: "password",
				wrong: true,
			});
		}
		// the fifth failure blocks: the same neutral answer as an unknown link
		expect(await h.links.resolve(token, "wrong-4-password", IP)).toEqual({
			ok: false,
		});
		expect(await h.links.resolve(token, PASSWORD, IP)).toEqual({ ok: false });
		expect(await h.links.resolve(token, undefined, IP)).toEqual({ ok: false });
		// another address is not affected
		expect(
			await h.links.resolve(token, PASSWORD, "198.51.100.1"),
		).toMatchObject({ ok: true });
		// the window passes
		h.now.value += 15 * 60 * 1000 + 1;
		expect(await h.links.resolve(token, PASSWORD, IP)).toMatchObject({
			ok: true,
		});
	});

	test("the blocked address is blocked for every link with a password, not only that one", async () => {
		const item = await historyFile();
		const a = await h.links.create({
			kind: "download",
			itemId: item.id,
			password: PASSWORD,
		});
		const b = await h.links.create({
			kind: "download",
			itemId: item.id,
			password: PASSWORD,
		});
		for (let i = 0; i < 5; i++) {
			await h.links.resolve(tokenOf(a.url), `wrong-${i}-password`, IP);
		}
		expect(await h.links.resolve(tokenOf(b.url), PASSWORD, IP)).toEqual({
			ok: false,
		});
	});

	// Review-5, I-1(b): a success used to `reset(ip)`, so 4 wrong guesses on link B and one right answer on link A, again and
	// again, never reached the limit.
	test("a right password does not clear the earlier failures of the address, on this link or another", async () => {
		const item = await historyFile();
		const a = await h.links.create({
			kind: "download",
			itemId: item.id,
			password: PASSWORD,
		});
		const b = await h.links.create({
			kind: "download",
			itemId: item.id,
			password: PASSWORD,
		});
		const [ta, tb] = [tokenOf(a.url), tokenOf(b.url)];
		for (let i = 0; i < 3; i++) {
			expect(await h.links.resolve(ta, `wrong-${i}-password`, IP)).toEqual({
				ok: "password",
				wrong: true,
			});
		}
		// the right password of link B: opens it, and takes back nothing of A's failures
		expect(await h.links.resolve(tb, PASSWORD, IP)).toMatchObject({ ok: true });
		expect(await h.links.resolve(ta, "wrong-3-password", IP)).toEqual({
			ok: "password",
			wrong: true,
		});
		// the fifth failure of the address blocks it, as if B's success had not happened
		expect(await h.links.resolve(ta, "wrong-4-password", IP)).toEqual({
			ok: false,
		});
		expect(await h.links.resolve(tb, PASSWORD, IP)).toEqual({ ok: false });
		expect(await h.links.resolve(ta, PASSWORD, IP)).toEqual({ ok: false });
	});

	test("4 wrong guesses on one link and a right answer on another, over and over, cannot get past 5 guesses", async () => {
		const item = await historyFile();
		const known = await h.links.create({
			kind: "download",
			itemId: item.id,
			password: PASSWORD,
		});
		const target = await h.links.create({
			kind: "download",
			itemId: item.id,
			password: "another password, not known",
		});
		const tk = tokenOf(known.url);
		const tt = tokenOf(target.url);
		vi.mocked(verifyPassword).mockClear();
		for (let round = 0; round < 6; round++) {
			for (let i = 0; i < 4; i++) {
				await h.links.resolve(tt, `guess-${round}-${i}-xxxxxxxx`, IP);
			}
			await h.links.resolve(tk, PASSWORD, IP);
		}
		const guessesChecked = vi
			.mocked(verifyPassword)
			.mock.calls.filter(([, password]) => password.startsWith("guess-"));
		expect(guessesChecked.length).toBeLessThanOrEqual(5);
		expect(await h.links.resolve(tt, "guess-last-xxxxxxxx", IP)).toEqual({
			ok: false,
		});
	});

	// Review-5, I-1(a): the check was before the (slow, asynchronous) verification and the failure was recorded after it, so N
	// requests at once all passed the check.
	test("parallel tries count before the password is checked: at most 5 are checked, the rest are refused at once", async () => {
		const item = await historyFile();
		const { url } = await h.links.create({
			kind: "download",
			itemId: item.id,
			password: PASSWORD,
		});
		const token = tokenOf(url);
		vi.mocked(verifyPassword).mockClear();
		const answers = await Promise.all(
			Array.from({ length: 30 }, (_, i) =>
				h.links.resolve(token, `parallel-${i}-password`, IP),
			),
		);
		expect(vi.mocked(verifyPassword)).toHaveBeenCalledTimes(5);
		// four are told "wrong", everything else (the fifth, which blocks, and the 25 refused) is the neutral answer
		expect(
			answers.filter((a) => a.ok === "password" && "wrong" in a),
		).toHaveLength(4);
		expect(answers.filter((a) => a.ok === false)).toHaveLength(26);
		// and the right password does not get through now
		expect(await h.links.resolve(token, PASSWORD, IP)).toEqual({ ok: false });
	});

	test("parallel tries on different links of one address share the limit of the address", async () => {
		const item = await historyFile();
		const links = await Promise.all(
			[0, 1, 2].map(() =>
				h.links.create({
					kind: "download",
					itemId: item.id,
					password: PASSWORD,
				}),
			),
		);
		vi.mocked(verifyPassword).mockClear();
		await Promise.all(
			Array.from({ length: 30 }, (_, i) =>
				h.links.resolve(
					tokenOf(links[i % 3]?.url ?? ""),
					`parallel-${i}-password`,
					IP,
				),
			),
		);
		expect(vi.mocked(verifyPassword)).toHaveBeenCalledTimes(5);
	});

	// Review-5, m-4: one guest has a whole /64.
	test("the addresses of one IPv6 /64 share the limit, another /64 does not", async () => {
		const item = await historyFile();
		const { url } = await h.links.create({
			kind: "download",
			itemId: item.id,
			password: PASSWORD,
		});
		const token = tokenOf(url);
		for (let i = 0; i < 5; i++) {
			await h.links.resolve(
				token,
				`wrong-${i}-password`,
				`2001:db8:1:2::${i + 1}`,
			);
		}
		expect(
			await h.links.resolve(
				token,
				PASSWORD,
				"2001:db8:1:2:aaaa:bbbb:cccc:dddd",
			),
		).toEqual({ ok: false });
		expect(
			await h.links.resolve(token, PASSWORD, "2001:db8:1:3::1"),
		).toMatchObject({ ok: true });
	});

	test("a right password passes while other tries are in flight, and does not use up a try", async () => {
		const item = await historyFile();
		const { url } = await h.links.create({
			kind: "download",
			itemId: item.id,
			password: PASSWORD,
		});
		const token = tokenOf(url);
		const answers = await Promise.all([
			h.links.resolve(token, "wrong-0-password", IP),
			h.links.resolve(token, PASSWORD, IP),
			h.links.resolve(token, "wrong-1-password", IP),
		]);
		expect(answers[1]).toMatchObject({ ok: true });
		// two failures stand, the right one was taken back: three more wrong ones are allowed, the second of them blocks
		expect(await h.links.resolve(token, "wrong-2-password", IP)).toMatchObject({
			wrong: true,
		});
		expect(await h.links.resolve(token, "wrong-3-password", IP)).toMatchObject({
			wrong: true,
		});
		expect(await h.links.resolve(token, "wrong-4-password", IP)).toEqual({
			ok: false,
		});
	});
});

describe("revoke", () => {
	test("makes the link neutral at once, and again changes nothing", async () => {
		const item = await historyFile();
		const { link, url } = await h.links.create({
			kind: "download",
			itemId: item.id,
		});
		const first = await h.links.revoke(link.id);
		expect(first.state).toBe("revoked");
		h.now.value += 1000;
		const second = await h.links.revoke(link.id);
		expect(second.revokedAt).toBe(first.revokedAt);
		expect(await h.links.resolve(tokenOf(url), undefined, "1.1.1.1")).toEqual({
			ok: false,
		});
		await expect(h.links.revoke("nope")).rejects.toMatchObject({
			reason: "not-found",
		});
		// an item of the history stays
		expect(h.items.get(item.id)).toBeDefined();
	});
});

describe("the size cap of an upload-only link", () => {
	/** An upload through the link, as the socket API begins it. */
	const beginOn = (linkId: string, size: number, name: string) =>
		h.uploads.begin(
			linkUploadOwner(linkId),
			{ name, size, kind: "file" },
			"guest",
			() => {
				if (!h.links.hasRoom(linkId, size)) {
					throw new DropError("quota", "That is more than this link takes");
				}
			},
		);

	test("is shared by every upload through it, and the room of an open upload is its row", async () => {
		const { link } = await h.links.create({
			kind: "upload",
			title: "x",
			capBytes: 100,
		});
		const first = await beginOn(link.id, 60, "a.bin");
		await expect(beginOn(link.id, 41, "b.bin")).rejects.toMatchObject({
			reason: "quota",
		});
		const second = await beginOn(link.id, 40, "c.bin");
		expect(h.links.get(link.id)?.usedBytes).toBe(100);
		// the room goes back when the row goes
		await h.uploads.abort(second.id, linkUploadOwner(link.id));
		expect(h.links.get(link.id)?.usedBytes).toBe(60);
		await h.uploads.abort(first.id, linkUploadOwner(link.id));
		expect(h.links.get(link.id)?.usedBytes).toBe(0);
	});

	test("hasRoom reads the cap (or the default) against committed bytes and open uploads", async () => {
		const { link } = await h.links.create({
			kind: "upload",
			title: "x",
			capBytes: 100,
		});
		expect(h.links.hasRoom(link.id, 100)).toBe(true);
		expect(h.links.hasRoom(link.id, 101)).toBe(false);
		await beginOn(link.id, 30, "a.bin");
		expect(h.links.hasRoom(link.id, 70)).toBe(true);
		expect(h.links.hasRoom(link.id, 71)).toBe(false);
		// another link's uploads do not count
		const other = await h.links.create({
			kind: "upload",
			title: "y",
			capBytes: 100,
		});
		expect(h.links.hasRoom(other.link.id, 100)).toBe(true);
	});

	test("a download link and an unknown link take nothing", async () => {
		const item = await historyFile();
		const { link } = await h.links.create({
			kind: "download",
			itemId: item.id,
		});
		expect(h.links.hasRoom(link.id, 1)).toBe(false);
		expect(h.links.hasRoom("nope", 1)).toBe(false);
	});
});

// ---- Share link from Files ---------------------------------------------------------------------------------------------

function download(name: string, data: Buffer, fail = false): Download {
	const body = fail
		? Readable.from(
				(async function* () {
					yield data.subarray(0, 2);
					throw new Error("the helper died");
				})(),
			)
		: Readable.from([data]);
	return {
		name,
		size: data.length,
		mtime: 0,
		body,
		abort: vi.fn(),
		done: vi.fn(),
	};
}

/** A host with a file, a folder (that holds a link) and a link. */
function source(options: { failRead?: boolean } = {}) {
	const calls = { downloads: [] as string[], archives: [] as unknown[] };
	const zip = Buffer.from("PK-zip-bytes-of-the-folder");
	const fake: FreezeSource = {
		async stat(path) {
			if (path === "/home/me/report.pdf") return { type: "file", size: 11 };
			if (path === "/home/me/docs") return { type: "dir", size: 4096 };
			if (path === "/home/me/link") return { type: "symlink", size: 10 };
			if (path === "/home/me/pipe") return { type: "other", size: 0 };
			throw new NeoError("NOT_FOUND", "No such file");
		},
		async download(path) {
			calls.downloads.push(path);
			return download(
				"report.pdf",
				Buffer.from("pdf content"),
				options.failRead,
			);
		},
		async archivePlan() {
			return {
				name: "docs.zip",
				size: zip.length,
				skipped: { links: 1, special: 1, mounts: 0, unreadable: 0 },
			};
		},
		async archive(input) {
			calls.archives.push(input);
			const d = download("docs.zip", zip) as ArchiveDownload;
			return d;
		},
	};
	return { fake, calls, zip };
}

describe("what a visitor's look and download write and tell", () => {
	const told = () => {
		const events = vi.fn();
		h.events.on("links", events);
		return events;
	};
	const stored = () => rows()[0] as { uses: number; lastUsedAt: number | null };

	test("looks are written at most once a minute; the list shows every one", async () => {
		const { link, url } = await h.links.create({ kind: "upload", title: "x" });
		const look = () => h.links.resolve(tokenOf(url), undefined, "203.0.113.9");
		const events = told();
		const first = h.now.value;
		await look();
		for (let i = 0; i < 4; i++) {
			h.now.value += 1000;
			await look();
		}
		expect(stored()).toMatchObject({ uses: 1, lastUsedAt: first });
		expect(h.links.get(link.id)).toMatchObject({
			uses: 5,
			lastUsedAt: h.now.value,
		});
		expect(events).toHaveBeenCalledTimes(1);
		h.now.value += 60_000;
		await look();
		expect(stored()).toMatchObject({ uses: 6, lastUsedAt: h.now.value });
		expect(h.links.get(link.id)?.uses).toBe(6);
		expect(events).toHaveBeenCalledTimes(2);
	});

	test("each whole download is reported with the link's name, and one of an unknown link is not", async () => {
		const onDownloaded = vi.fn();
		const links = new DropLinks({
			db: h.db,
			items: h.items,
			uploads: h.uploads,
			settings: () => h.settings,
			clock: () => h.now.value,
			onDownloaded,
		});
		const { link } = await links.create({ kind: "upload", title: "photo.jpg" });
		links.downloaded(link.id);
		links.downloaded("nothing");
		expect(onDownloaded.mock.calls).toEqual([
			[{ id: link.id, title: "photo.jpg" }],
		]);
	});

	test("downloads are all counted; open pages are told at most every three seconds", async () => {
		const { link } = await h.links.create({ kind: "upload", title: "x" });
		vi.useFakeTimers();
		try {
			const events = told();
			h.links.downloaded(link.id);
			h.links.downloaded(link.id);
			h.links.downloaded(link.id);
			expect(h.links.get(link.id)?.downloads).toBe(3);
			expect(events).toHaveBeenCalledTimes(1);
			h.now.value += 3000;
			vi.advanceTimersByTime(3000);
			expect(events).toHaveBeenCalledTimes(2);
			h.now.value += 10_000;
			vi.advanceTimersByTime(10_000);
			expect(events).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("shareFromFiles", () => {
	test("a file becomes a hidden frozen copy and a download link for it", async () => {
		const { fake, calls } = source();
		const added = vi.fn();
		h.events.on("item.added", added);
		const result = await h.links.shareFromFiles(
			fake,
			"/home/me/report.pdf",
			{ expiresDays: 3 },
			origin,
		);
		expect(result).toMatchObject({ state: "done", skipped: 0 });
		if (result.state !== "done") throw new Error("not done");
		expect(calls.downloads).toEqual(["/home/me/report.pdf"]);
		const link = result.created.link;
		expect(link).toMatchObject({
			kind: "download",
			itemName: "report.pdf",
			state: "active",
		});
		expect(link.expiresAt).toBe(h.now.value + 3 * DAY);
		// the frozen copy is an owner item that the history does not show, and no event told the panel
		const item = h.db
			.select()
			.from(dropItem)
			.where(eq(dropItem.id, link.itemId ?? ""))
			.get();
		expect(item).toMatchObject({
			hidden: true,
			originBy: "owner",
			name: "report.pdf",
			size: 11,
			kept: true,
		});
		expect(h.items.list({ limit: 50 }).items).toEqual([]);
		expect(added).not.toHaveBeenCalled();
		// the bytes are in Drop, not a path
		const { stream } = await h.storage.openRead(item?.relPath ?? "");
		const chunks: Buffer[] = [];
		for await (const c of stream) chunks.push(c as Buffer);
		expect(Buffer.concat(chunks).toString()).toBe("pdf content");
		// the link opens
		expect(
			await h.links.resolve(tokenOf(result.created.url), undefined, "1.1.1.1"),
		).toMatchObject({ ok: true });
		// the download's slot was given back
	});

	test("a folder is frozen as its zip, and what the zip leaves out is counted", async () => {
		const { fake, calls, zip } = source();
		const result = await h.links.shareFromFiles(
			fake,
			"/home/me/docs",
			{},
			origin,
		);
		expect(result).toMatchObject({ state: "done", skipped: 2 });
		if (result.state !== "done") throw new Error("not done");
		expect(calls.archives).toEqual([{ dir: "/home/me", names: ["docs"] }]);
		expect(result.created.link).toMatchObject({ itemName: "docs.zip" });
		const item = h.db
			.select()
			.from(dropItem)
			.where(eq(dropItem.id, result.created.link.itemId ?? ""))
			.get();
		expect(item).toMatchObject({
			kind: "file",
			size: zip.length,
			hidden: true,
		});
	});

	test("a link, a special file and a missing path are refused, and nothing is left behind", async () => {
		const { fake } = source();
		for (const path of ["/home/me/link", "/home/me/pipe"]) {
			await expect(
				h.links.shareFromFiles(fake, path, {}, origin),
			).rejects.toMatchObject({
				reason: "bad-input",
			});
		}
		await expect(
			h.links.shareFromFiles(fake, "/home/me/nope", {}, origin),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(rows()).toEqual([]);
		expect(h.db.select().from(dropItem).all()).toEqual([]);
	});

	test("needs a published hostname and checks the options before anything is copied", async () => {
		const { fake, calls } = source();
		h.settings.publicHostname = null;
		await expect(
			h.links.shareFromFiles(fake, "/home/me/report.pdf", {}, origin),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
		h.settings.publicHostname = "drop.example.test";
		await expect(
			h.links.shareFromFiles(
				fake,
				"/home/me/report.pdf",
				{ password: "short" },
				origin,
			),
		).rejects.toMatchObject({ reason: "bad-input" });
		await expect(
			h.links.shareFromFiles(
				fake,
				"/home/me/report.pdf",
				{ expiresDays: 99 },
				origin,
			),
		).rejects.toMatchObject({ reason: "bad-input" });
		expect(calls.downloads).toEqual([]);
	});

	test("a password is kept as a hash and works", async () => {
		const { fake } = source();
		const result = await h.links.shareFromFiles(
			fake,
			"/home/me/report.pdf",
			{ password: PASSWORD },
			origin,
		);
		if (result.state !== "done") throw new Error("not done");
		const token = tokenOf(result.created.url);
		expect(result.created.link.hasPassword).toBe(true);
		expect(await h.links.resolve(token, undefined, "1.1.1.1")).toEqual({
			ok: "password",
		});
		expect(await h.links.resolve(token, PASSWORD, "1.1.1.1")).toMatchObject({
			ok: true,
		});
	});

	test("a read that fails leaves no copy, no upload and no staging", async () => {
		const { fake } = source({ failRead: true });
		await expect(
			h.links.shareFromFiles(fake, "/home/me/report.pdf", {}, origin),
		).rejects.toBeDefined();
		expect(h.db.select().from(dropItem).all()).toEqual([]);
		expect(rows()).toEqual([]);
		const { dropUpload } = await import("../db/schema.js");
		expect(h.db.select().from(dropUpload).all()).toEqual([]);
	});

	test("a copy that does not fit in the quota is refused", async () => {
		const { fake } = source();
		h.settings.quotaBytes = 5;
		await expect(
			h.links.shareFromFiles(fake, "/home/me/report.pdf", {}, origin),
		).rejects.toMatchObject({
			reason: "quota",
		});
		expect(h.db.select().from(dropItem).all()).toEqual([]);
	});

	test("a big copy goes on in the background and is followed by its id", async () => {
		const { fake } = source();
		const links = new DropLinks({
			db: h.db,
			items: h.items,
			uploads: h.uploads,
			settings: () => h.settings,
			clock: () => h.now.value,
			inlineBytes: 5,
		});
		const created = vi.fn();
		const started = await links.shareFromFiles(
			fake,
			"/home/me/report.pdf",
			{},
			origin,
			created,
		);
		expect(started).toMatchObject({ state: "running", totalBytes: 11 });
		let status = links.freezeStatus(started.jobId);
		for (let i = 0; i < 200 && status.state === "running"; i++) {
			await new Promise((r) => setTimeout(r, 10));
			status = links.freezeStatus(started.jobId);
		}
		expect(status).toMatchObject({ state: "done" });
		expect(created).toHaveBeenCalledTimes(1);
		expect(() => links.freezeStatus("nope")).toThrow(DropError);
	});

	test("the answer of a finished copy, with its address, goes with its link", async () => {
		const { fake } = source();
		const links = new DropLinks({
			db: h.db,
			items: h.items,
			uploads: h.uploads,
			settings: () => h.settings,
			clock: () => h.now.value,
			inlineBytes: 5,
		});
		const finished = async () => {
			const started = await links.shareFromFiles(
				fake,
				"/home/me/report.pdf",
				{},
				origin,
			);
			let status = links.freezeStatus(started.jobId);
			for (let i = 0; i < 200 && status.state === "running"; i++) {
				await new Promise((r) => setTimeout(r, 10));
				status = links.freezeStatus(started.jobId);
			}
			if (status.state !== "done") throw new Error(status.state);
			return { jobId: started.jobId, linkId: status.created.link.id };
		};
		const taken = await finished();
		await links.revoke(taken.linkId);
		expect(() => links.freezeStatus(taken.jobId)).toThrow(/No such copy/);
		const ran = await finished();
		h.now.value += 8 * DAY;
		expect(() => links.freezeStatus(ran.jobId)).toThrow(/No such copy/);
	});

	test("a big copy that fails says so in its status", async () => {
		const { fake } = source({ failRead: true });
		const links = new DropLinks({
			db: h.db,
			items: h.items,
			uploads: h.uploads,
			settings: () => h.settings,
			clock: () => h.now.value,
			inlineBytes: 5,
		});
		const started = await links.shareFromFiles(
			fake,
			"/home/me/report.pdf",
			{},
			origin,
		);
		let status = links.freezeStatus(started.jobId);
		for (let i = 0; i < 200 && status.state === "running"; i++) {
			await new Promise((r) => setTimeout(r, 10));
			status = links.freezeStatus(started.jobId);
		}
		expect(status).toMatchObject({ state: "failed" });
		expect(h.db.select().from(dropItem).all()).toEqual([]);
	});

	test("two copies at a time at most", async () => {
		const gate: { release: () => void } = { release: () => {} };
		const waiting = new Promise<void>((resolve) => {
			gate.release = resolve;
		});
		const { fake } = source();
		const slow: FreezeSource = {
			...fake,
			async download(path) {
				await waiting;
				return fake.download(path);
			},
		};
		const links = new DropLinks({
			db: h.db,
			items: h.items,
			uploads: h.uploads,
			settings: () => h.settings,
			clock: () => h.now.value,
			inlineBytes: 5,
		});
		await links.shareFromFiles(slow, "/home/me/report.pdf", {}, origin);
		await links.shareFromFiles(slow, "/home/me/report.pdf", {}, origin);
		await expect(
			links.shareFromFiles(slow, "/home/me/report.pdf", {}, origin),
		).rejects.toMatchObject({ code: "CONFLICT" });
		gate.release();
	});
});

describe("frozen copies and their clean-up", () => {
	async function frozen(options: { expiresDays?: number } = {}) {
		const { fake } = source();
		const result = await h.links.shareFromFiles(
			fake,
			"/home/me/report.pdf",
			options,
			origin,
		);
		if (result.state !== "done") throw new Error("not done");
		return result.created;
	}
	const liveItem = (id: string | null) =>
		h.db
			.select()
			.from(dropItem)
			.where(eq(dropItem.id, id ?? ""))
			.get();

	test("revoking the only link removes the copy and its file at once", async () => {
		const { link } = await frozen();
		const item = liveItem(link.itemId);
		expect(item?.deletedAt).toBeNull();
		await h.links.revoke(link.id);
		expect(liveItem(link.itemId)?.deletedAt).not.toBeNull();
		await expect(h.storage.openRead(item?.relPath ?? "")).rejects.toMatchObject(
			{ reason: "not-found" },
		);
	});

	test("the copy stays while any other link still needs it", async () => {
		const first = await frozen();
		const second = await h.links.create({
			kind: "download",
			itemId: first.link.itemId ?? "",
		});
		await h.links.revoke(first.link.id);
		expect(liveItem(first.link.itemId)?.deletedAt).toBeNull();
		await h.links.revoke(second.link.id);
		expect(liveItem(first.link.itemId)?.deletedAt).not.toBeNull();
	});

	test("the hourly clean-up removes the copy of a link that expired", async () => {
		const { link } = await frozen({ expiresDays: 1 });
		let counts = await h.dropCleanup.run(h.now.value);
		expect(counts.hooks["frozen copies"]).toBeUndefined();
		expect(liveItem(link.itemId)?.deletedAt).toBeNull();
		h.now.value += 2 * DAY;
		counts = await h.dropCleanup.run(h.now.value);
		expect(counts.hooks["frozen copies"]).toBe(1);
		expect(liveItem(link.itemId)?.deletedAt).not.toBeNull();
		// a second run finds nothing
		expect(
			(await h.dropCleanup.run(h.now.value)).hooks["frozen copies"],
		).toBeUndefined();
	});

	test("a copy younger than ten minutes is left, whatever its links say", async () => {
		const { link } = await frozen();
		// its link is gone (never made): the copy is still within the grace time
		h.db.delete(dropLink).where(eq(dropLink.id, link.id)).run();
		expect(await h.links.sweepFrozen()).toBe(0);
		h.now.value += 11 * 60 * 1000;
		expect(await h.links.sweepFrozen()).toBe(1);
	});

	test("an item of the history is never removed by the clean-up, whatever happens to its links", async () => {
		const item = await historyFile();
		const { link } = await h.links.create({
			kind: "download",
			itemId: item.id,
			expiresDays: 1,
		});
		await h.links.revoke(link.id);
		h.now.value += 40 * DAY;
		await h.dropCleanup.run(h.now.value);
		expect(liveItem(item.id)?.deletedAt).toBeNull();
		expect(h.items.list({ limit: 50 }).items.map((i) => i.id)).toEqual([
			item.id,
		]);
	});
});
