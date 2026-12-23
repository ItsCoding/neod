import { type HeldFile, ShareJudgement } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	BYTES_FLOOR,
	type JudgeFile,
	type JudgeProgram,
	type JudgeShare,
	type JudgeWindow,
	judge,
	movedBytes,
	oncePerPath,
	WRITE_BACK_MS,
} from "./judge.js";

const MB = 1_000_000;

const share = (name: string, o: Partial<JudgeShare> = {}): JudgeShare => ({
	share: name,
	readBytes: 0,
	writeBytes: 0,
	writeBytesSpan: o.writeBytes ?? 0,
	dataOps: 0,
	listOps: 0,
	checkOps: 0,
	neodChecks: 0,
	...o,
});

const program = (
	key: string,
	holds: JudgeProgram["holds"],
	o: Partial<JudgeProgram> = {},
): JudgeProgram => ({
	key,
	readBytes: 0,
	readOfChildren: 0,
	writeBytes: 0,
	writeBytesSpan: o.writeBytes ?? 0,
	writeOfChildrenSpan: 0,
	unknownBytes: false,
	holds,
	...o,
});

const file = (o: Partial<JudgeFile> = {}): JudgeFile => ({
	kind: "file",
	access: "read",
	inWindow: true,
	movedBytes: 0,
	movedBytesSpan: o.movedBytes ?? 0,
	...o,
});
const folder = () => file({ kind: "folder" });
const cwd = () => file({ kind: "cwd", access: null });
const on = (name: string, ...files: JudgeFile[]) => ({ share: name, files });

/** A program that reads one file on `name`: how far it moved, and what it read. */
const reader = (key: string, name: string, pos: number, read: number) =>
	program(key, [on(name, file({ movedBytes: pos * MB }))], {
		readBytes: read * MB,
	});

const window = (
	shares: JudgeShare[],
	programs: JudgeProgram[],
	partial = false,
): JudgeWindow => ({ shares, programs, partial });

/** `share: traffic, named, reason, holders as "key certainty"`. */
const said = (w: JudgeWindow) =>
	judge(w).map((j) => [
		j.share,
		j.traffic,
		j.named,
		j.reason,
		j.holders.map((h) => `${h.key} ${h.certainty}`),
	]);

const photos = (read: number, o: Partial<JudgeShare> = {}) =>
	share("photos", { readBytes: read * MB, ...o });
const listing = { listOps: 7000, checkOps: 600 };

const immich = () => [
	reader("immich-server", "photos", 30, 74),
	reader("python3", "photos", 0, 5.4),
];
const IMMICH = [
	[
		"photos",
		"data",
		"likely",
		null,
		["immich-server likely", "python3 possible"],
	],
];

/** A log renamed while open: the same fd and position under a new name. */
const renamed = (below: string): HeldFile => ({
	fd: 3,
	mountPoint: "/mnt/neo/media",
	below,
	kind: "file",
	access: "read",
	append: false,
	pos: 100 * MB,
	deleted: false,
	source: null,
});

/** A server that starts helpers while it reads: moved 40, read 42, `children` of them in looks where it reaped one. */
const helped = (children: number) =>
	program("immich", [on("photos", file({ movedBytes: 40 * MB }))], {
		readBytes: 42 * MB,
		readOfChildren: children * MB,
	});

