import { get as httpGet } from "node:http";
import {
	type TakeoutDuplicateScope,
	type TakeoutReportRow,
	TRANSPORT_REFUSED_MESSAGE,
} from "@neo/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { lanOf } from "../../../test/signin.js";
import type { Auth } from "../../auth/sessions.js";
import type { Csrf } from "../../csrf.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { audit } from "../../db/schema.js";
import type { PanelPolicy } from "../../panel-policy.js";
import {
	CSV_HEADER,
	CSV_ROUTE,
	csvCell,
	csvLine,
	DUPLICATES_HEADER,
	registerTakeoutCsvRoute,
} from "./csv-route.js";
import type { DuplicateCsvRow } from "./index-reader.js";

// The CSV of a list of the report: names are the owner's, so it is the panel's (a cookie session) and every cell is made safe for
// a spreadsheet.

const ORIGIN = "https://neo.example.test";
const refusal = vi.fn();
let app: FastifyInstance;
let db: ReturnType<typeof openDb>;
let opened: { categories: string[]; filter: unknown; closed: boolean }[];
let rows: TakeoutReportRow[];
let report = true;
let dupes: DuplicateCsvRow[];
let dupesOpened: { scopes: string[]; closed: boolean }[];
let peer = "127.0.0.1";
let limit: number | undefined;

const row = (over: Partial<TakeoutReportRow> = {}): TakeoutReportRow => ({
	id: 1,
	name: "IMG_0001.jpg",
	folder: "Photos from 2019",
	icloudDate: Date.UTC(2019, 5, 1, 12, 0, 0),
	bestDate: Date.UTC(2019, 5, 1, 10, 0, 0),
	source: "google",
	confidence: "high",
	rule: 1,
	kind: "photo",
	year: 2019,
	extra: null,
	...over,
});

beforeEach(async () => {
	refusal.mockClear();
	opened = [];
	rows = [row()];
	report = true;
	dupes = [];
	dupesOpened = [];
	peer = "127.0.0.1";
	limit = undefined;
	db = openDb(":memory:");
	runMigrations(db);
	const auth = {
		validate: (cookie: string) =>
			cookie.includes("neo_session=ok")
				? { id: "s1", ownerId: "owner1" }
				: null,
		isActive: () => true,
	} as unknown as Auth;
	const policy = {
		allowedOrigins: () => [ORIGIN],
		hostAllowed: () => true,
		transportMode: () => "interim",
		clientIp: () => "9.9.9.9",
	} as unknown as PanelPolicy;
	app = Fastify();
	registerTakeoutCsvRoute(app, {
		db,
		clock: () => 1,
		auth,
		networkOf: lanOf,
		csrf: { token: () => "t", valid: () => true } as unknown as Csrf,
		policy,
		refusal,
		peerAddress: () => peer,
		get maxMs() {
			return limit;
		},
		takeout: () => ({
			openDuplicatesCsv: () => {
				if (!report) return null;
				const entry = { scopes: [] as string[], closed: false };
				dupesOpened.push(entry);
				return {
					rows: (scope: TakeoutDuplicateScope) => {
						entry.scopes.push(scope);
						return dupes.filter((d) => d.scope === scope);
					},
					close: () => {
						entry.closed = true;
					},
				};
			},
			openCsv: (filter) => {
				if (!report) return null;
				const entry = {
					categories: [] as string[],
					filter,
					closed: false,
				};
				opened.push(entry);
				return {
					rows: (category) => {
						entry.categories.push(category);
						return rows[Symbol.iterator]();
					},
					close: () => {
						entry.closed = true;
					},
				};
			},
		}),
	});
	await app.ready();
});
afterEach(async () => {
	await app.close();
});

const get = (
	query: string,
	headers: Record<string, string> = { origin: ORIGIN },
	cookie = "neo_session=ok",
) =>
	app.inject({
		method: "GET",
		url: `${CSV_ROUTE}?${query}`,
		headers: { ...(cookie ? { cookie } : {}), ...headers },
	});

describe("a cell of the CSV", () => {
	test("is quoted, with quotes doubled and line breaks made spaces", () => {
		expect(csvCell('say "hi"')).toBe('"say ""hi"""');
		expect(csvCell("a\nb\r\nc\rd")).toBe('"a b c d"');
		expect(csvCell("a,b")).toBe('"a,b"');
		expect(csvCell(null)).toBe("");
		expect(csvCell(12)).toBe("12");
	});

	test("that a spreadsheet would run as a formula is made text", () => {
		for (const text of [
			"=1+1",
			"+x",
			"-x",
			"@x",
			"\tx",
			"\rx",
			'=HYPERLINK("http://x")',
			"-1+2",
		])
			expect(csvCell(text).startsWith(`"'`)).toBe(true);
		expect(csvCell("=1+1")).toBe(`"'=1+1"`);
		// a break inside the cell is not where the cell starts
		expect(csvCell("\rx")).toBe(`"' x"`);
		for (const text of ["x=1", "a+b", "1", " =1"])
			expect(csvCell(text).startsWith(`"'`)).toBe(false);
	});

	test("a line has the columns of the header, dates as UTC times", () => {
		const line = csvLine("both", row({ name: "=cmd|' /C calc'!A0" }));
		expect(line.endsWith("\r\n")).toBe(true);
		expect(line).toContain(
			`"both","'=cmd|' /C calc'!A0","Photos from 2019","2019-06-01T12:00:00Z","2019-06-01T10:00:00Z","google","high",1,"photo",2019,`,
		);
		expect(line.split(",").length).toBeGreaterThanOrEqual(CSV_HEADER.length);
	});
});

