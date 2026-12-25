import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import {
	createLineReader,
	type OpenerClient,
	runConsolePrompt,
	runSetPasswordPrompt,
	SET_PASSWORD_AGAIN,
	SET_PASSWORD_CODE_PROMPT,
	SET_PASSWORD_PROMPT,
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

// QEMU proof E6: the serial console showed the disk password. Outside raw mode the terminal itself echoes, and the reader left raw mode after every
// line and asked for it only after the prompt was out.
describe("the terminal's own echo", () => {
	function watched() {
		const t = fakeTty(true);
		const events: string[] = [];
		const write = t.tty.write.bind(t.tty);
		Object.assign(t.tty, {
			write: (s: string) => {
				events.push(`write:${s}`);
				return write(s);
			},
			setRawMode: (on: boolean) => {
				events.push(`raw:${on}`);
			},
		});
		const raw = () =>
			events.filter((e) => e.startsWith("raw:")).at(-1) === "raw:true";
		return { ...t, events, raw };
	}

	test("is off before the prompt appears, stays off while the answer is checked, and is back afterwards", async () => {
		const t = watched();
		let answer: (a: { result: "opened" }) => void = () => {};
		const c: OpenerClient = {
			open: () =>
				new Promise((resolve) => {
					answer = resolve;
				}),
			status: async () => "locked",
		};
		const done = runConsolePrompt(t.tty, c);
		await tick();
		expect(t.events.indexOf("raw:true")).toBeGreaterThan(-1);
		expect(t.events.indexOf("raw:true")).toBeLessThan(
			t.events.findIndex((e) => e.startsWith("write:neod is locked")),
		);
		t.type("first try\r");
		await tick();
		// the opener is still at work: what is typed now must not show
		expect(t.raw()).toBe(true);
		answer({ result: "opened" });
		expect(await done).toBe("opened");
		expect(t.raw()).toBe(false);
	});

	test("is back when something else opens the disk while an answer is checked", async () => {
		const t = watched();
		const c: OpenerClient = {
			open: () => new Promise(() => {}),
			status: async () => "locked",
		};
		const stop = new AbortController();
		void runConsolePrompt(t.tty, c, { signal: stop.signal });
		await tick();
		t.type("first try\r");
		await tick();
		stop.abort();
		await tick();
		expect(t.raw()).toBe(false);
	});
});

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

describe("runSetPasswordPrompt", () => {
	const PW = "a-new-disk-password";
	function pwClient(
		answers: { result: string; reason?: string; restart?: boolean }[],
	) {
		const sent: { secret: string; source: string }[] = [];
		const c: OpenerClient = {
			open: async () => ({ result: "error" }) as never,
			status: async () => "locked",
			setPassword: async (secret, source) => {
				sent.push({ secret, source });
				return (answers.shift() ?? { result: "error" }) as never;
			},
		};
		return { c, sent };
	}
	test("asks twice, sends the password once, and never echoes it", async () => {
		const t = fakeTty();
		const { c, sent } = pwClient([{ result: "opened" }]);
		const done = runSetPasswordPrompt(t.tty, c);
		t.type(`${PW}\n`);
		await tick();
		t.type(`${PW}\n`);
		expect(await done).toBe("done");
		expect(sent).toEqual([{ secret: PW, source: "console" }]);
		expect(t.out()).toContain(SET_PASSWORD_PROMPT);
		expect(t.out()).toContain(SET_PASSWORD_AGAIN);
		expect(t.out()).not.toContain(PW);
	});
	test("a rule that is broken, or two entries that differ, ask again and send nothing", async () => {
		const t = fakeTty();
		const { c, sent } = pwClient([{ result: "opened" }]);
		const done = runSetPasswordPrompt(t.tty, c);
		t.type("short\n");
		await tick();
		expect(t.out()).toContain("at least 12 characters");
		t.type(`${PW}\n`);
		await tick();
		t.type("another-new-password\n");
		await tick();
		expect(t.out()).toContain("differ");
		expect(sent).toEqual([]);
		t.type(`${PW}\n`);
		await tick();
		t.type(`${PW}\n`);
		expect(await done).toBe("done");
		expect(sent).toHaveLength(1);
	});
	test("a refused password (a reason) asks again, a failure without a reason ends with failed", async () => {
		const t = fakeTty();
		const { c, sent } = pwClient([{ result: "error", reason: "not-nfc" }]);
		const done = runSetPasswordPrompt(t.tty, c);
		t.type(`${PW}\n`);
		await tick();
		t.type(`${PW}\n`);
		await tick();
		expect(t.out()).toContain("not accepted");
		expect(sent).toHaveLength(1);
		const ac = new AbortController();
		ac.abort();
		const t2 = fakeTty();
		expect(
			await runSetPasswordPrompt(t2.tty, pwClient([]).c, { signal: ac.signal }),
		).toBe("aborted");
		t.type(`${PW}\n`);
		await tick();
		t.type(`${PW}\n`);
		expect(await done).toBe("failed");
		expect(t.out()).toContain("nothing on the disk changed");
	});
	test("an interrupted encryption is not 'nothing changed': the answer says the program starts again (review minor 1)", async () => {
		const t = fakeTty();
		const { c } = pwClient([{ result: "error", restart: true }]);
		const done = runSetPasswordPrompt(t.tty, c);
		t.type(`${PW}\n`);
		await tick();
		t.type(`${PW}\n`);
		expect(await done).toBe("failed");
		expect(t.out()).toContain("interrupted");
		expect(t.out()).toContain("starts again");
		expect(t.out()).not.toContain("nothing on the disk changed");
	});
	test("busy ends with failed and says to restart", async () => {
		const t = fakeTty();
		const { c } = pwClient([{ result: "busy" }]);
		const done = runSetPasswordPrompt(t.tty, c);
		t.type(`${PW}\n`);
		await tick();
		t.type(`${PW}\n`);
		expect(await done).toBe("failed");
		expect(t.out()).toContain("Restart the host");
	});
	describe("askCode (a network session: the ssh menu)", () => {
		function codeClient(answers: { result: string; retryAfterS?: number }[]) {
			const sent: { secret: string; source: string; code?: string }[] = [];
			const c: OpenerClient = {
				open: async () => ({ result: "error" }) as never,
				status: async () => "locked",
				setPassword: async (secret, source, code) => {
					sent.push({ secret, source, ...(code !== undefined && { code }) });
					return (answers.shift() ?? { result: "error" }) as never;
				},
			};
			return { c, sent };
		}
		test("asks the code first, never echoes it, and sends it with the password", async () => {
			const t = fakeTty();
			const { c, sent } = codeClient([{ result: "opened" }]);
			const done = runSetPasswordPrompt(t.tty, c, {
				source: "ssh:192.168.1.5",
				askCode: true,
			});
			await tick();
			expect(t.out()).toContain(SET_PASSWORD_CODE_PROMPT);
			t.type("  K7QM-2XRD-9HWT-5BCF \n");
			await tick();
			t.type(`${PW}\n`);
			await tick();
			t.type(`${PW}\n`);
			expect(await done).toBe("done");
			expect(sent).toEqual([
				{ secret: PW, source: "ssh:192.168.1.5", code: "K7QM-2XRD-9HWT-5BCF" },
			]);
			expect(t.out()).not.toContain("K7QM");
			expect(t.out()).not.toContain(PW);
		});
		test("an empty code is asked again; the console (no askCode) never asks for one", async () => {
			const t = fakeTty();
			const { c, sent } = codeClient([{ result: "opened" }]);
			const done = runSetPasswordPrompt(t.tty, c, { askCode: true });
			await tick();
			t.type("\n");
			await tick();
			expect(sent).toEqual([]);
			t.type("K7QM-2XRD-9HWT-5BCF\n");
			await tick();
			t.type(`${PW}\n`);
			await tick();
			t.type(`${PW}\n`);
			expect(await done).toBe("done");
			const plain = fakeTty();
			const p = codeClient([{ result: "opened" }]);
			const d = runSetPasswordPrompt(plain.tty, p.c);
			plain.type(`${PW}\n`);
			await tick();
			plain.type(`${PW}\n`);
			expect(await d).toBe("done");
			expect(plain.out()).not.toContain(SET_PASSWORD_CODE_PROMPT);
			expect(p.sent).toEqual([{ secret: PW, source: "console" }]);
		});
		test("a wrong code asks for the code again and keeps the password pair", async () => {
			const t = fakeTty();
			const { c, sent } = codeClient([
				{ result: "wrong" },
				{ result: "opened" },
			]);
			const done = runSetPasswordPrompt(t.tty, c, { askCode: true });
			await tick();
			t.type("AAAA-BBBB\n");
			await tick();
			t.type(`${PW}\n`);
			await tick();
			t.type(`${PW}\n`);
			await tick();
			expect(t.out()).toContain("That code is not right");
			t.type("K7QM-2XRD-9HWT-5BCF\n");
			expect(await done).toBe("done");
			expect(sent.map((s) => s.code)).toEqual([
				"AAAA-BBBB",
				"K7QM-2XRD-9HWT-5BCF",
			]);
			expect(sent.map((s) => s.secret)).toEqual([PW, PW]);
		});
		test("the network limit ends the prompt and names the wait", async () => {
			const t = fakeTty();
			const { c } = codeClient([{ result: "rate-limited", retryAfterS: 600 }]);
			const done = runSetPasswordPrompt(t.tty, c, { askCode: true });
			await tick();
			t.type("AAAA-BBBB\n");
			await tick();
			t.type(`${PW}\n`);
			await tick();
			t.type(`${PW}\n`);
			expect(await done).toBe("failed");
			expect(t.out()).toContain("Wait 600 seconds");
		});
	});
	test("the end of the stream ends the prompt", async () => {
		const t = fakeTty();
		const { c, sent } = pwClient([]);
		const done = runSetPasswordPrompt(t.tty, c);
		await tick();
		t.end();
		expect(await done).toBe("eof");
		expect(sent).toEqual([]);
	});
});