// The 26 examples of design 3.6, by number; from 27 on the cases found in review.
const TABLE: [number, string, JudgeWindow, unknown][] = [
	[
		1,
		"holder with a log line",
		window(
			[share("media", { listOps: 14, checkOps: 25 })],
			[program("jellyfin", [on("media", folder())], { writeBytes: 4000 })],
		),
		[["media", "requests", "nobody", "no-fit", ["jellyfin open"]]],
	],
	[
		2,
		"the same with somebody else's data",
		window(
			[share("media", { readBytes: 18 * MB })],
			[program("jellyfin", [on("media", folder())], { writeBytes: 4000 })],
		),
		[["media", "data", "nobody", "no-fit", ["jellyfin open"]]],
	],
	[
		3,
		"the log file is on the share",
		window(
			[share("media", { writeBytes: 4000 })],
			[
				program(
					"jellyfin",
					[on("media", file({ access: "write", movedBytes: 4000 }))],
					{ writeBytes: 4000 },
				),
			],
		),
		[["media", "data", "likely", null, ["jellyfin likely"]]],
	],
	[
		4,
		"folder scan",
		window(
			[share("media", listing)],
			[program("jellyfin", [on("media", folder())])],
		),
		[["media", "requests", "nobody", "idle", ["jellyfin open"]]],
	],
	[
		5,
		"folder scan that also reads its local database",
		window(
			[share("media", listing)],
			[program("jellyfin", [on("media", folder())], { readBytes: 40 * MB })],
		),
		[["media", "requests", "nobody", "no-fit", ["jellyfin open"]]],
	],
	[
		6,
		"backup to the share",
		window(
			[share("backups", { readBytes: MB, writeBytes: 56 * MB })],
			[
				program(
					"restic",
					[on("backups", file({ access: "write", movedBytes: 16 * MB }))],
					{ readBytes: 75 * MB, writeBytes: 57 * MB },
				),
			],
		),
		[["backups", "data", "likely", null, ["restic likely"]]],
	],
	[
		7,
		"the same, only a folder seen",
		window(
			[share("backups", { writeBytes: 56 * MB })],
			[program("restic", [on("backups", folder())], { writeBytes: 57 * MB })],
		),
		[["backups", "data", "possible", null, ["restic possible"]]],
	],
	[
		8,
		"copy from the share",
		window([photos(62)], [reader("rsync", "photos", 60, 62)]),
		[["photos", "data", "likely", null, ["rsync likely"]]],
	],
	[
		9,
		"VM or database at fixed positions, alone",
		window(
			[share("backups", { readBytes: 29 * MB })],
			[
				program("web-01", [on("backups", file({ access: "readwrite" }))], {
					readBytes: 30 * MB,
				}),
			],
		),
		[["backups", "data", "likely", null, ["web-01 likely"]]],
	],
	[
		10,
		"the same VM, mostly on the local disk",
		window(
			[share("backups", { readBytes: 29 * MB })],
			[
				program("web-01", [on("backups", file({ access: "readwrite" }))], {
					readBytes: 200 * MB,
				}),
			],
		),
		[["backups", "data", "possible", null, ["web-01 possible"]]],
	],
	[
		11,
		"database and another holder of similar size",
		window(
			[photos(50)],
			[reader("postgres", "photos", 0, 30), reader("python3", "photos", 0, 20)],
		),
		[
			[
				"photos",
				"data",
				"possible",
				null,
				["postgres possible", "python3 possible"],
			],
		],
	],
	[
		12,
		"write-back up to 35 s later",
		window(
			[share("photos", { writeBytes: 32 * MB })],
			[
				program("cp", [on("photos", file({ access: "write" }))], {
					writeBytesSpan: 32 * MB,
				}),
			],
		),
		[["photos", "data", "likely", null, ["cp likely"]]],
	],
	[
		13,
		"write-back later than that",
		window(
			[share("photos", { writeBytes: 32 * MB })],
			[program("cp", [on("photos", file({ access: "write" }))])],
		),
		[["photos", "data", "nobody", "idle", ["cp open"]]],
	],
	[
		14,
		"two readers, about equal",
		window(
			[photos(60)],
			[reader("A", "photos", 30, 31), reader("B", "photos", 28, 29)],
		),
		[["photos", "data", "possible", null, ["A possible", "B possible"]]],
	],
	[
		15,
		"two readers, one clearly bigger",
		window(
			[photos(60)],
			[reader("A", "photos", 40, 41), reader("B", "photos", 18, 19)],
		),
		[["photos", "data", "likely", null, ["A likely", "B possible"]]],
	],
	[
		16,
		"a reader and a small second one",
		window([photos(72)], immich()),
		IMMICH,
	],
	[
		17,
		"one reads, one writes",
		window(
			[photos(60, { writeBytes: 40 * MB })],
			[
				reader("A", "photos", 55, 60),
				program(
					"B",
					[on("photos", file({ access: "write", movedBytes: 38 * MB }))],
					{ writeBytes: 40 * MB },
				),
			],
		),
		[["photos", "data", "likely", null, ["A likely", "B likely"]]],
	],
	// 18 and 19 differ from 16 only in the paths, which `judge` does not see (share-path.test.ts has them).
	[18, "container with a bind mount", window([photos(72)], immich()), IMMICH],
	[
		19,
		"the same, with no share path known",
		window([photos(72)], immich()),
		IMMICH,
	],
	[
		20,
		"ended children counted on their parent",
		window(
			[photos(40)],
			[
				program("bash", [on("photos", cwd())], {
					readBytes: 40 * MB,
					readOfChildren: 40 * MB,
				}),
			],
		),
		[["photos", "data", "possible", null, ["bash possible"]]],
	],
	[
		21,
		"the same, and the parent has a script file open there",
		window(
			[photos(40)],
			[
				program("bash", [on("photos", file())], {
					readBytes: 40 * MB,
					readOfChildren: 40 * MB,
				}),
			],
		),
		[["photos", "data", "possible", null, ["bash possible"]]],
	],
	[
		22,
		"a player that reads from memory",
		window(
			[share("media", { readBytes: 60 * MB })],
			[reader("jellyfin", "media", 10, 0)],
		),
		[["media", "data", "nobody", "idle", ["jellyfin open"]]],
	],
	[
		23,
		"works on one share, idle file on another",
		window(
			[photos(58), share("media", { readBytes: 40 * MB })],
			[
				program(
					"X",
					[on("photos", file({ movedBytes: 55 * MB })), on("media", file())],
					{ readBytes: 60 * MB },
				),
			],
		),
		[
			["photos", "data", "likely", null, ["X likely"]],
			["media", "data", "possible", null, ["X possible"]],
		],
	],
	[
		24,
		"eight workers of one program",
		window(
			[photos(80)],
			[
				program(
					"php-fpm",
					[
						on(
							"photos",
							...Array.from({ length: 8 }, () => file({ movedBytes: 10 * MB })),
						),
					],
					{ readBytes: 80 * MB },
				),
			],
		),
		[["photos", "data", "likely", null, ["php-fpm likely"]]],
	],
	[
		25,
		"a smaller mover beside a VM that explains more",
		window(
			[photos(56)],
			[reader("cp", "photos", 16, 16), reader("web-01", "photos", 0, 40)],
		),
		[["photos", "data", "possible", null, ["web-01 possible", "cp possible"]]],
	],
	[
		26,
		"only neod's check",
		window(
			[share("backups", { checkOps: 1, neodChecks: 1 })],
			[program("restic", [on("backups", file())])],
		),
		[["backups", "neod-check", "nobody", null, ["restic open"]]],
	],
	[
		27,
		"a film resumed far into the file beside the real reader",
		window(
			[photos(60)],
			[reader("cp", "photos", 38, 38), reader("jellyfin", "photos", 2000, 20)],
		),
		[["photos", "data", "likely", null, ["cp likely", "jellyfin possible"]]],
	],
	[
		28,
		"the resumed film alone, the real reader unseen",
		window([photos(60)], [reader("jellyfin", "photos", 2000, 20)]),
		[["photos", "data", "possible", null, ["jellyfin possible"]]],
	],
	[
		29,
		"a log renamed while open",
		window(
			[share("media", { readBytes: 18 * MB })],
			[
				program(
					"tail",
					[
						on(
							"media",
							file({
								movedBytes: movedBytes(
									[renamed("/app.log")],
									[renamed("/app.log.1")],
									false,
								)[0]?.movedBytes,
							}),
						),
					],
					{ readBytes: 5 * MB },
				),
			],
		),
		[["media", "data", "possible", null, ["tail possible"]]],
	],
	[
		30,
		"the bigger mover, its bytes all in looks where it reaped a child",
		window([photos(60)], [reader("cp", "photos", 18, 19), helped(42)]),
		[["photos", "data", "possible", null, ["immich possible", "cp possible"]]],
	],
	[
		31,
		"the bigger mover, a part of its bytes in such looks",
		window([photos(60)], [reader("cp", "photos", 18, 19), helped(25)]),
		[["photos", "data", "possible", null, ["immich possible", "cp possible"]]],
	],
	[
		32,
		"the only mover is in doubt, a fitting idle holder beside it",
		window(
			[photos(60)],
			[
				program("bash", [on("photos", file({ movedBytes: 16 * MB }))], {
					readBytes: 16 * MB,
					readOfChildren: 16 * MB,
				}),
				reader("vm", "photos", 0, 60),
			],
		),
		[["photos", "data", "possible", null, ["vm possible", "bash possible"]]],
	],
	[
		33,
		"a fitting holder that has something open on another busy share too",
		window(
			[photos(56), share("media", { readBytes: 40 * MB })],
			[
				reader("cp", "photos", 16, 16),
				program("web-01", [on("photos", file()), on("media", file())], {
					readBytes: 40 * MB,
				}),
			],
		),
		[
			["photos", "data", "possible", null, ["web-01 possible", "cp possible"]],
			["media", "data", "possible", null, ["web-01 possible"]],
		],
	],
	[
		34,
		"many files each moved within the bound",
		window(
			[photos(60)],
			[
				reader("cp", "photos", 25, 25),
				program(
					"indexer",
					[
						on(
							"photos",
							...Array.from({ length: 10 }, () =>
								file({ movedBytes: 30 * MB }),
							),
						),
					],
					{ readBytes: 16 * MB },
				),
			],
		),
		[["photos", "data", "possible", null, ["cp possible", "indexer possible"]]],
	],
	[
		35,
		"a mover beside a database whose bytes are not all read",
		window(
			[photos(60)],
			[
				reader("cp", "photos", 16, 16),
				program("postgres", [on("photos", file())], {
					readBytes: 50 * MB,
					unknownBytes: true,
				}),
			],
		),
		[
			[
				"photos",
				"data",
				"possible",
				null,
				["postgres possible", "cp possible"],
			],
		],
	],
];

