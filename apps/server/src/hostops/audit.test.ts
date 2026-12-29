import { type AppId, AUDIT_CATEGORIES, auditCategoryOf } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { writeAudit } from "../auth/audit.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { AuditPruner } from "./audit-prune.js";
import { AuditReader, csvCell } from "./audit-reader.js";

const NOW = 1_798_522_320_000;
const DAY = 86_400_000;
const TWO = "box-0f0f0f0f";
const all = () => true;

let db: Db;
let reader: AuditReader;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	db.delete(audit).run();
	reader = new AuditReader({
		db,
		clock: () => NOW,
		owners: () => ["owner-1"],
		networkOf: (ip) => (ip.startsWith("192.168.") ? "lan" : "internet"),
		hostName: () => "neo-host",
	});
});
afterEach(() => void db.$client.close());

const write = (
	action: string,
	more: Partial<Parameters<typeof writeAudit>[2]> = {},
	at = NOW,
) => writeAudit(db, at, { actor: "owner-1", action, ...more });
const actions = (
	filter: Parameters<AuditReader["list"]>[0] = {},
	sees: (app: AppId) => boolean = all,
) => reader.list(filter, sees).entries.map((e) => e.action);

describe("the list", () => {
	test("newest first, a hundred at a time, each once", () => {
		for (let i = 0; i < 250; i++) write(`stack.start ${i}`);
		const seen: string[] = [];
		let before: number | undefined;
		const pages: number[] = [];
		for (;;) {
			const page = reader.list({}, all, before);
			pages.push(page.entries.length);
			seen.push(...page.entries.map((e) => e.action as string));
			// what comes in between does not move the pages
			write("login.success");
			before = page.entries.at(-1)?.id;
			if (!page.more) break;
		}
		expect(pages).toEqual([100, 100, 50]);
		expect(seen).toEqual(
			Array.from({ length: 250 }, (_, i) => `stack.start ${249 - i}`),
		);
		expect(reader.count({ categories: ["apps"] }, all)).toEqual({
			count: 250,
			more: false,
		});
	});

	test("who it was, from where, and on which computer", () => {
		write("login.success", { ip: "192.168.1.30" });
		write("mcp.call", { actor: "token:mac", ip: "203.0.113.9" });
		write("stack.start", { actor: "assistant" });
		write("neo.update.apply", { actor: undefined });
		write("guest.signin", { actor: "guest" });
		write("ops.service.restart", { box: TWO, detail: { failed: "no" } });
		expect(
			reader
				.list({}, all)
				.entries.map((e) => [e.who, e.name, e.network, e.box, e.failed]),
		).toEqual([
			["owner", null, null, TWO, true],
			[null, "guest", null, null, false],
			["neod", null, null, null, false],
			["assistant", null, null, null, false],
			["token", "mac", "internet", null, false],
			["owner", null, "lan", null, false],
		]);
	});

	test("the filters: who, failures, time, computer", () => {
		write("login.failure", { actor: undefined }, NOW - 3 * DAY);
		write("access.refused files", {}, NOW - 2 * DAY);
		write("mcp.call", { actor: "token:mac" }, NOW - DAY);
		write("box.reboot", { detail: { id: TWO } });
		write("ops.power.reboot.failed", { box: TWO, detail: { why: "x" } });
		expect(actions({ who: "token" })).toEqual(["mcp.call"]);
		expect(actions({ who: "neod" })).toEqual(["login.failure"]);
		expect(actions({ failures: true })).toEqual([
			"ops.power.reboot.failed",
			"access.refused files",
			"login.failure",
		]);
		expect(actions({ since: NOW - 2 * DAY, until: NOW })).toEqual([
			"mcp.call",
			"access.refused files",
		]);
		// a row from before the column names the box in its extras
		expect(actions({ box: TWO })).toEqual([
			"ops.power.reboot.failed",
			"box.reboot",
		]);
		expect(actions({ box: "local" })).toEqual([
			"mcp.call",
			"access.refused files",
			"login.failure",
		]);
	});

	test("the ranges of the categories say the same as `auditCategoryOf`, for every beginning there is", () => {
		const names = [
			...AUDIT_CATEGORIES.flatMap(({ prefixes }) =>
				prefixes.flatMap((p) => [
					p,
					`${p}.do`,
					`${p} words`,
					`${p}x`,
					`${p}-x`,
				]),
			),
			"unheard.of",
			"settings.docker.pool",
			"power.press.long",
			"power.other",
		];
		for (const name of names) write(name);
		const ids = [...AUDIT_CATEGORIES.map(({ id }) => id), "other"] as const;
		const of = (name: string) => auditCategoryOf(name);
		const list = (categories: (typeof ids)[number][]) => {
			const out: string[] = [];
			let before: number | undefined;
			for (;;) {
				const page = reader.list({ categories }, all, before);
				out.push(...page.entries.map((e) => e.action as string));
				before = page.entries.at(-1)?.id;
				if (!page.more) return out.sort();
			}
		};
		for (const id of ids)
			expect(list([id]), id).toEqual(names.filter((n) => of(n) === id).sort());
		expect(list(["system", "apps"])).toEqual(
			names.filter((n) => ["system", "apps"].includes(of(n))).sort(),
		);
	});

	test("a search is text, whatever is in it", () => {
		write("files.delete", { target: "100% done_1\\2" });
		write("files.delete", { target: "100 done" });
		write("login.failure", { ip: "203.0.113.9" });
		expect(reader.list({ search: "100%" }, all).entries).toHaveLength(1);
		expect(reader.list({ search: "DONE_1\\" }, all).entries).toHaveLength(1);
		expect(reader.list({ search: "_" }, all).entries).toHaveLength(1);
		expect(actions({ search: "113.9" })).toEqual(["login.failure"]);
		expect(actions({ search: "' or 1=1 --" })).toEqual([]);
	});

	test("of an app this network does not see: when and which category, and no filter tells more", async () => {
		write("machine.start", { target: "maple", ip: "192.168.1.30" });
		write("backup.failed", { target: "maple" });
		write("login.success");
		const sees = (app: AppId) => app !== "machines";
		const page = reader.list({}, sees);
		expect(JSON.stringify(page)).not.toMatch(/maple|machine\.start/);
		expect(page.entries.map((e) => [e.category, e.hidden])).toEqual([
			["signin", false],
			["backups", true],
			["machines", true],
		]);
		expect(actions({ search: "maple" }, sees)).toEqual([]);
		expect(reader.count({ search: "maple" }, sees).count).toBe(0);
		expect(actions({ failures: true }, sees)).toEqual([]);
		expect(actions({ who: "owner" }, sees)).toEqual(["login.success"]);
		expect(await reader.export({}, "csv", sees)).toMatchObject({
			rows: 1,
			left: 2,
		});
	});

	test("a target that would obey is text on one line", () => {
		db.insert(audit)
			.values({
				ts: NOW,
				action: "files.delete",
				target: "a\u001b[2J\nb\u202ec",
				detail: { name: "x\u202ey" },
			})
			.run();
		const [entry] = reader.list({}, all).entries;
		expect(entry?.target).toBe("a bc");
		expect(entry?.detail).toBe('{"name":"xy"}');
	});

	test("counting stops at ten thousand", () => {
		db.$client.exec(
			`with recursive n(i) as (select 1 union all select i + 1 from n where i < 10001) insert into audit (ts, action) select ${NOW}, 'login.success' from n`,
		);
		expect(reader.count({}, all)).toEqual({ count: 10_000, more: true });
	});
});

