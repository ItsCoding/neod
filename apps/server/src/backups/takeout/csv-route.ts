import { Readable } from "node:stream";
import {
	NeoError,
	TAKEOUT_CSV_ROWS,
	TAKEOUT_REPORT_CATEGORIES,
	TakeoutDuplicateScope,
	TakeoutReportCategory,
	TakeoutReportFilter,
	type TakeoutReportRow,
} from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { writeAudit } from "../../auth/audit.js";
import type { Db } from "../../db/open.js";
import { type FilesGateDeps, gate } from "../../files/gate.js";
import type { DuplicateCsvRow } from "./index-reader.js";
import type { TakeoutService } from "./service.js";

// `GET /api/backups/takeout/report.csv?category=<list or all>[&confidence=&year=&kind=]`: a list of the report (or all of them) as a CSV.
// The names in it are the owner's, so the route is the panel's only: a signed-in cookie session (a token has none), the transport
// rule and an allow-listed Origin or Referer, like the file browser's downloads. It streams: the index is read a few hundred rows at a
// time and nothing is kept; at most one million rows. Every cell is quoted, and a cell a spreadsheet would run as a formula is
// made text (spec 7.3).

export const CSV_ROUTE = "/api/backups/takeout/report.csv";

export interface CsvRouteDeps extends FilesGateDeps {
	db: Db;
	clock: () => number;
	takeout: () =>
		| (Pick<TakeoutService, "openCsv"> &
				Partial<Pick<TakeoutService, "openDuplicatesCsv">>)
		| undefined;
	/** How long a download may hold its snapshot of the index (default `CSV_MAX_MS`). */
	maxMs?: number;
}

/** A download holds one read snapshot of the index; a client that stalls must not hold it (and the WAL behind it) for long. */
export const CSV_MAX_MS = 60_000;

export const CSV_HEADER = [
	"list",
	"name",
	"folder",
	"icloud_date",
	"best_date",
	"source",
	"confidence",
	"rule",
	"kind",
	"year",
	"extra",
] as const;

/** `category=duplicates&scope=<takeout|icloud|across|all>`: the members of the groups of exact duplicates, a line each. */
export const DUPLICATES_HEADER = [
	"scope",
	"group",
	"size",
	"members",
	"position",
	"side",
	"name",
	"folder",
] as const;

export function duplicateLine(row: DuplicateCsvRow): string {
	return `${[
		row.scope,
		row.group,
		row.size,
		row.members,
		row.position,
		row.side,
		row.name,
		row.folder,
	]
		.map(csvCell)
		.join(",")}\r\n`;
}

/** A cell that starts with one of these is run by a spreadsheet as a formula: it gets a leading `'`. */
const FORMULA = /^[=+\-@\t\r]/;

/** One cell: text is guarded and quoted (quotes doubled, line breaks made spaces); numbers are written as they are. */
export function csvCell(value: string | number | null): string {
	if (value === null) return "";
	if (typeof value === "number") return String(value);
	const guarded = FORMULA.test(value) ? `'${value}` : value;
	return `"${guarded.replace(/\r\n|\r|\n/g, " ").replaceAll('"', '""')}"`;
}

const iso = (ms: number | null): string | null =>
	ms === null ? null : new Date(ms).toISOString().replace(".000Z", "Z");

export function csvLine(category: string, row: TakeoutReportRow): string {
	return `${[
		category,
		row.name,
		row.folder,
		iso(row.icloudDate),
		iso(row.bestDate),
		row.source,
		row.confidence,
		row.rule,
		row.kind,
		row.year,
		row.extra,
	]
		.map(csvCell)
		.join(",")}\r\n`;
}

const STATUS: Partial<Record<NeoError["code"], number>> = {
	NOT_FOUND: 404,
	UNAVAILABLE: 503,
	INVALID: 400,
	CONFLICT: 409,
};