// ---- doubt about one program never helps another (design 13.11) ----

const NONE = { readBytes: 0, writeBytes: 0, writeBytesSpan: 0 };
const childrens = (p: JudgeProgram, part: number): Partial<JudgeProgram> => ({
	// only ever more doubt than the row has
	readOfChildren: Math.max(p.readOfChildren, p.readBytes * part),
	writeOfChildrenSpan: Math.max(p.writeOfChildrenSpan, p.writeBytesSpan * part),
});

/** A way to know less about one program; `itself`: it must not gain by it either. */
const DOUBTS: {
	name: string;
	itself: boolean;
	of: (p: JudgeProgram) => JudgeProgram;
	shares?: JudgeShare[];
}[] = [
	{
		name: "all its bytes may be a child's",
		itself: true,
		of: (p) => ({ ...p, ...childrens(p, 1) }),
	},
	{
		name: "half its bytes may be a child's",
		itself: true,
		of: (p) => ({ ...p, ...childrens(p, 0.5) }),
	},
	{
		name: "its bytes are not all known",
		itself: false,
		of: (p) => ({ ...p, unknownBytes: true }),
	},
	{
		name: "its bytes are not known at all",
		itself: false,
		of: (p) => ({
			...p,
			...NONE,
			readOfChildren: 0,
			writeOfChildrenSpan: 0,
			unknownBytes: true,
		}),
	},
	{
		name: "it has a file open on another busy share too",
		itself: true,
		of: (p) => ({ ...p, holds: [...p.holds, on("elsewhere", file())] }),
		shares: [share("elsewhere", { readBytes: MB, writeBytes: MB })],
	},
];