describe("the copy to take away", () => {
	test("CSV: quoted, and no cell is a formula", async () => {
		write("files.delete", { target: '=HYPERLINK("http://example.com"), b' });
		const file = await reader.export({}, "csv", all);
		expect(file.filename).toBe("neod-audit-neo-host-2026-12-29.csv");
		const [head, row, end] = file.text.split("\r\n");
		expect(head).toMatch(/^time_utc,category,who/);
		expect(row).toBe(
			`2026-12-29T05:32:00.000Z,files,owner,,files.delete,"'=HYPERLINK(""http://example.com""), b",,,,no,`,
		);
		expect(end).toBe("");
		for (const bad of ["=1", "+1", "-1", "@a", "\t=1", " =1", "\r=1"])
			expect(csvCell(bad).replace(/^"/, "")).toMatch(/^'/);
		expect(csvCell("2026-12-29")).toBe("2026-12-29");
	});

	test("CSV: nor what stands behind a semicolon, which many spreadsheets take for the end of a cell", async () => {
		write("files.delete", { target: 'report;=HYPERLINK("http://x")' });
		const { text } = await reader.export({}, "csv", all);
		expect(text).toContain(`report;'=HYPERLINK`);
		expect(csvCell("a;=1+1")).toBe("a;'=1+1");
		expect(csvCell("a; @x")).toBe("a;' @x");
		expect(csvCell("a;;-1;b")).toBe("a;;'-1;b");
		// a quote before the sign does not hide it
		expect(csvCell('x;"=1"')).toBe(`"x;'""=1"""`);
		expect(csvCell("a; b; c")).toBe("a; b; c");
	});

	test("JSON lines, each one an object", async () => {
		write("stack.start", { target: "maple", detail: { rev: 2 } });
		write("login.success");
		const { text, rows } = await reader.export({}, "jsonl", all);
		expect(rows).toBe(2);
		expect(
			text
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l).action),
		).toEqual(["login.success", "stack.start"]);
	});

	test("goes on answering while it writes, and leaves out what this network does not see", async () => {
		// one entry to see for every nine that are not
		db.$client.exec(
			`with recursive n(i) as (select 1 union all select i + 1 from n where i < 20000) insert into audit (ts, action) select ${NOW}, case when i % 10 = 0 then 'login.success' else 'machine.start' end from n`,
		);
		let turns = 0;
		let done = false;
		const count = () => {
			turns += 1;
			if (!done) setImmediate(count);
		};
		setImmediate(count);
		const file = await reader.export({}, "jsonl", (app) => app !== "machines");
		done = true;
		expect(file).toMatchObject({ rows: 2000, left: 18_000, more: false });
		expect(file.text).not.toContain("machine.start");
		expect(turns).toBeGreaterThanOrEqual(4);
	});

	test("ends at twenty thousand rows and says that there is more", async () => {
		db.$client.exec(
			`with recursive n(i) as (select 1 union all select i + 1 from n where i < 20050) insert into audit (ts, action) select ${NOW}, 'login.success' from n`,
		);
		expect(await reader.export({}, "jsonl", all)).toMatchObject({
			rows: 20_000,
			more: true,
		});
	});
});

