import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	HELPER_OPS,
	JOURNAL_ANSWER_BYTES,
	JOURNAL_SOURCE_IDS,
	JournalPage,
	type JournalReadArgs,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { SECRET_LINES } from "./__fixtures__/journal-secrets.js";
import { createJournalModule, journalArgs } from "./journal.js";
import {
	type JournalCall,
	type JournalRun,
	lineReader,
	runJournal,
} from "./journal-run.js";

// No test here reads the log of this computer: `run` is given, or the program is a script of the test.

const BOOT = "b".repeat(32);
const SEQ = "a".repeat(32);
const T0 = 1_798_522_320_000_000;
const NOW = T0 / 1000 + 60_000;

const cursorOf = (n: number, boot = BOOT) =>
	`s=${SEQ};i=${n.toString(16)};b=${boot};m=${n.toString(16)};t=${(T0 + n * 1000).toString(16)};x=${n.toString(16)}`;

type Raw = Record<string, unknown>;
/** Entry number `n`, as journalctl prints it. */
const raw = (n: number, message: unknown, more: Raw = {}): string =>
	JSON.stringify({
		MESSAGE: message,
		__REALTIME_TIMESTAMP: String(T0 + n * 1000),
		__CURSOR: cursorOf(n),
		_BOOT_ID: BOOT,
		_PID: "100",
		PRIORITY: "6",
		_COMM: "demo",
		SYSLOG_IDENTIFIER: "demo",
		_SYSTEMD_UNIT: "demo.service",
		...more,
	});

const base: JournalReadArgs = { source: "all", priority: 7, limit: 200 };

const CONTROL_KEY = Buffer.from(
	"the control key of a box, for a test",
).toString("base64");

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-journal-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** A module whose journalctl prints `lines` (newest first, unless a cursor to go on from is given). */
function rig(
	lines: string[] | ((call: JournalCall) => string[]),
	over: Partial<JournalRun> & {
		worker?: boolean;
		workMs?: number;
		readMs?: number;
		now?: () => number;
	} = {},
) {
	const calls: JournalCall[] = [];
	const { worker, workMs, readMs, now, ...answer } = over;
	const env = join(dir, "neo.env");
	writeFileSync(env, worker ? "NEO_ROLE=worker\n" : "");
	writeFileSync(
		join(dir, "agent.keys"),
		`restrict,from="192.168.1.10,fd7a::1" ssh-ed25519 ${CONTROL_KEY} neo-agent\n`,
	);
	writeFileSync(
		join(dir, "passwd"),
		"root:x:0:0::/root:/bin/sh\nneo:x:998:998::/var/lib/neo:/bin/sh\n",
	);
	const module = createJournalModule({
		envFile: env,
		agentKeys: join(dir, "agent.keys"),
		passwd: join(dir, "passwd"),
		journalctl: "/usr/bin/journalctl",
		now: now ?? (() => NOW),
		workMs,
		readMs,
		run: async (call) => {
			calls.push(call);
			const reader = lineReader(call);
			const text = (typeof lines === "function" ? lines(call) : lines)
				.map((line) => `${line}\n`)
				.join("");
			const enough = reader.push(Buffer.from(text));
			return {
				lines: reader.lines,
				code: 0,
				stopped: enough ? null : "size",
				complained: false,
				...answer,
			};
		},
	});
	const read = async (args: Partial<JournalReadArgs> = {}) => {
		const page = await module.ops["journal.read"]({ ...base, ...args });
		// what the protocol would let through
		return JournalPage.parse(page);
	};
	return { ...module, read, calls };
}

/** What journalctl would print of a log, given oldest first: number of lines, cursors and times are looked at. */
const journalOf = (log: string[]) => (call: JournalCall) => {
	const option = (name: string) =>
		call.args.find((arg) => arg.startsWith(`--${name}=`))?.split(/=(.*)/s)[1];
	const at = (line: string) =>
		Number((JSON.parse(line) as Raw).__REALTIME_TIMESTAMP);
	const place = (cursor: string) =>
		log.findIndex((line) => (JSON.parse(line) as Raw).__CURSOR === cursor);
	const since = option("since");
	const from = option("cursor");
	const after = option("after-cursor");
	const lines = Number(option("lines"));
	if (after) return log.slice(place(after) + 1).slice(0, lines);
	return log
		.slice(0, from ? place(from) + 1 : undefined)
		.filter((line) => !since || at(line) >= Number(since.slice(1)) * 1e6)
		.reverse()
		.slice(0, lines);
};

