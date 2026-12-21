import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import {
	createLineReader,
	type OpenerClient,
	runConsolePrompt,
} from "./console.js";

// A fake terminal: what the program writes is `out`, what the "user" types goes in through `type`.
function fakeTty(raw = false) {
	const input = new PassThrough();
	const feed = input.write.bind(input);
	const output = new PassThrough();
	let written = "";
	output.on("data", (d: Buffer) => {
		written += d.toString("utf8");
	});
	const tty = Object.assign(input, {
		write: (s: string) => output.write(s),
		...(raw ? { isTTY: true, setRawMode: (_v: boolean) => tty } : {}),
	}) as unknown as NodeJS.ReadableStream & NodeJS.WritableStream;
	return {
		tty,
		type: (s: string) => feed(s),
		end: () => input.end(),
		out: () => written,
		rawCalls: [] as boolean[],
	};
}

function client(answers: { result: string; retryAfterS?: number }[]): {
	c: OpenerClient;
	tries: { secret: string; source: string }[];
} {
	const tries: { secret: string; source: string }[] = [];
	return {
		tries,
		c: {
			open: async (secret, source) => {
				tries.push({ secret, source });
				return (answers.shift() ?? { result: "error" }) as never;
			},
			status: async () => "locked",
		},
	};
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("the line reader", () => {
	test("does not echo what is typed when echo is off", async () => {
		const t = fakeTty();
		const r = createLineReader(t.tty);
		const p = r.ask("Password: ", { echo: false });
		t.type("hunter2-secret\n");
		expect(await p).toEqual({ kind: "line", text: "hunter2-secret" });
		expect(t.out()).toContain("Password: ");
		expect(t.out()).not.toContain("hunter2");
		r.close();
	});
	test("echoes when asked to", async () => {
		const t = fakeTty();
		const r = createLineReader(t.tty);
		const p = r.ask("Type: ", { echo: true });
		t.type("abc\n");
		await p;
		expect(t.out()).toContain("abc");
		r.close();
	});
	test("handles backspace, escape sequences and CR in raw mode, and keeps what follows the line", async () => {
		const t = fakeTty(true);
		const r = createLineReader(t.tty);
		const p1 = r.ask("1: ", { echo: false });
		t.type("abcX\x7f\x1b[Ad\r");
		expect(await p1).toEqual({ kind: "line", text: "abcd" });
		const p2 = r.ask("2: ", { echo: false });
		t.type("second\nthird\n");
		expect(await p2).toEqual({ kind: "line", text: "second" });
		expect(await r.ask("3: ", { echo: false })).toEqual({
			kind: "line",
			text: "third",
		});
		r.close();
	});
	test("^C and ^D are an interrupt, the end of the stream is eof, an abort is aborted", async () => {
		const t = fakeTty(true);
		const r = createLineReader(t.tty);
		const p = r.ask("x: ", { echo: false });
		t.type("abc\x03");
		expect(await p).toEqual({ kind: "interrupt" });
		const ac = new AbortController();
		const q = r.ask("y: ", { echo: false, signal: ac.signal });
		ac.abort();
		expect(await q).toEqual({ kind: "aborted" });
		const e = r.ask("z: ", { echo: false });
		t.end();
		expect(await e).toEqual({ kind: "eof" });
		r.close();
	});
	test("a line longer than 4096 characters is cut, not buffered without end", async () => {
		const t = fakeTty();
		const r = createLineReader(t.tty);
		const p = r.ask("x: ", { echo: false });
		t.type(`${"a".repeat(10000)}\n`);
		const got = await p;
		expect(got.kind === "line" && got.text.length).toBe(4096);
		r.close();
	});
});

describe("runConsolePrompt", () => {
	test("sends the secret as the console, loops after `wrong`, stops after `opened`", async () => {
		const t = fakeTty();
		const { c, tries } = client([
			{ result: "wrong" },
			{ result: "busy" },
			{ result: "opened" },
		]);
		const done = runConsolePrompt(t.tty, c);
		t.type("first-try-secret\n");
		await tick();
		t.type("\n"); // an empty line asks again, sends nothing
		t.type("second-try-secret\n");
		await tick();
		t.type("third-try-secret\n");
		expect(await done).toBe("opened");
		expect(tries).toEqual([
			{ secret: "first-try-secret", source: "console" },
			{ secret: "second-try-secret", source: "console" },
			{ secret: "third-try-secret", source: "console" },
		]);
		const out = t.out();
		expect(out).toContain("neod is locked. Password or recovery key:");
		expect(out).toContain("Wrong password or recovery key.");
		expect(out).toContain("Another try is running");
		expect(out).toContain("Opened. Starting the system");
		expect(out).not.toContain("try-secret");
	});
	test("says how long to wait when the network tries are blocked", async () => {
		const t = fakeTty();
		const { c } = client([
			{ result: "rate-limited", retryAfterS: 321 },
			{ result: "already-open" },
		]);
		const done = runConsolePrompt(t.tty, c);
		t.type("a-secret-1\n");
		await tick();
		t.type("a-secret-2\n");
		expect(await done).toBe("opened");
		expect(t.out()).toContain("321");
	});
	test("an error from the opener is shown without detail", async () => {
		const t = fakeTty();
		const { c } = client([{ result: "error" }, { result: "opened" }]);
		const done = runConsolePrompt(t.tty, c);
		t.type("a-secret-1\n");
		await tick();
		t.type("a-secret-2\n");
		await done;
		expect(t.out()).toContain("could not be opened");
	});
	test("stops when something else opened the volume", async () => {
		const t = fakeTty();
		const { c, tries } = client([]);
		const ac = new AbortController();
		const done = runConsolePrompt(t.tty, c, { signal: ac.signal });
		await tick();
		ac.abort();
		expect(await done).toBe("aborted");
		expect(tries).toEqual([]);
	});
	test("a ^C only clears the line, the end of the stream ends the prompt", async () => {
		const t = fakeTty(true);
		const { c, tries } = client([]);
		const done = runConsolePrompt(t.tty, c);
		t.type("half-a-secret\x03");
		await tick();
		t.end();
		expect(await done).toBe("eof");
		expect(tries).toEqual([]);
	});
});