describe("the CSV route", () => {
	test("streams a list with a header, and says what it is", async () => {
		rows = [row(), row({ id: 2, name: "VID_2.mp4", kind: "video" })];
		const res = await get("category=both&confidence=high&year=2019&kind=photo");
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
		expect(res.headers["content-disposition"]).toBe(
			'attachment; filename="photos-report-both.csv"',
		);
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		const lines = res.payload.split("\r\n");
		expect(lines[0]).toBe(CSV_HEADER.map((h) => `"${h}"`).join(","));
		expect(lines).toHaveLength(4);
		expect(opened).toEqual([
			{
				categories: ["both"],
				filter: { confidence: "high", year: 2019, kind: "photo" },
				closed: true,
			},
		]);
	});

	test("all lists are one file, a list after the other, and every index is closed", async () => {
		const res = await get("category=all");
		expect(res.statusCode).toBe(200);
		expect(res.payload.split("\r\n").filter(Boolean)).toHaveLength(1 + 10);
		// one index for all of the lists, so that they are of one report, and it is closed
		expect(opened).toHaveLength(1);
		expect(opened[0]?.categories).toHaveLength(10);
		expect(opened[0]?.categories).toContain("json_unmatched");
		expect(opened[0]?.closed).toBe(true);
		expect(res.headers["content-disposition"]).toContain(
			"photos-report-all.csv",
		);
	});

	test("a cell with a formula in it is text in the file", async () => {
		rows = [row({ name: "=1+1", folder: "@SUM(A1)" })];
		const res = await get("category=only_google");
		expect(res.payload).toContain(`"'=1+1","'@SUM(A1)"`);
	});

	test("a name with markup is data in the file, not changed", async () => {
		rows = [row({ name: "<img src=x onerror=alert(1)>" })];
		const res = await get("category=only_google");
		expect(res.payload).toContain("<img src=x onerror=alert(1)>");
		expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
	});

	test("is audited once it is let through", async () => {
		await get("category=both");
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => [r.action, r.target, r.actor]),
		).toEqual([["backup.takeout.csv", "takeout", "owner1"]]);
	});

	test("refuses a list that is not one and a filter that is not one", async () => {
		for (const query of [
			"category=everything",
			"",
			"category=both&confidence=certain",
			"category=both&year=abc",
			"category=both&year=1800",
			"category=both&kind=json",
			"category=both&category=all",
		])
			expect((await get(query)).statusCode, query).toBe(400);
		expect(opened).toEqual([]);
	});

	test("says there is no report before the first audit", async () => {
		report = false;
		const res = await get("category=both");
		expect(res.statusCode).toBe(404);
	});

	test("needs a signed-in session: a token or no cookie has none", async () => {
		expect(
			(await get("category=both", { origin: ORIGIN }, "")).statusCode,
		).toBe(401);
		expect(
			(await get("category=both", { origin: ORIGIN }, "neo_session=bad"))
				.statusCode,
		).toBe(401);
		expect(
			(
				await app.inject({
					method: "GET",
					url: `${CSV_ROUTE}?category=both`,
					headers: { authorization: "Bearer neo_token", origin: ORIGIN },
				})
			).statusCode,
		).toBe(401);
		expect(opened).toEqual([]);
	});

	test("needs an allow-listed Origin or Referer and not a cross-site request", async () => {
		expect(
			(await get("category=both", { origin: "https://evil.test" })).statusCode,
		).toBe(403);
		expect((await get("category=both", {})).statusCode).toBe(403);
		expect(
			(
				await get("category=both", {
					origin: ORIGIN,
					"sec-fetch-site": "cross-site",
				})
			).statusCode,
		).toBe(403);
		expect(
			(await get("category=both", { referer: `${ORIGIN}/backups` })).statusCode,
		).toBe(200);
		expect(opened.length).toBe(1);
	});

	test("answers the transport rule like the other downloads", async () => {
		peer = "198.51.100.5";
		const res = await get("category=both");
		expect(res.statusCode).toBe(403);
		expect(res.json().error).toBe(TRANSPORT_REFUSED_MESSAGE);
	});

	test("a HEAD request opens nothing", async () => {
		const res = await app.inject({
			method: "HEAD",
			url: `${CSV_ROUTE}?category=both`,
			headers: { cookie: "neo_session=ok", origin: ORIGIN },
		});
		expect(res.statusCode).toBe(405);
		expect(opened).toEqual([]);
	});

	test("a client that stops reading does not hold the snapshot past the limit", async () => {
		limit = 100;
		// rows of a megabyte each: the socket's buffers fill and the stream waits for the client
		rows = {
			[Symbol.iterator]: function* () {
				for (let i = 0; i < 500; i += 1)
					yield row({ id: i, name: `${"x".repeat(1_000_000)}${i}` });
			},
		} as never;
		const address = await app.listen({ port: 0, host: "127.0.0.1" });
		const request = httpGet(`${address}${CSV_ROUTE}?category=both`, {
			headers: { origin: ORIGIN, cookie: "neo_session=ok" },
		});
		request.on("error", () => {});
		request.on("response", (res) => res.pause());
		try {
			// the client never reads: only the timer can give the index back
			await vi.waitFor(() => expect(opened[0]?.closed).toBe(true), {
				timeout: 3000,
			});
		} finally {
			request.destroy();
		}
	});

	test("stops at a million rows", async () => {
		rows = {
			[Symbol.iterator]: function* () {
				for (let i = 0; i < 1_000_100; i += 1) yield row({ id: i });
			},
		} as never;
		const res = await get("category=both");
		expect(res.payload.split("\r\n").filter(Boolean)).toHaveLength(
			1 + 1_000_000,
		);
	}, 60_000);
});