const messages = (page: JournalPage) => page.entries.map((e) => e.message);

describe("the arguments of journalctl", () => {
	const HOSTILE = "--file=/etc/shadow; $(id) `id` .* \\Q[a](b){2}|^$ ü";
	const back = { back: true, lines: 261 };

	test("the first page, for every source", () => {
		for (const source of JOURNAL_SOURCE_IDS) {
			const args = journalArgs({ ...base, source, priority: 4 }, null, back);
			expect(args.slice(0, 3)).toEqual([
				"--no-pager",
				"--quiet",
				"--output=json",
			]);
			expect(args).toContain("--priority=4");
			expect(args).toContain("--reverse");
			expect(args).toContain("--lines=261");
			// one word is an option or a field, never something with a value of its own behind it
			for (const arg of args)
				expect(arg).toMatch(/^(?:--[a-z-]+(?:=\S+)?|_TRANSPORT=kernel)$/);
		}
	});

	test("the text of a search is not among them", async () => {
		const { read, calls } = rig([raw(1, "a")]);
		await read({ grep: HOSTILE, boot: 0, until: 1_798_522_400 });
		expect(calls).toHaveLength(1);
		const args = calls[0]?.args ?? [];
		expect(args.join("\n")).not.toMatch(/shadow|grep|case/);
		expect(args).toContain("--boot=0");
		expect(args).toContain("--until=@1798522400");
	});

	test("ten minutes before the beginning are read too", () => {
		expect(journalArgs({ ...base, since: 5000 }, null, back)).toContain(
			"--since=@4400",
		);
		expect(journalArgs({ ...base, since: 5 }, null, back)).toContain(
			"--since=@0",
		);
	});

	test("everything asks for no level: entries without one would be missing", () => {
		expect(
			journalArgs(base, null, back).some((arg) => arg.startsWith("--priority")),
		).toBe(false);
	});

	test("older ones go back from the cursor, which journalctl does not take together with a beginning", () => {
		const args = journalArgs(
			{ ...base, beforeCursor: cursorOf(5), since: 5 },
			null,
			{ ...back, cursor: cursorOf(5) },
		);
		expect(args.slice(-3)).toEqual([
			"--reverse",
			"--lines=262",
			`--cursor=${cursorOf(5)}`,
		]);
		expect(args.some((arg) => arg.startsWith("--since"))).toBe(false);
	});

	test("newer ones are the next after the cursor, not the newest of all", () => {
		const args = journalArgs(
			{ ...base, afterCursor: cursorOf(5), grep: "x" },
			null,
			{ back: false, lines: 201, cursor: cursorOf(5) },
		);
		expect(args.slice(-2)).toEqual([
			"--lines=+201",
			`--after-cursor=${cursorOf(5)}`,
		]);
		expect(args).not.toContain("--reverse");
	});
});

