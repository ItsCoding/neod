import type { ProcessUse, ShareLive } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	BUSY,
	FILEBROWSER,
	file,
	holder,
	IMMICH,
	JELLYFIN,
	judged,
	KB,
	MB,
	ML,
	PG1,
	proc,
} from "./fixtures";
import { answerFacts, type CardsGiven, shareCards } from "./nas-cards";

const PHOTOS = judged(
	"photos",
	{
		traffic: "data",
		named: "likely",
		holders: [holder("immich-server", "likely"), holder("python3", "possible")],
	},
	{
		readBps: 12 * MB,
		requestsPerSec: 140,
		ops: { data: 820, list: 6, check: 14 },
	},
);
const MEDIA = judged(
	"media",
	{
		traffic: "requests",
		named: "nobody",
		reason: "idle",
		holders: [holder("jellyfin", "open"), holder("filebrowser", "open")],
	},
	{ requestsPerSec: 6, ops: { data: 0, list: 14, check: 25 } },
);
const BACKUPS = judged(
	"backups",
	{ traffic: "neod-check" },
	{ requestsPerSec: 1 / 60, ops: { data: 0, list: 0, check: 1 } },
);

const WHY =
	"The requests come from a short access between two looks, from changes written out later, or from checks of folders and file details.";

const given = (
	shares: ShareLive[],
	processes: ProcessUse[],
	over: Partial<CardsGiven> = {},
): CardsGiven => ({
	shares,
	processes,
	windowMs: 6_000,
	firstLook: false,
	unlooked: false,
	listed: true,
	stale: false,
	...over,
});
const card = (
	share: ShareLive,
	processes: ProcessUse[] = [],
	over: Partial<CardsGiven> = {},
) => {
	const [made] = shareCards(given([share], processes, over));
	if (!made) throw new Error("no card");
	return made;
};
const names = (share: ShareLive, processes: ProcessUse[]) =>
	card(share, processes).people.map((p) => `${p.certainty} ${p.name}`);

describe("the numbers of a card", () => {
	it("says reads, writes and requests, and what kind over the real window", () => {
		const made = card(PHOTOS);
		expect(made.rates).toBe("Reads 12 MB/s · Writes 0 B/s · 140 requests/s");
		expect(made.ops).toBe(
			"In the last 6 s: 820 data, 6 folder listings, 14 checks",
		);
	});

	it("says one listing and one check in the singular", () => {
		const one = judged("a", {}, { ops: { data: 0, list: 1, check: 1 } });
		expect(card(one, [], { windowMs: 3_400 }).ops).toBe(
			"In the last 3 s: 0 data, 1 folder listing, 1 check",
		);
	});

	it("names no kinds of requests when it does not know over what time", () => {
		// the event of a server without a process list carries no window
		const made = card(PHOTOS, [], { windowMs: 0, listed: false });
		expect(made.rates).toBe("Reads 12 MB/s · Writes 0 B/s · 140 requests/s");
		expect(made.ops).toBeNull();
	});

	it("leaves the kinds out when neod's check was all", () => {
		const made = card(BACKUPS);
		expect(made.rates).toBe("Reads 0 B/s · Writes 0 B/s · under 1 request/s");
		expect(made.ops).toBeNull();
		expect(made.before).toEqual([
			"Only neod's own share check (once a minute).",
		]);
		expect(made.after).toEqual([]);
	});

	it("says that a share is not mounted, with no numbers", () => {
		const made = card(judged("backups", {}, { mounted: false }));
		expect(made.rates).toBeNull();
		expect(made.ops).toBeNull();
		expect(made.before).toEqual([
			"Not mounted right now: nothing reaches the NAS through this share.",
		]);
		expect(made.after).toEqual([]);
	});

	it("shows no zero before the second look", () => {
		const made = card(PHOTOS, [IMMICH], { firstLook: true });
		expect(made.rates).toBeNull();
		expect(made.ops).toBeNull();
		expect(made.after).toEqual([]);
	});

	it("is one card for a group of shares", () => {
		const group = judged(
			"media, photos",
			{},
			{ members: ["media", "photos"], readBps: MB },
		);
		const both = proc({
			pid: 7,
			name: "rsync",
			nas: [
				{
					share: "media, photos",
					certainty: "open",
					folders: false,
					more: 0,
					files: [file()],
				},
			],
		});
		const cards = shareCards(given([group], [both]));
		expect(cards.map((c) => c.share)).toEqual(["media, photos"]);
		expect(cards[0]?.people.map((p) => p.name)).toEqual(["rsync"]);
	});
});