const RANKS = { open: 0, possible: 1, likely: 2 };

/** Every holder that is more certain in `after` than it was in `before`, on the shares of `before`. */
function gained(before: JudgeWindow, after: JudgeWindow, but: string | null) {
	const then = judge(before);
	const now = judge(after);
	return then.flatMap((judgement) =>
		(now.find((j) => j.share === judgement.share)?.holders ?? []).flatMap(
			(h) => {
				if (h.key === but) return [];
				const was =
					judgement.holders.find((o) => o.key === h.key)?.certainty ?? "open";
				return RANKS[h.certainty] > RANKS[was]
					? [`${judgement.share} ${h.key}: ${was} -> ${h.certainty}`]
					: [];
			},
		),
	);
}

describe("judge: doubt about one program never makes anybody more certain", () => {
	it.each(DOUBTS)("$name", ({ itself, of, shares = [] }) => {
		const found = TABLE.flatMap(([n, , input]) =>
			input.programs.flatMap((doubted) => {
				const after = {
					...input,
					shares: [...input.shares, ...shares],
					programs: input.programs.map((p) => (p === doubted ? of(p) : p)),
				};
				return gained(input, after, itself ? null : doubted.key).map(
					(g) => `row ${n}, doubting ${doubted.key}: ${g}`,
				);
			}),
		);
		expect(found).toEqual([]);
	});

	it("nor does a look that missed a holder, or its files", () => {
		const found = TABLE.flatMap(([n, , input]) =>
			input.programs.flatMap((missed) => {
				const others = input.programs.filter((p) => p !== missed);
				const unlisted = {
					...missed,
					holds: missed.holds.map((h) => ({ ...h, files: [] })),
				};
				return [others, [...others, unlisted]].flatMap((programs) =>
					gained(input, { ...input, programs, partial: true }, null).map(
						(g) => `row ${n}, without ${missed.key}: ${g}`,
					),
				);
			}),
		);
		expect(found).toEqual([]);
	});

	it("bytes of children do not bring a too busy program into the fitting range", () => {
		const own = program("sh", [on("photos", file())], {
			readBytes: 200 * MB,
			readOfChildren: 160 * MB,
		});
		expect(said(window([photos(40)], [own]))).toEqual([
			["photos", "data", "possible", null, ["sh possible"]],
		]);
	});
});