describe("pages", () => {
	test("newest first, with the places to go on from", async () => {
		const page = await rig([raw(3, "c"), raw(2, "b"), raw(1, "a")]).read();
		expect(messages(page)).toEqual(["c", "b", "a"]);
		expect(page).toMatchObject({
			more: false,
			stopped: null,
			lookedTo: T0 / 1000 + 1,
			newer: cursorOf(3),
			older: cursorOf(1),
			own: 0,
		});
		expect(page.entries[0]).toEqual({
			cursor: cursorOf(3),
			at: T0 / 1000 + 3,
			priority: 6,
			unit: "demo.service",
			identifier: "demo",
			pid: 100,
			boot: BOOT,
			message: "c",
			hidden: 0,
			cut: 0,
		});
	});

	test("one entry more than asked for says that there is more", async () => {
		const page = await rig([raw(3, "c"), raw(2, "b"), raw(1, "a")]).read({
			limit: 2,
		});
		expect(messages(page)).toEqual(["c", "b"]);
		expect(page).toMatchObject({ more: true, older: cursorOf(2) });
	});

	test("the entry of the cursor is not shown twice; if it is gone from the log, nothing is dropped for it", async () => {
		const lines = [raw(3, "c"), raw(2, "b"), raw(1, "a")];
		expect(
			messages(await rig(lines).read({ beforeCursor: cursorOf(3) })),
		).toEqual(["b", "a"]);
		expect(
			messages(await rig(lines).read({ beforeCursor: cursorOf(4) })),
		).toEqual(["c", "b", "a"]);
	});

	test("a page back ends at the beginning that was asked for", async () => {
		// entry 1000 is the first one inside
		const since = T0 / 1_000_000 + 1;
		const page = await rig([
			raw(1002, "b"),
			raw(1001, "a"),
			raw(999, "before"),
		]).read({
			beforeCursor: cursorOf(1003),
			since,
			limit: 2,
		});
		expect(messages(page)).toEqual(["b", "a"]);
		const last = await rig([raw(1001, "a"), raw(999, "before")]).read({
			beforeCursor: cursorOf(1003),
			since,
			limit: 1,
		});
		// what comes next is from before it
		expect(last).toMatchObject({ more: false, older: cursorOf(1001) });
		const end = await rig([raw(999, "before")]).read({
			beforeCursor: cursorOf(1001),
			since,
		});
		expect(end).toMatchObject({ entries: [], more: false });
	});

	test("newer ones come oldest first from journalctl and newest first from here", async () => {
		const page = await rig([raw(6, "f"), raw(7, "g"), raw(8, "h")]).read({
			afterCursor: cursorOf(5),
			limit: 2,
		});
		expect(messages(page)).toEqual(["g", "f"]);
		expect(page).toMatchObject({
			more: true,
			newer: cursorOf(7),
			older: cursorOf(6),
		});
	});

	test("nothing new keeps the place", async () => {
		expect(await rig([]).read({ afterCursor: cursorOf(5) })).toEqual({
			entries: [],
			more: false,
			stopped: null,
			lookedTo: null,
			older: null,
			newer: cursorOf(5),
			own: 0,
		});
	});

	test("a search without a hit is an empty page, a program that failed is not", async () => {
		const since = Math.floor(NOW / 1000) - 60;
		expect(
			messages(await rig([], { code: 1 }).read({ grep: "x", since })),
		).toEqual([]);
		await expect(
			rig([], { code: 1, complained: true }).read(),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "The log cannot be read",
		});
	});

	test("a search over more than seven days runs nothing", async () => {
		const { read, calls } = rig([]);
		await expect(read({ grep: "x" })).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls).toEqual([]);
	});

	test("a box has no log of the panel's own services", async () => {
		await expect(
			rig([], { worker: true }).read({ source: "caddy" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("starts of the host", () => {
	const list = (...ids: string[]) =>
		JSON.stringify(
			ids.map((id, i) => ({
				index: i - ids.length + 1,
				boot_id: id,
				first_entry: T0 + i,
				last_entry: T0 + i + 5000,
			})),
		);
	const OLD = "c".repeat(32);
	const answer = (boots: string) => (call: JournalCall) =>
		call.args.includes("--list-boots") ? [boots] : [raw(1, "a")];

	test("are listed newest first", async () => {
		const { ops } = rig(answer(list(OLD, BOOT)));
		const boots = await ops["journal.boots"]({});
		expect(HELPER_OPS["journal.boots"].result.parse(boots)).toEqual({
			boots: [
				{ offset: 0, id: BOOT, first: T0 / 1000, last: T0 / 1000 + 5 },
				{ offset: -1, id: OLD, first: T0 / 1000, last: T0 / 1000 + 5 },
			],
		});
	});

	test("an earlier one is asked for by its id", async () => {
		const { read, calls } = rig(answer(list(OLD, BOOT)));
		await read({ boot: -1 });
		expect(calls[1]?.args).toContain(`--boot=${OLD}`);
	});

	test("a long list is read, one that is too long is an error and not an empty list", async () => {
		const long = Array.from({ length: 3000 }, (_, i) =>
			i.toString(16).padStart(32, "0"),
		);
		const { ops } = rig(answer(list(...long)));
		expect((await ops["journal.boots"]({})).boots).toHaveLength(20);
		const more = rig(answer(`[${" ".repeat(5 * 1024 * 1024)}]`));
		await expect(more.ops["journal.boots"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("one that is not kept is said to be missing: journalctl would show another one's entries, or fail", async () => {
		const { read, calls } = rig(answer(list(BOOT)));
		await expect(read({ boot: -1 })).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "Only this start is kept on this host",
		});
		expect(calls).toHaveLength(1);
		await expect(
			rig(answer(list(OLD, BOOT))).read({ boot: -5 }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("an entry made to do harm", () => {
	test("line breaks, colours and direction marks: one line of plain text", async () => {
		const [entry] = (
			await rig([
				raw(
					1,
					"first\nneo-helper op=x ok=true\r\n\u001b[2J\u001b]0;t\u0007\u202egnp.exe\u0000",
				),
			]).read()
		).entries;
		expect(entry?.message).toBe(
			"first \u21b5 neo-helper op=x ok=true \u21b5 gnp.exe ",
		);
	});

	test("bytes: text where they are text, their number where they are not", async () => {
		const bytes = (b: Buffer) => [...b];
		const page = await rig([
			raw(3, bytes(Buffer.from("caf\u00e9 \u001b[1mtoken=Spruce6Cove"))),
			raw(2, bytes(Buffer.from([0x62, 0xff, 0x00, 0x01]))),
			raw(1, []),
		]).read();
		expect(messages(page)).toEqual([
			"caf\u00e9 token=[hidden]",
			"[binary, 4 bytes]",
			"",
		]);
	});

	test("a field sent more than once, too long, missing, or of no known shape", async () => {
		const page = await rig([
			raw(7, ["one", "two"]),
			raw(6, ["one", null, [116, 119, 111]]),
			raw(5, null),
			raw(4, undefined),
			raw(3, { a: 1 }),
			raw(2, [["x"], [["y"]]]),
			raw(1, Array(400).fill("z".repeat(100))),
		]).read();
		expect(messages(page)).toEqual([
			"one \u21b5 two",
			"one \u21b5 [too long to show] \u21b5 two",
			"[too long to show]",
			"",
			"[too long to show]",
			"[too long to show] \u21b5 [too long to show]",
			"[too long to show]",
		]);
	});

	test("a secret over two values of one field is still one text", async () => {
		const page = await rig([
			raw(1, [
				`-----BEGIN ${"PRIVATE"} KEY-----`,
				"MIIEvQIBADANBgkq",
				`-----END ${"PRIVATE"} KEY-----`,
			]),
		]).read();
		expect(JSON.stringify(page)).not.toContain("MIIEvQ");
	});

	test("a level, a name and a number of its own making", async () => {
		const [entry] = (
			await rig([
				raw(1, "x", {
					PRIORITY: ["3", "4"],
					SYSLOG_IDENTIFIER: `a\nb token=Spruce6Cove ${"n".repeat(200)}`,
					_PID: "-5",
				}),
			]).read()
		).entries;
		expect(entry).toMatchObject({ priority: null, pid: null });
		expect(entry?.identifier).toMatch(/^a \u21b5 b token=\[hidden\] n+$/);
		expect(entry?.identifier?.length).toBe(100);
	});

	test("one that is far too long is skipped, but its place is known: the page can go on behind it", async () => {
		const poison = raw(2, Array(3000).fill("y".repeat(200)), {
			X: `"__CURSOR":"${cursorOf(99)}"`,
		});
		expect(poison.length).toBeGreaterThan(256 * 1024);
		const page = await rig([raw(3, "c"), poison, raw(1, "a")]).read();
		expect(messages(page)).toEqual(["c", "[too long to show]", "a"]);
		expect(page.entries[1]).toMatchObject({
			cursor: cursorOf(2),
			at: T0 / 1000 + 2,
			boot: BOOT,
			unit: null,
		});
		const alone = await rig([poison]).read();
		expect(alone.older).toBe(cursorOf(2));
	});

	test("a message that writes a cursor into itself does not move the page", async () => {
		const page = await rig([
			raw(1, `"__CURSOR":"${cursorOf(99)}"`),
			`{"MESSAGE":"half`,
		]).read();
		expect(page.entries.map((e) => e.cursor)).toEqual([cursorOf(1)]);
	});

	test("2000 characters are shown and the rest is counted; a secret at the cut is not cut in half", async () => {
		const page = await rig([
			raw(2, "a".repeat(2500)),
			raw(1, `${"a ".repeat(995)}password=Maple7RiverMaple7River end`),
		]).read();
		expect(page.entries[0]).toMatchObject({ cut: 500 });
		expect(page.entries[0]?.message).toHaveLength(2000);
		expect(JSON.stringify(page)).not.toContain("Maple7");
		expect(page.entries[1]?.hidden).toBe(1);
	});
});

describe("secrets", () => {
	test("none of the fixture leaves, and each is counted", async () => {
		const page = await rig(
			SECRET_LINES.map(({ line, identifier }, i) =>
				raw(1000 - i, line, {
					SYSLOG_IDENTIFIER: identifier,
					_PID: `${i + 1}`,
				}),
			),
		).read();
		const text = JSON.stringify(page);
		for (const { name, secrets } of SECRET_LINES)
			for (const secret of secrets) expect(text, name).not.toContain(secret);
		expect(page.entries.every((entry) => entry.hidden > 0)).toBe(true);
	});

	test("a key file printed line by line, seen newest first", async () => {
		const body = "AbC4".repeat(16);
		const lines = [
			`-----BEGIN ${"PRIVATE"} KEY-----`,
			body,
			body,
			"Zm9v",
			`-----END ${"PRIVATE"} KEY-----`,
			"done",
		];
		const page = await rig(
			lines.map((line, i) => raw(i + 1, line)).reverse(),
		).read();
		expect(messages(page)).toEqual(["done", ...Array(5).fill("[hidden]")]);
	});

	const KEY = [
		`-----BEGIN ${"PRIVATE"} KEY-----`,
		"AbC4".repeat(16),
		"AbC4".repeat(16),
		"Zm9v",
	];

	test("its last line alone, at the border of a page, in both directions", async () => {
		const log = [...KEY, "done."].map((line, i) => raw(i + 1, line));
		const one = { limit: 1 };
		const { read } = rig(journalOf(log));
		expect(messages(await read({ ...one, beforeCursor: cursorOf(5) }))).toEqual(
			["[hidden]"],
		);
		expect(messages(await read({ ...one, afterCursor: cursorOf(3) }))).toEqual([
			"[hidden]",
		]);
		expect(messages(await read({ ...one, afterCursor: cursorOf(4) }))).toEqual([
			"done.",
		]);
		// the beginning of the key is before the time that was asked for
		const later = [
			...KEY.slice(0, 3).map((line, i) => raw(i + 1, line)),
			raw(60_000, "Zm9v"),
		];
		const page = await rig(journalOf(later)).read({
			since: T0 / 1_000_000 + 60,
		});
		expect(messages(page)).toEqual(["[hidden]"]);
		expect(page).toMatchObject({ more: false, older: cursorOf(60_000) });
	});

	test("where the reading was interrupted, a line that could be the last one of a key is hidden", async () => {
		const page = await rig([raw(9, "a line"), raw(8, "Zm9v")], {
			code: null,
			stopped: "time",
		}).read();
		expect(messages(page)).toEqual(["a line", "[hidden]"]);
	});

	test("a word split by a control character", async () => {
		const page = await rig([
			raw(2, "pass\u0000word=Maple7River"),
			raw(1, "a\u0000b"),
		]).read();
		expect(messages(page)).toEqual(["password=[hidden]", "a b"]);
	});
});

describe("a search", () => {
	const since = Math.floor(T0 / 1_000_000) - 60;
	const find = (log: string[], grep: string, more = {}) =>
		rig(journalOf(log)).read({ grep, since, ...more });

	test("finds what is shown, in any case, over portions", async () => {
		const log = Array.from({ length: 2500 }, (_, i) =>
			raw(i + 1, i % 1000 === 0 ? `Maple ${i}` : `line ${i}`),
		);
		const page = await find(log, "MAPLE");
		expect(messages(page)).toEqual(["Maple 2000", "Maple 1000", "Maple 0"]);
		expect(page).toMatchObject({ more: false, stopped: null });
		const first = await find(log, "maple", { limit: 1 });
		expect(messages(first)).toEqual(["Maple 2000"]);
		expect(first).toMatchObject({ more: true, older: cursorOf(2001) });
		const on = await find(log, "maple", { afterCursor: cursorOf(1001) });
		expect(messages(on)).toEqual(["Maple 2000"]);
		expect(on).toMatchObject({ more: false, newer: cursorOf(2500) });
	});

	test("ends after ten thousand entries, says how far it looked, and goes on from there", async () => {
		const log = Array.from({ length: 10_500 }, (_, i) =>
			raw(i + 1, i === 0 ? "maple" : `line ${i}`),
		);
		const page = await find(log, "maple");
		expect(page).toMatchObject({
			entries: [],
			more: true,
			stopped: "rows",
			older: cursorOf(501),
			lookedTo: T0 / 1000 + 501,
		});
		const rest = await find(log, "maple", {
			beforeCursor: page.older as string,
		});
		expect(messages(rest)).toEqual(["maple"]);
		expect(rest).toMatchObject({ more: false, stopped: null });
	});

	test("ends with its time too", async () => {
		const log = Array.from({ length: 1500 }, (_, i) => raw(i + 1, `line ${i}`));
		const page = await rig(journalOf(log), { readMs: 0 }).read({
			grep: "maple",
			since,
		});
		expect(page).toMatchObject({
			entries: [],
			more: true,
			stopped: "time",
			older: cursorOf(501),
		});
	});

	const SECRET = "Kestrel-93-lantern";
	/** `count` entries that hold the secret, between others. */
	const secretLog = (secret: string, count = 1) => [
		raw(1, "before"),
		...Array.from({ length: count }, (_, i) =>
			raw(i + 2, `DB_PASSWORD=${secret} for maple`),
		),
		raw(count + 2, "after"),
	];

	test("the text is looked for only in what is shown", async () => {
		const log = secretLog(SECRET);
		expect(messages(await find(log, "maple"))).toEqual([
			"DB_PASSWORD=[hidden] for maple",
		]);
		expect(messages(await find(log, "Kestrel"))).toEqual([]);
	});

	test("letter by letter: no answer differs from the one to a wrong guess", async () => {
		const log = secretLog(SECRET);
		const answer = async (guess: string, limit: number) => {
			const { read, calls } = rig(journalOf(log));
			const page = await read({ grep: guess, since, limit });
			return { page, calls: calls.map((call) => call.args) };
		};
		for (const limit of [1, 200]) {
			const wrong = await answer("db_password=~", limit);
			expect(wrong.page.entries).toEqual([]);
			for (let known = 1; known <= SECRET.length; known++)
				expect(
					await answer(`db_password=${SECRET.slice(0, known)}`, limit),
				).toEqual(wrong);
		}
	});

	test.each([1, 7, 1100])(
		"two logs that differ only in %i hidden values give the same answers",
		async (count) => {
			const one = rig(journalOf(secretLog(SECRET, count)), { now: tick() });
			const other = rig(journalOf(secretLog("Heron-41-paddle..", count)), {
				now: tick(),
			});
			for (const limit of [1, 5])
				for (const grep of count > 1000
					? ["kestrel"]
					: ["kestrel", "password=k", "heron", "r", "maple"])
					for (const from of [
						{},
						{ beforeCursor: cursorOf(count + 1) },
						{ afterCursor: cursorOf(1) },
					]) {
						const args = { grep, since, limit, ...from };
						expect(await one.read(args)).toEqual(await other.read(args));
					}
			expect(one.calls.map((c) => c.args)).toEqual(
				other.calls.map((c) => c.args),
			);
		},
		20_000,
	);
});

/** A clock that is a second on with each look: no reading is refused for coming too soon. */
function tick() {
	let at = NOW;
	return () => {
		at += 1000;
		return at;
	};
}

describe("size and time", () => {
	test("an answer ends at half a megabyte, and the next one goes on where it ended", async () => {
		const big = Array.from({ length: 400 }, (_, i) =>
			raw(400 - i, `${400 - i} ${"\u4e2d".repeat(1300)}`),
		);
		const seen: string[] = [];
		let before: string | undefined;
		for (let page = 0; page < 10; page++) {
			const from = before;
			const answer = await rig(() =>
				from ? big.slice(big.findIndex((l) => l.includes(from))) : big,
			).read({ limit: 500, beforeCursor: from });
			expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(
				JOURNAL_ANSWER_BYTES,
			);
			seen.push(...answer.entries.map((e) => e.cursor));
			if (!answer.more) break;
			expect(answer.stopped).toBe("size");
			before = answer.older as string;
		}
		expect(seen).toEqual(
			Array.from({ length: 400 }, (_, i) => cursorOf(400 - i)),
		);
	});

	test("what journalctl printed until it was stopped is the answer", async () => {
		const page = await rig([raw(2, "b."), raw(1, "a.")], {
			code: null,
			stopped: "time",
		}).read();
		expect(messages(page)).toEqual(["b.", "a."]);
		expect(page).toMatchObject({
			stopped: "time",
			more: true,
			older: cursorOf(1),
		});
	});

	test("the work on the entries has its own end, and always gets one entry on", async () => {
		const page = await rig([raw(3, "c"), raw(2, "b"), raw(1, "a")], {
			workMs: -1,
		}).read();
		expect(messages(page)).toEqual(["c"]);
		expect(page).toMatchObject({
			stopped: "time",
			more: true,
			older: cursorOf(3),
		});
	});

	test("half a megabyte of the worst text is done in time", async () => {
		const worst = [
			"token".repeat(800),
			"https://a:".repeat(400),
			"abcdefg-".repeat(500),
			"COMMAND=x ".repeat(400),
			"\u001b[1;".repeat(1000),
			"password: ".repeat(400),
			"-----BEGIN PRIVATE KEY".repeat(180),
			"eyJ".repeat(1300),
		];
		const start = performance.now();
		await rig(
			Array.from({ length: 130 }, (_, i) =>
				raw(200 - i, worst[i % worst.length]),
			),
		).read();
		expect(performance.now() - start).toBeLessThan(8000);
	}, 20_000);

	test("two at once, five a second", async () => {
		let clock = NOW;
		const { read } = rig([raw(1, "a")], { now: () => clock });
		const three = await Promise.allSettled([read(), read(), read()]);
		expect(three.map((r) => r.status)).toEqual([
			"fulfilled",
			"fulfilled",
			"rejected",
		]);
		for (let i = 0; i < 3; i++) await read();
		await expect(read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
		clock += 1001;
		await expect(read()).resolves.toBeDefined();
	});
});

describe("a box and the panel's own connection to it", () => {
	const sshd = { _COMM: "sshd-session", _UID: "0", _PID: "500" };
	const logind = { _COMM: "systemd-logind", _UID: "0", _PID: "300" };
	const init = { _COMM: "systemd", _UID: "0", _PID: "1" };
	const other =
		"ssh2: ED25519 SHA256:Xh1Kq0Zr7Lw3Tn5Vb9Yc2Md4Pf6Sg8Ja0Ue1Io3Ry5E";
	const key = `ssh2: ED25519 SHA256:${createHash("sha256")
		.update(Buffer.from(CONTROL_KEY, "base64"))
		.digest("base64")
		.replace("=", "")}`;
	const OWN: [string, Raw][] = [
		[`Accepted publickey for neo from 192.168.1.10 port 4000 ${key}`, sshd],
		[
			"pam_unix(sshd:session): session opened for user neo(uid=998) by neo(uid=0)",
			sshd,
		],
		[
			"New session '41' of user 'neo' with class 'user' and type 'tty'.",
			logind,
		],
		["Started session-41.scope - Session 41 of User neo.", init],
		[
			"Reached target default.target - Main User Target.",
			{
				_COMM: "systemd",
				_UID: "998",
				_PID: "510",
				_SYSTEMD_UNIT: "user@998.service",
			},
		],
		[
			"Received disconnect from 192.168.1.10 port 4000:11: disconnected by user",
			sshd,
		],
		["Disconnected from user neo 192.168.1.10 port 4000", sshd],
		["pam_unix(sshd:session): session closed for user neo", sshd],
		["session-41.scope: Deactivated successfully.", init],
		["Session 41 logged out. Waiting for processes to exit.", logind],
		["Removed session 41.", logind],
		["Stopping user@998.service - User Manager for UID 998...", init],
		["user@998.service: Deactivated successfully.", init],
	];
	const FOREIGN: [string, Raw][] = [
		// the right name from another address: somebody has the key
		[`Accepted publickey for neo from 203.0.113.9 port 4000 ${key}`, sshd],
		[`Accepted publickey for user from 192.168.1.10 port 4000 ${key}`, sshd],
		// the right name and address with another key
		[
			`Accepted publickey for neo from 192.168.1.10 port 4001 ${other}`,
			{ ...sshd, _PID: "501" },
		],
		[
			"Disconnected from user neo 192.168.1.10 port 4001",
			{ ...sshd, _PID: "501" },
		],
		["Accepted password for neo from 192.168.1.10 port 4000 ssh2", sshd],
		["Failed publickey for neo from 192.168.1.10 port 4000 ssh2: x", sshd],
		[
			"Connection closed by authenticating user neo 192.168.1.10 port 4000 [preauth]",
			sshd,
		],
		[
			"Received disconnect from 192.168.1.10 port 5000:11: disconnected by user",
			{ ...sshd, _PID: "777" },
		],
		// the right words from a program that is not the one that says them
		[
			`Accepted publickey for neo from 192.168.1.10 port 4000 ${key}`,
			{ _COMM: "logger", _UID: "1000", SYSLOG_IDENTIFIER: "sshd" },
		],
		["New session 42 of user neo.", { _COMM: "logger", _UID: "998" }],
		["Removed session 77.", logind],
		["session-77.scope: Deactivated successfully.", init],
		[
			`Accepted publickey for neo from 192.168.1.10 port 4000 ${key}\nInvalid user x`,
			sshd,
		],
	];
	const lines = [...OWN, ...FOREIGN].map(([message, fields], i) =>
		raw(100 - i, message, fields),
	);

	test("its lines are left out and counted, everything else is there", async () => {
		const page = await rig(lines, { worker: true }).read();
		expect(page.own).toBe(OWN.length);
		expect(page.entries).toHaveLength(FOREIGN.length);
		expect(page.entries[0]?.message).toContain("203.0.113.9");
	});

	test("following the log moves on over them, so that they are not read again", async () => {
		const own = OWN.map(([message, fields], i) => raw(i + 1, message, fields));
		const page = await rig(own, { worker: true }).read({
			afterCursor: cursorOf(0),
		});
		expect(page).toMatchObject({
			entries: [],
			own: OWN.length,
			newer: cursorOf(OWN.length),
		});
	});

	test("on the panel nothing is left out", async () => {
		expect((await rig(lines).read()).own).toBe(0);
	});

	test("nor on a box whose control key names no address", async () => {
		const box = rig(lines, { worker: true });
		writeFileSync(
			join(dir, "agent.keys"),
			`restrict ssh-ed25519 ${CONTROL_KEY} neo-agent\n`,
		);
		expect((await box.read()).own).toBe(0);
	});
});

describe("the program itself, a stand-in", () => {
	const program = (script: string) => {
		const file = join(dir, "journalctl");
		writeFileSync(file, `#!/bin/sh\n${script}\n`);
		chmodSync(file, 0o755);
		return file;
	};
	const call = (
		file: string,
		over: Partial<JournalCall> = {},
	): JournalCall => ({
		file,
		args: [],
		timeoutMs: 5000,
		maxLineBytes: 1000,
		maxKeptBytes: 100_000,
		maxReadBytes: 1_000_000,
		...over,
	});

	test("its lines, and whether it complained", async () => {
		expect(
			await runJournal(
				call(program("echo a; echo; echo b; echo oh >&2; exit 1")),
			),
		).toEqual({
			lines: [
				{ text: "a", cursor: null },
				{ text: "b", cursor: null },
			],
			code: 1,
			stopped: null,
			complained: true,
		});
	});

	test("one that does not end is stopped, and what it said counts; half a line does not", async () => {
		const out = await runJournal(
			call(program("echo a; printf half; exec sleep 30"), { timeoutMs: 400 }),
		);
		expect(out).toMatchObject({
			lines: [{ text: "a" }],
			code: null,
			stopped: "time",
		});
	});

	test("one that never stops printing is stopped by size", async () => {
		const endless = program(
			"while :; do echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; done",
		);
		const kept = await runJournal(call(endless));
		expect(kept.stopped).toBe("size");
		expect(kept.lines.length).toBeLessThan(10_000);
		const one = await runJournal(
			call(program("while :; do printf aaaaaaaaaaaaaaaaaaaaaaaaaaaa; done")),
		);
		expect(one).toMatchObject({ stopped: "size", lines: [] });
	});

	test("it ends with the request", async () => {
		const stop = new AbortController();
		const reading = runJournal(
			call(program("exec sleep 30"), { signal: stop.signal }),
		);
		stop.abort();
		await expect(reading).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("one that is not there", async () => {
		await expect(runJournal(call(join(dir, "none")))).rejects.toMatchObject({
			message: "The log cannot be read",
		});
	});
});

describe("lines in pieces", () => {
	test("wherever the pieces are cut, the same lines come out", () => {
		const text = Buffer.from(
			`${raw(1, "caf\u00e9")}\n${raw(2, "x".repeat(900))}\n${raw(3, "c")}\n`,
		);
		for (const size of [1, 7, 64, 4096]) {
			const reader = lineReader({ maxLineBytes: 600, maxKeptBytes: 10_000 });
			for (let at = 0; at < text.length; at += size)
				reader.push(text.subarray(at, at + size));
			expect(reader.lines).toEqual([
				{ text: raw(1, "caf\u00e9"), cursor: cursorOf(1) },
				{ text: null, cursor: cursorOf(2) },
				{ text: raw(3, "c"), cursor: cursorOf(3) },
			]);
		}
	});
});