describe("who works on a share", () => {
	it("is in the order likely, possible, open, and within one by bytes", () => {
		expect(names(PHOTOS, [ML, IMMICH])).toEqual([
			"likely immich-server",
			"possible python3",
		]);
		const two = judged("media", {
			holders: [holder("jellyfin", "open"), holder("filebrowser", "open")],
		});
		expect(names(two, [JELLYFIN, { ...FILEBROWSER, readBps: 2 * KB }])).toEqual(
			["open filebrowser", "open jellyfin"],
		);
	});

	it("takes the certainty from the share's judgement, never from the row", () => {
		const quiet = judged("photos", { holders: [] });
		// the row still says "likely" from an older look
		expect(names(quiet, [IMMICH])).toEqual(["open immich-server"]);
	});

	it("names nobody as a cause while the process list is old", () => {
		// the server's answer then says that no program can be named
		const [first, second] = card(PHOTOS, [IMMICH, ML], { stale: true }).people;
		expect([first?.certainty, second?.certainty]).toEqual(["open", "open"]);
		expect(first?.files.every((f) => f.inUse === null)).toBe(true);
		expect(card(PHOTOS, [], { stale: true }).after).toEqual([
			"neod could not see everything just now, so it cannot say that no files are open.",
		]);
	});

	it("makes one entry of a program with several processes, and opens the busiest", () => {
		const worker = (pid: number, readBps: number) =>
			proc({
				pid,
				name: "postgres",
				program: "postgres",
				app: PG1.app,
				readBps,
				writeBps: KB,
				nas: [
					{
						share: "photos",
						certainty: "open",
						folders: false,
						more: 0,
						files: [file()],
					},
				],
			});
		const silent = proc({
			pid: 9,
			name: "postgres",
			program: "postgres",
			app: PG1.app,
			readBps: 5 * KB,
		});
		const [one] = card(judged("photos", {}), [
			worker(1, 2 * KB),
			worker(2, 3 * KB),
			silent,
		]).people;
		expect(one).toMatchObject({
			name: "postgres",
			count: 3,
			app: "immich › database",
			readBps: 10 * KB,
			writeBps: 2 * KB,
			row: "nas:photos:postgres",
		});
		expect(one?.process.pid).toBe(9);
		// the same file of two workers is one line
		expect(one?.files).toHaveLength(1);
	});

	it("lists at most 5 files with In use, folders and unmapped paths", () => {
		const [likely, other] = card(PHOTOS, [IMMICH, ML]).people;
		expect(likely?.files.map((f) => f.text)).toEqual([
			"/2024/IMG_0412.HEIC",
			"/2024/IMG_0413.HEIC",
			"/2024/IMG_0415.MOV",
			"/2024 (folder)",
			"(deleted)",
		]);
		expect(likely?.files.map((f) => f.inUse !== null)).toEqual([
			true,
			true,
			false,
			false,
			false,
		]);
		expect(likely?.more).toBe("and 7 more");
		expect(other?.more).toBeNull();
		const [unmapped] = card(MEDIA, [FILEBROWSER]).people;
		expect(unmapped?.files[0]).toMatchObject({
			text: "/srv/Home Videos/beach-2019.mov",
			title:
				"the path as the app sees it; its place inside the share is not known",
		});
	});

	it("says In use for no holder that only has files open", () => {
		const [jellyfin] = card(MEDIA, [JELLYFIN]).people;
		expect(jellyfin?.files.map((f) => f.inUse)).toEqual([null]);
	});

	it("gives no number of further files that it cannot know", () => {
		const two = [1, 2].map((pid) =>
			proc({
				pid,
				name: "w",
				program: "w",
				nas: [
					{
						share: "photos",
						certainty: "open",
						folders: false,
						more: 3,
						files: [file({ path: `/${pid}` })],
					},
				],
			}),
		);
		expect(card(judged("photos", {}), two).people[0]?.more).toBe("and more");
	});

	it("does not call an undescribed process the host's", () => {
		const late = proc({
			pid: 3,
			name: "sh",
			command: "",
			user: "",
			nas: [
				{
					share: "photos",
					certainty: "open",
					folders: false,
					more: 0,
					files: [file()],
				},
			],
		});
		expect(card(judged("photos", {}), [late]).people[0]?.app).toBe("–");
	});
});