describe("judge: the examples of design 3.6", () => {
	it("has all 26 rows, and the cases after them", () => {
		expect(TABLE.map((row) => row[0])).toEqual(
			Array.from({ length: 35 }, (_, i) => i + 1),
		);
	});

	it.each(TABLE)("row %i: %s", (_n, _name, input, want) => {
		expect(said(input)).toEqual(want);
		for (const judgement of judge(input))
			expect(ShareJudgement.parse(judgement)).toEqual(judgement);
	});

	it("says which direction and whether the position moved", () => {
		const [backups] = judge(TABLE[5]?.[2] as JudgeWindow);
		expect(backups?.holders).toEqual([
			{
				key: "restic",
				certainty: "likely",
				direction: "write",
				moved: true,
				alsoPossible: "read",
			},
		]);
		const [vm] = judge(TABLE[8]?.[2] as JudgeWindow);
		expect(vm?.holders).toEqual([
			{
				key: "web-01",
				certainty: "likely",
				direction: "read",
				moved: false,
				alsoPossible: null,
			},
		]);
		const [idle] = judge(TABLE[12]?.[2] as JudgeWindow);
		expect(idle?.holders).toEqual([
			{
				key: "cp",
				certainty: "open",
				direction: null,
				moved: false,
				alsoPossible: null,
			},
		]);
	});
});

describe("judge: doubt, over a grid of two holders", () => {
	// moved, read and the part of the read that may be a child's, against a share that read 60 MB
	const variants = [0, 16, 40, 90].flatMap((pos) =>
		[0, 16, 42, 130].flatMap((read) =>
			[0, 0.75].map((part) => (key: string) => ({
				...reader(key, "photos", pos, read),
				readOfChildren: read * part * MB,
			})),
		),
	);
	const pairs = variants.flatMap((a) =>
		variants.map((b) => window([photos(60)], [a("a"), b("b")])),
	);

	it.each(DOUBTS)("$name", ({ itself, of, shares = [] }) => {
		const found = pairs.flatMap((input, n) =>
			input.programs.flatMap((doubted) =>
				gained(
					input,
					{
						...input,
						shares: [...input.shares, ...shares],
						programs: input.programs.map((p) => (p === doubted ? of(p) : p)),
					},
					itself ? null : doubted.key,
				).map((g) => `pair ${n}, doubting ${doubted.key}: ${g}`),
			),
		);
		expect(found.slice(0, 5)).toEqual([]);
	});
});

/** The certainty of each holder, one share. */
const certain = (w: JudgeWindow) =>
	judge(w)[0]?.holders.map((h) => `${h.key} ${h.certainty}`);