export function registerTakeoutCsvRoute(
	app: FastifyInstance,
	deps: CsvRouteDeps,
): void {
	// a HEAD twin would open the index for a body that is thrown away
	app.head(CSV_ROUTE, async (_request, reply) =>
		reply.code(405).header("allow", "GET").send(),
	);
	app.get(CSV_ROUTE, { exposeHeadRoute: false }, async (request, reply) => {
		const decision = gate(deps, request, { mutating: false });
		if (!decision.ok)
			return reply.code(decision.status).send({ error: decision.error });
		const raw = request.query as Record<string, unknown>;
		const duplicates = raw.category === "duplicates";
		const wanted = raw.category === "all" ? "all" : raw.category;
		const category = TakeoutReportCategory.safeParse(wanted);
		const filter = TakeoutReportFilter.safeParse({
			...(raw.confidence !== undefined ? { confidence: raw.confidence } : {}),
			...(raw.year !== undefined ? { year: Number(raw.year) } : {}),
			...(raw.kind !== undefined ? { kind: raw.kind } : {}),
		});
		const scope = TakeoutDuplicateScope.safeParse(raw.scope);
		if (duplicates) {
			if (raw.scope !== "all" && !scope.success)
				return reply
					.code(400)
					.send({ error: "That is not one of the duplicate lists" });
		} else if ((wanted !== "all" && !category.success) || !filter.success)
			return reply
				.code(400)
				.send({ error: "That list is not one of the report's" });
		const lists: readonly TakeoutReportCategory[] =
			wanted === "all"
				? TAKEOUT_REPORT_CATEGORIES
				: category.success
					? [category.data]
					: [];
		const scopes: readonly TakeoutDuplicateScope[] = scope.success
			? [scope.data]
			: TakeoutDuplicateScope.options;
		const takeout = deps.takeout();
		if (!takeout)
			return reply
				.code(404)
				.send({ error: "The Google Photos import is not enabled" });
		try {
			// one index and one snapshot for every list: the lists of the file are of one report
			type Held = { close: () => void; chunks: () => Generator<string> };
			const open = (): Held | null => {
				if (duplicates) {
					const csv = takeout.openDuplicatesCsv?.();
					if (!csv) return null;
					return {
						close: csv.close,
						*chunks() {
							let left = TAKEOUT_CSV_ROWS;
							let chunk = "";
							for (const one of scopes) {
								for (const row of csv.rows(one)) {
									if (left-- <= 0) break;
									chunk += duplicateLine(row);
									if (chunk.length > 64 * 1024) {
										yield chunk;
										chunk = "";
									}
								}
							}
							if (chunk) yield chunk;
						},
					};
				}
				const csv = takeout.openCsv(filter.data as TakeoutReportFilter);
				if (!csv) return null;
				return {
					close: csv.close,
					*chunks() {
						let left = TAKEOUT_CSV_ROWS;
						for (const list of lists) {
							if (left <= 0) return;
							let chunk = "";
							for (const row of csv.rows(list)) {
								if (left-- <= 0) break;
								chunk += csvLine(list, row);
								if (chunk.length > 64 * 1024) {
									yield chunk;
									chunk = "";
								}
							}
							if (chunk) yield chunk;
						}
					},
				};
			};
			let csv = open();
			if (!csv)
				return reply.code(404).send({ error: "There is no report yet" });
			const audit = (action: string) =>
				writeAudit(deps.db, deps.clock(), {
					actor: decision.session.ownerId,
					action,
					target: "takeout",
					ip: decision.ip,
				});
			audit(
				duplicates ? "backup.takeout.duplicates.csv" : "backup.takeout.csv",
			);
			const header = duplicates ? DUPLICATES_HEADER : CSV_HEADER;
			const stream = Readable.from(
				(function* () {
					yield `${header.map(csvCell).join(",")}\r\n`;
					const held = csv;
					csv = null;
					if (!held) return;
					try {
						yield* held.chunks();
					} finally {
						held.close();
					}
				})(),
			);
			// a client that stops reading leaves the generator suspended, so the limit is a timer, not a check between rows: destroying
			// the stream returns the generator, whose `finally` closes the index
			const timer = setTimeout(() => {
				stream.destroy(new Error("The download took too long"));
				csv?.close();
				csv = null;
			}, deps.maxMs ?? CSV_MAX_MS);
			timer.unref();
			reply.raw.once("close", () => {
				clearTimeout(timer);
				stream.destroy();
				// a generator that never started has not closed the index
				csv?.close();
				csv = null;
			});
			const name = duplicates
				? `photos-duplicates-${scope.success ? scope.data : "all"}`
				: `photos-report-${wanted === "all" ? "all" : String(wanted).replaceAll("_", "-")}`;
			return reply
				.header("content-type", "text/csv; charset=utf-8")
				.header("content-disposition", `attachment; filename="${name}.csv"`)
				.header("cache-control", "no-store")
				.header("x-content-type-options", "nosniff")
				.send(stream);
		} catch (error) {
			if (error instanceof NeoError)
				return reply
					.code(STATUS[error.code] ?? 500)
					.send({ error: error.message });
			throw error;
		}
	});
}
