import { setImmediate } from "node:timers/promises";
import {
	type AppId,
	AUDIT_CATEGORIES,
	AUDIT_COUNT_MAX,
	AUDIT_EXPORT_BYTES,
	AUDIT_EXPORT_ROWS,
	AUDIT_PAGE_ROWS,
	type AuditCategoryId,
	type AuditCount,
	type AuditEntryView,
	type AuditExport,
	type AuditFilter,
	type AuditPage,
	auditCategoryOf,
	type Network,
} from "@neo/shared";
import { and, desc, gt, lt, not, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { audit } from "../db/schema.js";
import { plainText } from "../helper/log-redact.js";
import type { Sees } from "../host-settings/gate.js";

// Reads the list of who did what. The rows are neod's own words, but a target or an address can come from a request (a file name, a wrong
// sign-in): they are given as plain text on one line, and a search compares text and never a pattern. Of an app this network does not
// see, a row says when it was and which category, and a search does not find it: the search would tell what is in it.

/** The app behind the first words of an action. What is not here belongs to Settings, where the list itself is. */
const APP_OF: Partial<Record<string, readonly AppId[]>> = {
	machine: ["machines"],
	machines: ["machines"],
	console: ["machines"],
	iso: ["machines"],
	stack: ["docker"],
	app: ["docker"],
	apps: ["docker"],
	catalog: ["docker"],
	docker: ["docker"],
	container: ["docker"],
	image: ["docker"],
	registry: ["docker"],
	volume: ["docker"],
	"settings.docker": ["docker"],
	files: ["files"],
	drop: ["drop"],
	notes: ["notes"],
	media: ["media"],
	memory: ["memory"],
	assistant: ["assistant"],
	terminal: ["shells"],
	vscode: ["shells"],
	"ssh-server": ["shells"],
	claude: ["shells"],
	gateway: ["publishing"],
	cloudflare: ["publishing"],
	network: ["publishing"],
	lan: ["network"],
	connectivity: ["network"],
	speedtest: ["network"],
	netflows: ["network"],
	// of machines, stacks, volumes and folders alike, by their names
	backup: ["machines", "docker", "files"],
	processes: ["activity"],
};

/** Names what stands behind it too: `box` is for `box.add` and `box.add teal`, not for `boxes`. */
const below = (prefix: string): SQL =>
	sql`(${audit.action} = ${prefix} or (${audit.action} >= ${`${prefix}.`} and ${audit.action} < ${`${prefix}/`}) or (${audit.action} >= ${`${prefix} `} and ${audit.action} < ${`${prefix}!`}))`;
const any = (parts: SQL[]): SQL => or(...parts) ?? sql`0`;

const PREFIXES = AUDIT_CATEGORIES.flatMap(({ id, prefixes }) =>
	prefixes.map((prefix) => ({ id: id as AuditCategoryId, prefix })),
);

/** The same rule as `auditCategoryOf`, the longest beginning counts, as ranges of the index over the action. */
export function categoryRanges(ids: readonly AuditCategoryId[]): SQL {
	const wanted = new Set(ids);
	const parts = PREFIXES.filter(({ id }) => wanted.has(id)).map(
		({ prefix }) => {
			const others = PREFIXES.filter(
				(p) => !wanted.has(p.id) && p.prefix.startsWith(`${prefix}.`),
			);
			return others.length === 0
				? below(prefix)
				: sql`(${below(prefix)} and not ${any(others.map((o) => below(o.prefix)))})`;
		},
	);
	if (wanted.has("other"))
		parts.push(sql`not ${any(PREFIXES.map(({ prefix }) => below(prefix)))}`);
	return any(parts);
}

const FAILED = sql`(${audit.action} like '%.failure' or ${audit.action} like '%.failed' or ${audit.action} like '%.refused%' or json_extract(${audit.detail}, '$.failed') is not null)`;
const failed = (action: string, detail: unknown): boolean =>
	/\.(?:failure|failed)$|\.refused/i.test(action) ||
	(detail as { failed?: unknown } | null)?.failed != null;

const TOKENS = sql`(${audit.actor} >= 'token:' and ${audit.actor} < 'token;')`;
/** Rows neod writes for itself: no actor, or the name of what ran by a schedule. */
const NEOD = ["autoupdate", "neo", "system", "maintenance", "retention"];
const isNeod = sql`(${audit.actor} is null or ${audit.actor} in ${NEOD})`;

const literal = (text: string): string =>
	`%${text.replace(/[\\%_]/g, "\\$&")}%`;

export interface AuditReaderDeps {
	db: Db;
	clock: () => number;
	/** The ids of the owners: whoever else is named as an actor is shown by that name. */
	owners(): string[];
	networkOf(ip: string): Network;
	hostName(): string;
}

type Row = typeof audit.$inferSelect;

const line = (text: string | null, max: number): string | null =>
	text === null ? null : plainText(text).replace(/\s+/g, " ").slice(0, max);

/** So many rows are read and written in one go. */
const EXPORT_PORTION = 500;

export class AuditReader {
	constructor(private readonly d: AuditReaderDeps) {}

	private owners(): string[] {
		return [...this.d.owners(), "owner"];
	}

	private hiddenPrefixes(sees: Sees): string[] {
		return Object.entries(APP_OF).flatMap(([prefix, apps]) =>
			apps?.every(sees) ? [] : [prefix],
		);
	}

	private where(filter: AuditFilter, hidden: string[]): SQL | undefined {
		const parts: (SQL | undefined)[] = [];
		if (filter.since !== undefined)
			parts.push(sql`${audit.ts} >= ${filter.since}`);
		if (filter.until !== undefined)
			parts.push(sql`${audit.ts} < ${filter.until}`);
		if (filter.categories && filter.categories.length > 0)
			parts.push(categoryRanges(filter.categories));
		if (filter.failures) parts.push(FAILED);
		if (filter.who === "neod") parts.push(isNeod);
		else if (filter.who === "assistant")
			parts.push(sql`${audit.actor} = 'assistant'`);
		else if (filter.who === "token") parts.push(TOKENS);
		else if (filter.who === "owner")
			parts.push(sql`${audit.actor} in ${this.owners()}`);
		if (filter.box !== undefined) {
			// before there was a column the box stood in the extras
			const old = sql`(${below("box")} and json_extract(${audit.detail}, '$.id') is not null)`;
			parts.push(
				filter.box === "local"
					? sql`(${audit.box} is null and not ${old})`
					: sql`(${audit.box} = ${filter.box} or (${audit.box} is null and ${old} and json_extract(${audit.detail}, '$.id') = ${filter.box}))`,
			);
		}
		if (filter.search !== undefined) {
			const like = literal(filter.search);
			parts.push(
				sql`(${audit.action} like ${like} escape '\\' or ${audit.target} like ${like} escape '\\' or ${audit.ip} like ${like} escape '\\')`,
			);
		}
		// whatever is asked of what is inside a hidden row would tell of it
		if (
			hidden.length > 0 &&
			(filter.search !== undefined ||
				filter.failures ||
				filter.who !== undefined ||
				filter.box !== undefined)
		)
			parts.push(not(any(hidden.map(below))));
		return and(...parts);
	}

	private view(row: Row, sees: Sees): AuditEntryView {
		const category = auditCategoryOf(row.action);
		const prefix = Object.keys(APP_OF).find(
			(p) =>
				row.action === p ||
				row.action.startsWith(`${p}.`) ||
				row.action.startsWith(`${p} `),
		);
		const hidden = prefix ? !APP_OF[prefix]?.every(sees) : false;
		if (hidden)
			return {
				id: row.id,
				at: row.ts,
				category,
				hidden,
				who: null,
				name: null,
				action: null,
				target: null,
				ip: null,
				network: null,
				box: null,
				failed: false,
				detail: null,
			};
		const { actor } = row;
		const who =
			actor === null || NEOD.includes(actor)
				? ("neod" as const)
				: actor === "assistant"
					? ("assistant" as const)
					: actor.startsWith("token:")
						? ("token" as const)
						: this.owners().includes(actor)
							? ("owner" as const)
							: null;
		const old = (row.detail as { id?: unknown } | null)?.id;
		const box =
			row.box ??
			(row.action.startsWith("box.") && typeof old === "string" ? old : null);
		return {
			id: row.id,
			at: row.ts,
			category,
			hidden,
			who,
			name:
				who === "token"
					? line(actor?.slice("token:".length) ?? null, 200)
					: who === null
						? line(actor, 200)
						: null,
			action: line(row.action, 300),
			target: line(row.target, 1000),
			ip: line(row.ip, 100),
			network: row.ip ? this.d.networkOf(row.ip) : null,
			box: box && /^box-[0-9a-f]{8}$/.test(box) ? box : null,
			failed: failed(row.action, row.detail),
			// a detail that is far too long is cut: it is there to be read, not to be parsed
			detail:
				row.detail === null
					? null
					: plainText(JSON.stringify(row.detail)).slice(0, 20_000),
		};
	}

	private rows(where: SQL | undefined, limit: number): Row[] {
		return this.d.db
			.select()
			.from(audit)
			.where(where)
			.orderBy(desc(audit.id))
			.limit(limit)
			.all();
	}

	list(filter: AuditFilter, sees: Sees, beforeId?: number): AuditPage {
		const rows = this.rows(
			and(
				this.where(filter, this.hiddenPrefixes(sees)),
				beforeId === undefined ? undefined : lt(audit.id, beforeId),
			),
			AUDIT_PAGE_ROWS + 1,
		);
		return {
			entries: rows
				.slice(0, AUDIT_PAGE_ROWS)
				.map((row) => this.view(row, sees)),
			more: rows.length > AUDIT_PAGE_ROWS,
		};
	}

	count(filter: AuditFilter, sees: Sees): AuditCount {
		const some = this.d.db
			.select({ one: sql`1`.as("one") })
			.from(audit)
			.where(this.where(filter, this.hiddenPrefixes(sees)))
			.limit(AUDIT_COUNT_MAX + 1)
			.as("some");
		const n =
			this.d.db.select({ n: sql<number>`count(*)` }).from(some).get()?.n ?? 0;
		return { count: Math.min(n, AUDIT_COUNT_MAX), more: n > AUDIT_COUNT_MAX };
	}

	/** In portions: between two of them the server goes on answering. */
	async export(
		filter: AuditFilter,
		format: "csv" | "jsonl",
		sees: Sees,
	): Promise<AuditExport> {
		const hidden = this.hiddenPrefixes(sees);
		const all = this.where(filter, hidden);
		const where = and(
			all,
			hidden.length > 0 ? not(any(hidden.map(below))) : undefined,
		);
		const out: string[] = format === "csv" ? [CSV_HEAD] : [];
		let bytes = Buffer.byteLength(CSV_HEAD) + 1;
		let rows = 0;
		let more = false;
		let before: number | undefined;
		read: for (;;) {
			const page = this.rows(
				and(where, before === undefined ? undefined : lt(audit.id, before)),
				EXPORT_PORTION,
			);
			for (const row of page) {
				before = row.id;
				const entry = this.view(row, sees);
				// the same rule as in the question; should they ever differ, the stricter one counts
				if (entry.hidden) continue;
				const text = format === "csv" ? csvLine(entry) : jsonLine(entry);
				bytes += Buffer.byteLength(text) + 2;
				if (rows === AUDIT_EXPORT_ROWS || bytes > AUDIT_EXPORT_BYTES) {
					more = true;
					break read;
				}
				rows += 1;
				out.push(text);
			}
			if (page.length < EXPORT_PORTION) break;
			await setImmediate();
		}
		await setImmediate();
		const left =
			hidden.length === 0
				? 0
				: (this.d.db
						.select({ n: sql<number>`count(*)` })
						.from(audit)
						.where(
							and(
								all,
								any(hidden.map(below)),
								more && before !== undefined ? gt(audit.id, before) : undefined,
							),
						)
						.get()?.n ?? 0);
		const host = this.d.hostName().replace(/[^A-Za-z0-9-]/g, "") || "host";
		return {
			filename: `neod-audit-${host}-${new Date(this.d.clock()).toISOString().slice(0, 10)}.${format}`,
			text:
				out.length === 0
					? ""
					: `${out.join(format === "csv" ? "\r\n" : "\n")}${format === "csv" ? "\r\n" : "\n"}`,
			rows,
			more,
			left,
		};
	}
}

const CSV_HEAD =
	"time_utc,category,who,name,action,target,ip,network,box,failed,detail_json";

/**
 * One cell. A spreadsheet runs a cell that begins like a formula, so such a one gets a sign in front that makes it text. In many
 * countries it takes `;` for the end of a cell, whatever the file means, so what comes after one is looked at too.
 */
export function csvCell(value: string | null): string {
	const text = (value ?? "").replace(/;(?=[\s"]*[=+\-@|%])/g, ";'");
	const safe = /^[=+\-@\t\r\n|%]/.test(text.trimStart()) ? `'${text}` : text;
	return /[",\r\n]|^\s|\s$/.test(safe)
		? `"${safe.replaceAll('"', '""')}"`
		: safe;
}

const csvLine = (e: AuditEntryView): string =>
	[
		new Date(e.at).toISOString(),
		e.category,
		e.who,
		e.name,
		e.action,
		e.target,
		e.ip,
		e.network,
		e.box,
		e.failed ? "yes" : "no",
		e.detail,
	]
		.map(csvCell)
		.join(",");

const jsonLine = ({ hidden: _hidden, detail, at, ...e }: AuditEntryView) =>
	JSON.stringify({ time_utc: new Date(at).toISOString(), ...e, detail });