describe("judge: the edges", () => {
	const S = 40 * MB;
	const one = (p: JudgeProgram, read = S) =>
		window([share("photos", { readBytes: read })], [p]);
	const worker = (pos: number, read: number, ofChildren = 0) =>
		program("a", [on("photos", file({ movedBytes: pos }))], {
			readBytes: read,
			readOfChildren: ofChildren,
		});
	const still = (read: number) => worker(0, read);

	it("exactly a quarter is a real part", () => {
		expect(certain(one(worker(S / 4, S / 4)))).toEqual(["a likely"]);
		expect(certain(one(worker(S / 4 - 1, S / 4)))).toEqual(["a possible"]);
		expect(certain(one(worker(S / 4, S / 4 - 1)))).toEqual(["a possible"]);
	});

	it("exactly half and exactly double still fit", () => {
		expect(certain(one(still(S / 2)))).toEqual(["a likely"]);
		expect(certain(one(still(2 * S)))).toEqual(["a likely"]);
		expect(certain(one(still(S / 2 - 1)))).toEqual(["a possible"]);
		expect(certain(one(still(2 * S + 1)))).toEqual(["a possible"]);
	});

	it("nothing fits below 1 MiB", () => {
		const floor = BYTES_FLOOR;
		expect(certain(one(still(floor), floor))).toEqual(["a likely"]);
		expect(certain(one(still(floor - 1), floor - 1))).toEqual(["a possible"]);
	});

	it("a twentieth is weak, less only holds the file open", () => {
		expect(certain(one(still(S / 20)))).toEqual(["a possible"]);
		expect(certain(one(still(S / 20 - 1)))).toEqual(["a open"]);
	});

	it("a window without a write names nobody for writes, whatever was written before", () => {
		const wrote = program(
			"cp",
			[on("photos", file({ access: "write", movedBytesSpan: S }))],
			{ writeBytesSpan: S },
		);
		const span = { writeBytesSpan: S };
		expect(said(window([share("photos", span)], [wrote]))).toEqual([
			["photos", "none", "nobody", null, ["cp open"]],
		]);
		expect(
			said(window([share("photos", { ...span, checkOps: 9 })], [wrote])),
		).toEqual([["photos", "requests", "nobody", "no-fit", ["cp open"]]]);
		expect(WRITE_BACK_MS).toBe(35_000);
	});

	const movers = (m1: number, m2: number) =>
		window(
			[share("photos", { readBytes: S })],
			[
				program("a", [on("photos", file({ movedBytes: m1 }))], {
					readBytes: S,
				}),
				program("b", [on("photos", file({ movedBytes: m2 }))], {
					readBytes: S,
				}),
			],
		);

	it("of two movers one is likely when it moved at least twice as far", () => {
		expect(certain(movers(S / 2, S / 4))).toEqual(["a likely", "b possible"]);
		expect(certain(movers(S / 2 - 1, S / 4))).toEqual([
			"a possible",
			"b possible",
		]);
	});

	it("a mover is not likely beside a fitting program with twice its bytes", () => {
		const beside = (read: number) =>
			window(
				[share("photos", { readBytes: S })],
				[
					worker(S / 4, S / 2),
					program("vm", [on("photos", file())], { readBytes: read }),
				],
			);
		expect(certain(beside(S))).toEqual(["vm possible", "a possible"]);
		expect(certain(beside(S - 1))).toEqual(["a likely", "vm possible"]);
	});

	it("fits is not likely beside a holder with half as many bytes, idle file or folder", () => {
		const beside = (read: number) =>
			window(
				[share("photos", { readBytes: S })],
				[still(S), program("b", [on("photos", folder())], { readBytes: read })],
			);
		expect(certain(beside(S / 2))).toEqual(["a possible", "b possible"]);
		expect(certain(beside(S / 2 - 1))).toEqual(["a likely", "b possible"]);
	});

	it("a folder or a working folder never makes likely", () => {
		for (const held of [folder(), cwd()])
			expect(
				certain(one(program("a", [on("photos", held)], { readBytes: S }))),
			).toEqual(["a possible"]);
	});

	it("a file opened for the other direction is no evidence", () => {
		const wrote = program(
			"a",
			[on("photos", file({ access: "write", movedBytes: S }))],
			{ readBytes: S },
		);
		expect(certain(one(wrote))).toEqual(["a possible"]);
	});

	it("bytes of ended children never make likely, a moved position or not", () => {
		expect(certain(one(worker(S, S, S)))).toEqual(["a possible"]);
		expect(certain(one(worker(S / 4, S, (S * 3) / 4)))).toEqual(["a likely"]);
		// only its own bytes say how far a position can have moved by traffic
		expect(certain(one(worker(S / 2 + 1, S, (S * 3) / 4)))).toEqual([
			"a possible",
		]);
	});

	it("a position that moved more than twice the program's bytes was sought", () => {
		expect(certain(one(worker(S / 2, S / 4)))).toEqual(["a likely"]);
		expect(certain(one(worker(S / 2 + 1, S / 4)))).toEqual(["a possible"]);
		const [sought] = judge(one(worker(S, S / 4)));
		expect(sought?.holders[0]?.moved).toBe(false);
	});

	it("counts the files that did not jump", () => {
		const two = program(
			"a",
			[
				on("photos", file({ movedBytes: 50 * S }), file({ movedBytes: S / 4 })),
				on("media"),
			],
			{ readBytes: S / 4 },
		);
		const [judgement] = judge(one(two));
		expect(judgement?.holders[0]).toMatchObject({
			certainty: "likely",
			moved: true,
		});
	});

	const blind = (pos: number, read = 0) =>
		program("blind", [on("photos", file({ movedBytes: pos }))], {
			readBytes: read,
			unknownBytes: true,
		});

	it("with unknown bytes a moved position makes at most possible", () => {
		expect(certain(one(blind(S)))).toEqual(["blind possible"]);
		expect(certain(one(blind(S / 4)))).toEqual(["blind possible"]);
		expect(certain(one(blind(S / 4 - 1)))).toEqual(["blind open"]);
		// what is known of them is only a part: it never fits
		expect(certain(one(blind(0, S)))).toEqual(["blind possible"]);
	});

	const beside = (other: JudgeProgram, a: JudgeProgram) =>
		window([share("photos", { readBytes: S })], [other, a]);

	it("a holder with unknown bytes stops fits from naming anybody likely", () => {
		expect(certain(beside(blind(0), still(S)))).toEqual([
			"a possible",
			"blind open",
		]);
	});

	it("no mover is likely beside a file of a holder whose bytes are not known", () => {
		expect(certain(beside(blind(S / 4), worker(S / 2, S)))).toEqual([
			"a possible",
			"blind possible",
		]);
		expect(certain(beside(blind(0), worker(S / 2, S)))).toEqual([
			"a possible",
			"blind open",
		]);
		// a folder cannot have carried the bytes
		const listing = program("b", [on("photos", folder())], {
			unknownBytes: true,
		});
		expect(certain(beside(listing, worker(S / 2, S)))).toEqual([
			"a likely",
			"b open",
		]);
	});

	it("a position that only all of a program's bytes explain still speaks against others", () => {
		// b moved as far as a: its own bytes do not explain that, all of them do
		const b = (read: number) =>
			program("b", [on("photos", file({ movedBytes: S / 2 }))], {
				readBytes: read,
				readOfChildren: read,
			});
		expect(certain(beside(b(S / 4), worker(S / 2, S)))).toEqual([
			"a possible",
			"b possible",
		]);
		// not even all of them: it was sought
		expect(certain(beside(b(S / 4 - 1), worker(S / 2, S)))).toEqual([
			"a likely",
			"b possible",
		]);
	});

	it("with holders whose bytes are not known the list is not whole", () => {
		expect(said(one(blind(0)))).toEqual([
			["photos", "data", "nobody", "partial-list", ["blind open"]],
		]);
		expect(said(beside(blind(0), still(1)))).toEqual([
			["photos", "data", "nobody", "partial-list", ["a open", "blind open"]],
		]);
	});

	it("after a partial look says of holders none of which is named only that the list is partial", () => {
		const at = (p: JudgeProgram, partial: boolean) =>
			said(window([share("photos", { readBytes: S })], [p], partial))[0]?.[3];
		expect(at(still(0), false)).toBe("idle");
		expect(at(still(0), true)).toBe("partial-list");
		expect(at(still(1), false)).toBe("no-fit");
		expect(at(still(1), true)).toBe("partial-list");
	});

	it("says on every judgement whether holders or bytes are missing", () => {
		const whole = (p: JudgeProgram, partial: boolean) =>
			judge(window([share("photos")], [p], partial))[0]?.partial;
		expect(whole(still(0), false)).toBe(false);
		expect(whole(still(0), true)).toBe(true);
		expect(whole(blind(0), false)).toBe(true);
	});

	it("after a partial look without a holder does not say that nobody has a file open", () => {
		const empty = (partial: boolean) =>
			said(window([share("photos", { readBytes: S })], [], partial));
		expect(empty(false)).toEqual([
			["photos", "data", "nobody", "nobody-open", []],
		]);
		expect(empty(true)).toEqual([
			["photos", "data", "nobody", "partial-list", []],
		]);
	});

	it("with holders missing from the look nobody is likely", () => {
		const seen = (p: JudgeProgram) =>
			window([share("photos", { readBytes: S })], [p], true);
		expect(certain(seen(still(S)))).toEqual(["a possible"]);
		expect(certain(seen(worker(S, S)))).toEqual(["a possible"]);
		// the write direction has the same guard
		const writer = program(
			"a",
			[on("photos", file({ access: "write", movedBytes: S }))],
			{ writeBytes: S },
		);
		expect(
			certain(window([share("photos", { writeBytes: S })], [writer], true)),
		).toEqual(["a possible"]);
	});

	it("a mover whose own bytes are less than a quarter of the share's is possible", () => {
		const parent = (children: number) => ({
			...reader("a", "photos", 10, 20),
			readOfChildren: children * MB,
		});
		expect(certain(window([photos(40)], [parent(10)]))).toEqual(["a likely"]);
		expect(certain(window([photos(40)], [parent(12)]))).toEqual(["a possible"]);
	});

	it("a rival too busy only by its children's bytes still speaks against a mover", () => {
		const vm = (children: number) => ({
			...reader("vm", "photos", 0, 100),
			readOfChildren: children * MB,
		});
		const both = (children: number) =>
			window([photos(40)], [reader("a", "photos", 20, 20), vm(children)]);
		expect(certain(both(40))).toEqual(["vm possible", "a possible"]);
		// all of it its own: far more than the share read, so it read elsewhere
		expect(certain(both(0))).toEqual(["a likely", "vm possible"]);
	});

	it("an idle holder of another busy share does not spoil fits of a quiet one", () => {
		const both = program("a", [on("photos", file()), on("media", file())], {
			readBytes: S,
		});
		const quiet = share("media");
		const busy = share("media", { readBytes: 1 });
		const at = (media: JudgeShare) =>
			certain(window([share("photos", { readBytes: S }), media], [both]));
		expect(at(quiet)).toEqual(["a likely"]);
		expect(at(busy)).toEqual(["a possible"]);
	});

	it("reading counts only what was open in the window", () => {
		const gone = program("a", [on("photos", file({ inWindow: false }))], {
			readBytes: S,
		});
		expect(said(one(gone))).toEqual([
			["photos", "data", "nobody", "nobody-open", []],
		]);
	});

	it("writing counts a file closed before the window, its data goes out later", () => {
		const gone = program(
			"cp",
			[on("photos", file({ access: "write", inWindow: false }))],
			{ writeBytesSpan: S },
		);
		expect(said(window([share("photos", { writeBytes: S })], [gone]))).toEqual([
			["photos", "data", "likely", null, ["cp likely"]],
		]);
	});

	it("tells neod's own check from requests of somebody else", () => {
		const traffic = (o: Partial<JudgeShare>) =>
			judge(window([share("photos", o)], []))[0]?.traffic;
		expect(traffic({})).toBe("none");
		expect(traffic({ neodChecks: 1 })).toBe("none");
		expect(traffic({ checkOps: 2, neodChecks: 2 })).toBe("neod-check");
		expect(traffic({ checkOps: 2, neodChecks: 1 })).toBe("requests");
		expect(traffic({ checkOps: 1 })).toBe("requests");
		expect(traffic({ checkOps: 1, neodChecks: 1, listOps: 1 })).toBe(
			"requests",
		);
		expect(traffic({ dataOps: 1 })).toBe("requests");
		expect(traffic({ writeBytes: 1 })).toBe("data");
	});
});