describe("the CSV of the duplicates", () => {
	const member = (over: Partial<DuplicateCsvRow> = {}): DuplicateCsvRow => ({
		scope: "takeout",
		group: 1,
		size: 2048,
		members: 2,
		position: 1,
		side: "google",
		name: "IMG_1.jpg",
		folder: "Photos from 2019",
		...over,
	});

	test("has a header and a line for each member of one list", async () => {
		dupes = [
			member(),
			member({ position: 2, name: "IMG_1(1).jpg" }),
			member({ scope: "icloud", group: 9, side: "icloud" }),
		];
		const res = await get("category=duplicates&scope=takeout");
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-disposition"]).toBe(
			'attachment; filename="photos-duplicates-takeout.csv"',
		);
		expect(res.headers["cache-control"]).toBe("no-store");
		const lines = res.payload.split("\r\n").filter(Boolean);
		expect(lines[0]).toBe(DUPLICATES_HEADER.map((h) => `"${h}"`).join(","));
		expect(lines).toHaveLength(3);
		expect(dupesOpened).toEqual([{ scopes: ["takeout"], closed: true }]);
	});

	test("all is every list from one index, which is closed", async () => {
		dupes = [member(), member({ scope: "across", group: 3 })];
		const res = await get("category=duplicates&scope=all");
		expect(res.statusCode).toBe(200);
		expect(res.payload.split("\r\n").filter(Boolean)).toHaveLength(3);
		expect(dupesOpened).toHaveLength(1);
		expect(dupesOpened[0]?.scopes).toEqual(["takeout", "icloud", "across"]);
		expect(dupesOpened[0]?.closed).toBe(true);
		expect(res.headers["content-disposition"]).toContain(
			"photos-duplicates-all.csv",
		);
	});

	test("a name that a spreadsheet would run is text, and the report is not opened", async () => {
		dupes = [member({ name: "=1+1", folder: "@SUM(A1)" })];
		const res = await get("category=duplicates&scope=takeout");
		expect(res.payload).toContain(`"'=1+1","'@SUM(A1)"`);
		expect(opened).toEqual([]);
	});

	test("is audited under its own action, with no names", async () => {
		await get("category=duplicates&scope=icloud");
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => [r.action, r.target, r.actor]),
		).toEqual([["backup.takeout.duplicates.csv", "takeout", "owner1"]]);
	});

	test("refuses a list that is not one, and says when there is no report", async () => {
		for (const query of [
			"category=duplicates",
			"category=duplicates&scope=nothing",
			"category=duplicates&scope=takeout&scope=icloud",
		])
			expect((await get(query)).statusCode, query).toBe(400);
		report = false;
		expect((await get("category=duplicates&scope=all")).statusCode).toBe(404);
		expect(dupesOpened).toEqual([]);
	});

	test("needs the panel's session like the report does", async () => {
		expect(
			(await get("category=duplicates&scope=all", { origin: ORIGIN }, ""))
				.statusCode,
		).toBe(401);
		expect(
			(await get("category=duplicates&scope=all", { origin: "https://x.test" }))
				.statusCode,
		).toBe(403);
		expect(dupesOpened).toEqual([]);
	});
});