describe("how long it is kept", () => {
	const pruner = (over = {}) =>
		new AuditPruner({
			db,
			clock: () => NOW,
			onError: (_, error) => {
				throw error;
			},
			batch: 3,
			...over,
		});
	const left = () =>
		db
			.select()
			.from(audit)
			.all()
			.map((row) => row.action);

	test("a year at first; what is older goes, but not the last of its kind", async () => {
		write("passkey.code-off", {}, NOW - 900 * DAY);
		for (let i = 0; i < 10; i++) write("login.success", {}, NOW - 400 * DAY);
		write("login.success", {}, NOW - 300 * DAY);
		const p = pruner();
		expect(p.get()).toEqual({ days: 365 });
		expect(await p.prune()).toBe(10);
		expect(left()).toEqual([
			"passkey.code-off",
			"login.success",
			"audit.pruned",
		]);
		expect(await p.prune()).toBe(0);
		expect(left()).toHaveLength(3);
		p.set({ days: 90 });
		write("login.success", {}, NOW - DAY);
		expect(await pruner().prune()).toBe(1);
	});

	test("the first clean-up waits a week, and says from when on how many go", async () => {
		vi.useFakeTimers();
		try {
			let now = NOW;
			const clock = () => now;
			const pass = async (ms: number) => {
				now += ms;
				await vi.advanceTimersByTimeAsync(ms);
			};
			for (let i = 0; i < 4; i++) write("login.success", {}, NOW - 400 * DAY);
			const p = pruner({ clock });
			p.start();
			expect(p.state()).toEqual({ days: 365, from: NOW + 7 * DAY, due: 3 });
			await pass(2 * DAY);
			expect(left()).toHaveLength(4);
			p.stop();
			// a start later does not begin the week anew
			const again = pruner({ clock });
			again.start();
			expect(again.state().from).toBe(NOW + 7 * DAY);
			// keeping them longer: nothing is due then
			again.set({ days: 730 });
			expect(again.state()).toMatchObject({ days: 730, due: 0 });
			for (let day = 0; day < 6; day++) await pass(DAY);
			expect(left()).toHaveLength(4);
			expect(again.state().from).toBeNull();
			// less, by the owner's own word, needs no week
			again.set({ days: 365 });
			await pass(DAY);
			expect(left()).toEqual(["login.success", "audit.pruned"]);
			again.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	test("the owner who chooses less does not wait for the week", () => {
		const p = pruner();
		p.start();
		p.set({ days: 90 });
		expect(p.state().from).toBeNull();
		p.stop();
	});

	test("no more rows than the limit, the oldest go", async () => {
		write("setup");
		for (let i = 0; i < 20; i++) write(`login.success ${i % 2}`);
		expect(await pruner({ maxRows: 5 }).prune()).toBe(16);
		expect(left()).toEqual([
			"setup",
			"login.success 0",
			"login.success 1",
			"login.success 0",
			"login.success 1",
			"audit.pruned",
		]);
	});
});