describe("movedBytes", () => {
	const held = (fd: number, pos: number, o: Partial<HeldFile> = {}) => ({
		fd,
		mountPoint: "/mnt/neo/photos",
		below: `/f${fd}`,
		kind: "file" as const,
		access: "read" as const,
		append: false,
		pos,
		deleted: false,
		source: null,
		...o,
	});
	const moved = (before: HeldFile[] | null, now: HeldFile[], partial = false) =>
		movedBytes(before, now, partial).map(
			(f) => `${f.below} ${f.access} ${f.movedBytes}`,
		);

	it("is how far a position moved forward, per fd and path", () => {
		expect(
			moved([held(3, 100), held(4, 900)], [held(3, 150), held(4, 100)]),
		).toEqual(["/f3 read 50", "/f4 read 0"]);
	});

	it("counts a new file from 0, unless opened to append", () => {
		expect(moved([], [held(3, 70), held(4, 70, { append: true })])).toEqual([
			"/f3 read 70",
			"/f4 read 0",
		]);
		expect(moved([held(3, 40, { below: "/old" })], [held(3, 70)])).toEqual([
			"/f3 read 70",
		]);
	});

	it("adds nothing for new files without a whole look before", () => {
		expect(moved(null, [held(3, 70)])).toEqual(["/f3 read 0"]);
		expect(moved([held(3, 40)], [held(3, 70), held(4, 9)], true)).toEqual([
			"/f3 read 30",
			"/f4 read 0",
		]);
	});

	it("does not count a file from 0 because it was just deleted", () => {
		const gone = held(3, 70, { below: "", deleted: true });
		expect(moved([held(3, 40)], [gone])).toEqual([" read 0"]);
		expect(moved([{ ...gone, pos: 40 }], [gone])).toEqual([" read 30"]);
	});

	it("gives a folder and a working folder no movement", () => {
		const dir = held(3, 70, { kind: "folder" });
		const at = held(0, 0, { kind: "cwd", fd: null, access: null, pos: null });
		expect(moved([], [dir, at])).toEqual(["/f3 read 0", "/f0 null 0"]);
	});

	it("counts a path that is open twice once, the largest movement", () => {
		const two = [held(3, 70), held(4, 90, { below: "/f3" })];
		expect(moved([], two)).toEqual(["/f3 read 90"]);
	});

	it("keeps the two directions of a path apart", () => {
		const two = [held(3, 7), held(4, 90, { below: "/f3", access: "write" })];
		expect(moved([], two)).toEqual(["/f3 read 7", "/f3 write 90"]);
		const same = [held(3, 7), held(4, 7, { below: "/f3", access: "write" })];
		expect(moved([], same)).toEqual(["/f3 readwrite 7"]);
	});

	it("merges the processes of one program the same way", () => {
		const each = movedBytes([], [held(3, 70)], false);
		expect(oncePerPath([...each, ...each])).toEqual(each);
	});
});

describe("judge: both directions", () => {
	it("keeps the weaker one of a program likely in the other", () => {
		const S = 40 * MB;
		const a = program(
			"a",
			[
				on(
					"photos",
					file({ access: "readwrite", movedBytes: S, movedBytesSpan: 0 }),
				),
			],
			{ readBytes: S, writeBytes: S / 10 },
		);
		const [judgement] = judge(
			window([share("photos", { readBytes: S, writeBytes: S })], [a]),
		);
		expect(judgement?.holders).toEqual([
			{
				key: "a",
				certainty: "likely",
				direction: "read",
				moved: true,
				alsoPossible: "write",
			},
		]);
	});
});