describe("what a card says when it names nobody", () => {
	const loud = (reason: ShareLive["judgement"]["reason"], partial = false) =>
		judged("media", { traffic: "data", reason, partial }, { readBps: 3 * MB });

	it.each([
		[
			"nobody-open",
			`No process on this server has a file open on media. ${WHY}`,
		],
		[
			"idle",
			`None of the programs with a file open on media read or wrote just now. ${WHY}`,
		],
		[
			"no-fit",
			`The programs with a file open on media read or wrote something just now, but not in amounts that fit this traffic. ${WHY}`,
		],
	] as const)("%s", (reason, text) => {
		expect(card(loud(reason)).after).toEqual([text]);
	});

	it("says that not everything was seen, and not that nobody has files open", () => {
		expect(card(loud("partial-list", true)).after).toEqual([
			"neod could not see everything just now, so the program is not known.",
		]);
	});

	it("says for a quiet share that nobody has a file open, only when neod saw", () => {
		const quiet = judged("media", {});
		expect(card(quiet).after).toEqual([
			"No process on this server has a file open here.",
		]);
		expect(card(judged("media", { partial: true })).after).toEqual([
			"neod could not see everything just now, so it cannot say that no files are open.",
		]);
		expect(card(quiet, [], { unlooked: true }).after).toEqual([
			"neod is taking its first look.",
		]);
		expect(card(BACKUPS, [], { unlooked: true }).after).toEqual([
			"neod is taking its first look.",
		]);
	});

	it("says that it does not know who has files open without a process list", () => {
		expect(card(PHOTOS, [], { listed: false }).after).toEqual([
			"The process list is not available, so it is not known who has files open here.",
		]);
	});

	it("says that a named program is gone instead of saying nobody", () => {
		expect(card(PHOTOS, []).after).toEqual([
			"A program named for this traffic is not in the process list any more.",
		]);
	});
});

describe("what the answer may add", () => {
	const facts = (share: ShareLive, processes: ProcessUse[], over = {}) =>
		answerFacts(
			{ ...BUSY, ...over },
			[share],
			shareCards(given([share], processes)),
		);

	it("says that the others read less only when all of them did", () => {
		expect(facts(PHOTOS, [IMMICH, ML])).toEqual({
			holds: true,
			othersLess: true,
		});
		expect(
			facts(PHOTOS, [IMMICH, { ...ML, readBps: 200 * MB }]).othersLess,
		).toBe(false);
		// no other program: nothing to say of it
		expect(facts(PHOTOS, [IMMICH]).othersLess).toBe(false);
		// somebody may not have been read
		const unsure = judged("photos", {
			...PHOTOS.judgement,
			partial: true,
		});
		expect(facts(unsure, [IMMICH, ML]).othersLess).toBe(false);
	});

	it("compares writes for writes", () => {
		const writing = judged("photos", {
			...PHOTOS.judgement,
			holders: [
				holder("immich-server", "likely", { direction: "write" }),
				holder("python3", "possible", { direction: "write" }),
			],
		});
		const over = { direction: "write" as const };
		expect(facts(writing, [IMMICH, ML], over).othersLess).toBe(true);
		expect(
			facts(writing, [IMMICH, { ...ML, writeBps: MB }], over).othersLess,
		).toBe(false);
	});

	it("knows whether the named program still has a file open there", () => {
		expect(facts(PHOTOS, [{ ...IMMICH, nas: [] }]).holds).toBe(false);
		expect(facts(PHOTOS, []).holds).toBe(false);
	});
});
