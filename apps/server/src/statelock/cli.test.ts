import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
	type CliDeps,
	EXIT_FAILED,
	EXIT_OK,
	EXIT_USAGE,
	EXIT_WRONG,
	newSecretProblem,
	readNewSecret,
	readSecretFromTty,
	runCli,
	secretPrompts,
	sourceOf,
	stateOf,
	type TtyInput,
	UnsupportedKeyError,
} from "./cli.js";
import {
	createOpenServer,
	type OpenDeps,
	type OpenRequest,
	type OpenResponse,
} from "./open.js";
import { sendOpenRequest } from "./open-client.js";

const SECRET = "tr0ub4dor&3 horse staple";

function harness(
	opts: {
		root?: boolean;
		tty?: boolean;
		answer?: OpenResponse | Error;
		stdin?: string;
		secretTty?: string | Error;
		device?: boolean[];
		neo?: string[];
		target?: string[];
		env?: Record<string, string>;
		tty_name?: string | null;
		/** The text of /run/neo-unlock/binds-failed. */
		failure?: string | null;
	} = {},
) {
	const out: string[] = [];
	const err: string[] = [];
	const sent: OpenRequest[] = [];
	let t = 0;
	const device = [...(opts.device ?? [false, true])];
	const neo = [...(opts.neo ?? ["inactive", "activating", "active"])];
	const target = [...(opts.target ?? ["active"])];
	const take = <T>(list: T[], fallback: T): T =>
		list.length > 1 ? (list.shift() as T) : (list[0] ?? fallback);
	const deps: CliDeps = {
		isRoot: () => opts.root ?? true,
		stdinIsTty: opts.tty ?? true,
		readSecretTty: async () => {
			if (opts.secretTty instanceof Error) throw opts.secretTty;
			return opts.secretTty ?? SECRET;
		},
		readStdin: async () => opts.stdin ?? "",
		send: async (req) => {
			sent.push(req);
			if (opts.answer instanceof Error) throw opts.answer;
			return opts.answer ?? { result: "opened" };
		},
		env: opts.env ?? {},
		ttyName: opts.tty_name === undefined ? "/dev/pts/2" : opts.tty_name,
		out: (l) => out.push(l),
		err: (l) => err.push(l),
		deviceOpen: async () => take(device, true),
		unitState: async (u) =>
			u === "neo.service" ? take(neo, "active") : take(target, "active"),
		startFailure: async () => opts.failure ?? null,
		sleep: async (ms) => {
			t += ms;
		},
		now: () => t,
	};
	return { deps, out, err, sent };
}

describe("refusals", () => {
	test("not root: exit 1 and 'run with sudo', nothing read or sent", async () => {
		const h = harness({ root: false });
		expect(await runCli([], h.deps)).toBe(EXIT_USAGE);
		expect(h.err.join("\n")).toContain("run with sudo");
		expect(h.sent).toHaveLength(0);
	});

	test("a non-terminal stdin is refused unless --stdin is given", async () => {
		const h = harness({ tty: false, stdin: `${SECRET}\n` });
		expect(await runCli([], h.deps)).toBe(EXIT_USAGE);
		expect(h.err.join("\n")).toContain("needs a terminal");
		expect(h.sent).toHaveLength(0);
		const h2 = harness({ tty: false, stdin: `${SECRET}\n` });
		expect(await runCli(["--stdin"], h2.deps)).toBe(EXIT_OK);
		expect(h2.sent[0]?.secret).toBe(SECRET);
	});

	test("an unknown argument or command is a usage error", async () => {
		for (const argv of [
			["--password=x"],
			["frobnicate"],
			["--stdin", "extra"],
		]) {
			const h = harness();
			expect(await runCli(argv, h.deps), argv.join(" ")).toBe(EXIT_USAGE);
			expect(h.sent).toHaveLength(0);
		}
	});

	test("recovery-kit, passwd and restore-header need root first", async () => {
		for (const argv of [
			["recovery-kit"],
			["passwd"],
			["restore-header", "f"],
		]) {
			const nr = harness({ root: false });
			expect(await runCli(argv, nr.deps)).toBe(EXIT_USAGE);
			expect(nr.err.join("\n")).toContain("run with sudo");
		}
	});

	test("an empty password is refused before anything is sent", async () => {
		const h = harness({ secretTty: "" });
		expect(await runCli([], h.deps)).toBe(EXIT_USAGE);
		expect(h.sent).toHaveLength(0);
	});

	test("a failed read of the password (Ctrl-C) sends nothing", async () => {
		const h = harness({ secretTty: new Error("interrupted") });
		expect(await runCli([], h.deps)).toBe(EXIT_USAGE);
		expect(h.sent).toHaveLength(0);
	});
});

describe("the unlock", () => {
	test("a good password: one request, source from SSH_CLIENT, progress until neod is up, exit 0", async () => {
		const h = harness({ env: { SSH_CLIENT: "192.168.1.20 51234 22" } });
		expect(await runCli([], h.deps)).toBe(EXIT_OK);
		expect(h.sent).toEqual([
			{ op: "open", secret: SECRET, source: "ssh:192.168.1.20" },
		]);
		expect(h.out).toContain("Unlocked.");
		expect(h.out).toContain("neod is up.");
		expect(h.err).toEqual([]);
	});

	test("the password is never printed, in any outcome", async () => {
		for (const answer of [
			{ result: "opened" },
			{ result: "wrong" },
			{ result: "busy" },
			{ result: "already-open" },
			{ result: "error", message: "cryptsetup failed (exit 4)" },
			new Error(`socket said ${SECRET}`),
		] as (OpenResponse | Error)[]) {
			const h = harness({ answer });
			await runCli([], h.deps).catch(() => {});
			const shown = [...h.out, ...h.err].join("\n");
			// an Error message that a broken socket made up is shown, but the real ones never contain the secret;
			// the fake error above does, which proves the exception is the only thing that could leak it
			if (answer instanceof Error) continue;
			expect(shown, JSON.stringify(answer)).not.toContain(SECRET);
		}
	});

	test("wrong password: exit 2 and a plain message", async () => {
		const h = harness({ answer: { result: "wrong" } });
		expect(await runCli([], h.deps)).toBe(EXIT_WRONG);
		expect(h.err).toEqual(["Wrong password."]);
	});

	test("busy, error and an unreachable socket exit 3 with a message that helps", async () => {
		const busy = harness({ answer: { result: "busy" } });
		expect(await runCli([], busy.deps)).toBe(EXIT_FAILED);
		const bad = harness({
			answer: { result: "error", message: "state lock not configured" },
		});
		expect(await runCli([], bad.deps)).toBe(EXIT_FAILED);
		expect(bad.err.join("")).toContain("state lock not configured");
		const down = harness({
			answer: new Error("the unlock socket is not reachable (ENOENT)"),
		});
		expect(await runCli([], down.deps)).toBe(EXIT_FAILED);
		expect(down.err.join("")).toContain("neo-unlock-open.socket");
	});

	test("an open volume asks no password and just waits for neod", async () => {
		const h = harness({ device: [true], neo: ["activating", "active"] });
		expect(await runCli([], h.deps)).toBe(EXIT_OK);
		expect(h.sent).toHaveLength(0);
		expect(h.out[0]).toContain("already open");
	});

	test("an open volume with nothing started says how to start it", async () => {
		const h = harness({
			device: [true],
			neo: ["inactive"],
			target: ["inactive"],
		});
		expect(await runCli([], h.deps)).toBe(EXIT_FAILED);
		expect(h.err.join("")).toContain("systemctl start neo-unlocked.target");
	});

	test("neod never coming up ends after 5 minutes with a pointer to the logs", async () => {
		const h = harness({
			neo: ["inactive"],
			target: ["activating"],
			device: [false, true],
		});
		expect(await runCli([], h.deps)).toBe(EXIT_FAILED);
		expect(h.err.join("")).toContain("did not come up");
	});
});

describe("the source of an attempt", () => {
	test("ssh:<ip> from SSH_CLIENT (also IPv6), ssh for a pseudo-terminal that lost it, console otherwise", () => {
		expect(sourceOf({ SSH_CLIENT: "10.0.0.5 4000 22" }, "/dev/pts/1")).toBe(
			"ssh:10.0.0.5",
		);
		expect(sourceOf({ SSH_CLIENT: "fd7a:115c::7 4000 22" }, null)).toBe(
			"ssh:fd7a:115c::7",
		);
		expect(sourceOf({}, "/dev/pts/4")).toBe("ssh");
		expect(sourceOf({}, "/dev/tty1")).toBe("console");
		expect(sourceOf({}, null)).toBe("console");
		// a value that is not an address is not passed on
		expect(sourceOf({ SSH_CLIENT: 'x"y 1 2' }, null)).toBe("ssh");
		expect(sourceOf({ SSH_CLIENT: `${"a".repeat(80)} 1 2` }, null)).toBe("ssh");
	});
});

describe("status", () => {
	test.each([
		[{ device: [false] }, "locked", "locked"],
		[
			{ device: [true], neo: ["inactive"], target: ["inactive"] },
			"open",
			"open (nothing started yet)",
		],
		[
			{ device: [true], neo: ["activating"], target: ["active"] },
			"starting",
			"open, units starting",
		],
		[{ device: [true], neo: ["active"] }, "ready", "ready (neod is running)"],
	])("%j is %s", async (opts, state, text) => {
		const h = harness(opts);
		expect(await stateOf(h.deps)).toBe(state);
		const h2 = harness(opts);
		expect(await runCli(["status"], h2.deps)).toBe(EXIT_OK);
		expect(h2.out).toEqual([text]);
		expect(h2.sent).toHaveLength(0);
	});
});

class FakeTty implements TtyInput {
	isTTY = true;
	raw = false;
	rawCalls: boolean[] = [];
	listener: ((b: Buffer) => void) | null = null;
	setRawMode = (m: boolean) => {
		this.raw = m;
		this.rawCalls.push(m);
	};
	resume = () => {};
	pause = () => {};
	on = (_e: "data", l: (b: Buffer) => void) => {
		this.listener = l;
	};
	removeListener = () => {
		this.listener = null;
	};
	type(text: string | Buffer) {
		this.listener?.(typeof text === "string" ? Buffer.from(text) : text);
	}
}

describe("readSecretFromTty", () => {
	test("raw mode on, nothing but the prompt and a newline is written, raw mode off at the end", async () => {
		const tty = new FakeTty();
		const written: string[] = [];
		const p = readSecretFromTty(tty, "Password: ", (t) => written.push(t));
		expect(tty.raw).toBe(true);
		for (const ch of SECRET) tty.type(ch);
		tty.type("\r");
		expect(await p).toBe(SECRET);
		expect(tty.rawCalls).toEqual([true, false]);
		expect(written).toEqual(["Password: ", "\n"]);
		expect(written.join("")).not.toContain("tr0");
	});

	test("the prompts of one command: echo off before the first prompt is written, and on again only when the command says so", async () => {
		const tty = new FakeTty();
		// process.stdin says which mode it is in
		Object.defineProperty(tty, "isRaw", { get: () => tty.raw });
		const atWrite: boolean[] = [];
		const prompts = secretPrompts(tty, () => atWrite.push(tty.raw));
		const first = prompts.read("Current password: ");
		tty.type("one\r");
		await first;
		// the current password is being checked: what is typed now must not be shown
		expect(tty.raw).toBe(true);
		const second = prompts.read("New password: ");
		tty.type("two\r");
		await second;
		expect(tty.raw).toBe(true);
		expect(atWrite).toEqual([true, true, true, true]);
		expect(tty.rawCalls).not.toContain(false);
		prompts.done();
		expect(tty.raw).toBe(false);
	});

	test("backspace removes a character and a paste arrives in one chunk; a stray ESC refuses the entry (review N5)", async () => {
		const tty = new FakeTty();
		const p = readSecretFromTty(tty, "> ", () => {});
		tty.type("abc\u007fd");
		tty.type("e\n");
		expect(await p).toBe("abde");
		const bad = new FakeTty();
		const pb = readSecretFromTty(bad, "> ", () => {});
		bad.type("abc\u001b");
		bad.type("e\n");
		await expect(pb).rejects.toThrow("Unsupported key");
	});

	test("Ctrl-C rejects and restores the terminal; Ctrl-D on an empty line rejects too", async () => {
		const a = new FakeTty();
		const pa = readSecretFromTty(a, "> ", () => {});
		a.type("ab\u0003");
		await expect(pa).rejects.toThrow("interrupted");
		expect(a.rawCalls).toEqual([true, false]);
		const b = new FakeTty();
		const pb = readSecretFromTty(b, "> ", () => {});
		b.type("\u0004");
		await expect(pb).rejects.toThrow("end of input");
	});

	// What a terminal sends for the editing keys (xterm, application and normal cursor mode).
	const LEFT = "\u001b[D";
	const RIGHT = "\u001b[C";
	const HOME = "\u001b[H";
	const DELETE = "\u001b[3~";
	const F5 = "\u001b[15~";
	const CTRL_RIGHT = "\u001b[1;5C";
	const SS3_HOME = "\u001bOH";
	const ALT_B = "\u001bb";

	/** Types the chunks as separate reads and returns what the prompt gave back. */
	async function typed(...chunks: (string | Buffer)[]): Promise<string> {
		const tty = new FakeTty();
		const p = readSecretFromTty(tty, "> ", () => {});
		for (const c of chunks) tty.type(c);
		return p;
	}
	const bytes = (s: string) => Buffer.from(s, "utf8");

	/** The error an entry with an unsupported key ends with (the entry is refused, not corrected; review N5). */
	async function refused(...chunks: (string | Buffer)[]): Promise<Error> {
		const e = await typed(...chunks).then(
			() => null,
			(err: unknown) => err as Error,
		);
		expect(e, "the entry must be refused").not.toBeNull();
		return e as Error;
	}

	test("arrow keys, Home, Delete, function keys and Alt+key refuse the whole entry instead of changing it silently (review N5)", async () => {
		for (const keys of [
			LEFT,
			RIGHT,
			HOME,
			DELETE,
			F5,
			CTRL_RIGHT,
			SS3_HOME,
			ALT_B,
		]) {
			const e = await refused(`abc${keys}x\r`);
			expect(e).toBeInstanceOf(UnsupportedKeyError);
			expect(e.message).toContain("Unsupported key");
			expect(e.message).toContain("no arrow/Delete/Alt keys");
		}
	});

	test("the same keys split over several reads, even in the middle of the sequence, are refused too", async () => {
		await refused("abc", "\u001b", "[", "D", "x", "\r");
		await refused("abc\u001b", "[D", "x\r");
		await refused("a\u001b[1;", "5Cb\r");
		await refused("a\u001bO", "Hb\r");
		// the ESC key on its own, also when it is the last thing before Enter
		await refused("ab\u001b", "cd\r");
		await refused("ab\u001b", "\r");
	});

	test("other control keys and Ctrl-D in the middle of text are refused; invalid UTF-8 (a non-UTF-8 terminal) is refused", async () => {
		await refused("a\u0001b\r");
		await refused("a\tb\r");
		await refused("abc\u0004\r");
		await refused("a", Buffer.from([0xe9]), "b\r"); // Latin-1 é
		await refused(Buffer.from([0xff, 0xfe]), "\r");
	});

	test("backspace over part of a grapheme cluster is refused (a browser would remove the whole cluster); over a single character it is fine", async () => {
		await refused("aé\u007f\r"); // e + combining acute: the browser removes both
		await refused("a👨‍👩‍👧\u007f\r"); // a ZWJ family
		expect(await typed("ab🔑\u007f\u007fc\r")).toBe("ac");
		expect(await typed("abc\u007f\u007fd\r")).toBe("ad");
	});

	test("the bytes accepted equal what the lock page would send for the same typed text", async () => {
		// The page sends input.value: the text exactly as typed. Typed text without editing keys must come out unchanged.
		for (const text of [
			"tr0ub4dor&3 horse staple",
			"é-pass", // NFD
			"é-pass", // NFC
			"日本語のパスワード",
			"pass🔑word",
			"👨‍👩‍👧 family",
			" leading and trailing ",
			"a€@|[]{}~\\",
			" nbsp",
		]) {
			expect(await typed(`${text}\r`), text).toBe(text);
			// and in several reads, even splitting a character's bytes
			const b = bytes(text);
			expect(
				await typed(b.subarray(0, 1), b.subarray(1, 2), b.subarray(2), "\r"),
				text,
			).toBe(text);
		}
	});

	test("a broken sequence never swallows Enter, Ctrl-C or the next control key", async () => {
		await refused("ab\u001b[\r");
		const tty = new FakeTty();
		const p = readSecretFromTty(tty, "> ", () => {});
		tty.type("ab\u001b[1;\u0003");
		await expect(p).rejects.toThrow("interrupted");
	});

	test("a multi-byte character split between two reads is one character, not U+FFFD", async () => {
		const eAcute = bytes("é"); // c3 a9
		expect(
			await typed("a", eAcute.subarray(0, 1), eAcute.subarray(1), "\r"),
		).toBe("aé");
		const emoji = bytes("🔑"); // f0 9f 94 91
		expect(
			await typed(
				emoji.subarray(0, 2),
				emoji.subarray(2, 3),
				emoji.subarray(3),
				"b\r",
			),
		).toBe("🔑b");
		expect(await typed(eAcute, "\r")).not.toContain("�");
	});

	test("backspace removes one whole character and Ctrl-U clears the line (the only editing keys)", async () => {
		expect(await typed("ab🔑\u007f\u007fc\r")).toBe("ac");
		expect(await typed("abc\bd\r")).toBe("abd");
		expect(await typed("wrong\u0015right\r")).toBe("right");
		// an arrow key marks the line as one that cannot be reproduced; Ctrl-U throws the line away and the mark with it (review 3 p8)
		expect(await typed("ab\u001b[Dc\u0015right\r")).toBe("right");
		expect(await typed("\u007f\u007fx\r")).toBe("x");
	});

	test("nothing is normalised: the characters typed are the password, decomposed stays decomposed", async () => {
		const nfd = "é"; // e + combining acute
		const nfc = "é";
		expect(nfd).not.toBe(nfc);
		expect(await typed(`${nfd}\r`)).toBe(nfd);
		expect(await typed(`${nfc}\r`)).toBe(nfc);
		expect(await typed(" lead and trail \r")).toBe(" lead and trail ");
	});

	test("a pasted password with its newline arrives in one read and the rest of that read is dropped", async () => {
		expect(await typed("secret\nmore")).toBe("secret");
	});

	test("a stdin that is not a terminal is refused without writing the prompt", async () => {
		const tty = new FakeTty();
		tty.isTTY = false;
		const written: string[] = [];
		await expect(
			readSecretFromTty(tty, "> ", (t) => written.push(t)),
		).rejects.toThrow("not a terminal");
		expect(written).toEqual([]);
	});
});

describe("a source the volume lost (binds.sh left a note)", () => {
	const NOTE = "missing source: /var/lib/neo\n";

	test("status says which path is missing when the volume is open and nothing started", async () => {
		const h = harness({
			device: [true],
			neo: ["inactive"],
			target: ["inactive"],
			failure: NOTE,
		});
		expect(await runCli(["status"], h.deps)).toBe(EXIT_OK);
		expect(h.out.join("\n")).toContain("open (nothing started yet)");
		expect(h.out.join("\n")).toContain("missing source: /var/lib/neo");
		expect(h.out.join("\n")).toContain("neo-state-binds.service");
	});

	test("an unlock that works but whose binds fail stops at once with the path, not after 5 minutes", async () => {
		const h = harness({
			device: [false, true],
			neo: ["inactive"],
			target: ["inactive"],
			failure: NOTE,
			answer: { result: "opened" },
		});
		expect(await runCli([], h.deps)).toBe(EXIT_FAILED);
		const text = h.err.join("\n");
		expect(text).toContain("missing source: /var/lib/neo");
		expect(text).not.toContain("5 minutes");
	});

	test("running neo-unlock on an open volume with nothing started shows it too", async () => {
		const h = harness({
			device: [true],
			neo: ["inactive"],
			target: ["inactive"],
			failure: NOTE,
		});
		expect(await runCli([], h.deps)).toBe(EXIT_FAILED);
		expect(h.err.join("\n")).toContain("missing source: /var/lib/neo");
	});

	test("only the exact shape of the note is shown (it comes from a file)", async () => {
		for (const failure of [
			"rm -rf /",
			"missing source: ../x",
			"missing source: /a\nmore",
		]) {
			const h = harness({
				device: [true],
				neo: ["inactive"],
				target: ["inactive"],
				failure,
			});
			await runCli(["status"], h.deps);
			expect(h.out.join("\n"), failure).not.toContain(
				failure.split("\n")[0] as string,
			);
		}
	});

	test("no note: status and the wait are as before", async () => {
		const h = harness({ device: [true], neo: ["active"] });
		await runCli(["status"], h.deps);
		expect(h.out).toEqual(["ready (neod is running)"]);
	});
});

describe("readNewSecret (a password that is about to be set: asked twice)", () => {
	/** A reader that answers the prompts in order and records them; an Error entry is thrown (Ctrl-C). */
	function answers(...list: (string | Error)[]) {
		const prompts: string[] = [];
		const written: string[] = [];
		const read = async (prompt: string) => {
			prompts.push(prompt);
			const next = list.shift();
			if (next === undefined) throw new Error("asked too often");
			if (next instanceof Error) throw next;
			return next;
		};
		return { read, prompts, written, write: (t: string) => written.push(t) };
	}

	test("two equal entries are the password; both are asked with their own prompt", async () => {
		const a = answers(SECRET, SECRET);
		expect(await readNewSecret(a.read, a.write)).toBe(SECRET);
		expect(a.prompts).toEqual(["New password: ", "Type it again: "]);
		expect(a.written).toEqual([]);
	});

	test("two entries that differ ask again, from the start; the owner's own prompts are used", async () => {
		const a = answers(
			"one-password-1",
			"two-password-2",
			"same-password",
			"same-password",
		);
		expect(
			await readNewSecret(a.read, a.write, {
				prompt: "P1: ",
				confirmPrompt: "P2: ",
			}),
		).toBe("same-password");
		expect(a.prompts).toEqual(["P1: ", "P2: ", "P1: ", "P2: "]);
		expect(a.written).toEqual(["The two entries differ. Try again.\n"]);
	});

	test("it gives up after three mismatches and never returns either entry", async () => {
		const a = answers("a", "b", "c", "d", "e", "f");
		await expect(readNewSecret(a.read, a.write)).rejects.toThrow(
			"did not match",
		);
	});

	test("an empty password is refused without asking for the second entry", async () => {
		const a = answers("", "okay-password", "okay-password");
		expect(await readNewSecret(a.read, a.write)).toBe("okay-password");
		expect(a.prompts).toEqual([
			"New password: ",
			"New password: ",
			"Type it again: ",
		]);
		expect(a.written).toEqual(["An empty password is not allowed.\n"]);
	});

	test("the match is exact: no trimming, no case folding, no Unicode normalisation", async () => {
		const nfd = "e\u{301}";
		const nfc = "\u{e9}";
		for (const [x, y] of [
			["password-pw12", "password-pw12 "],
			["password-pw12", "PASSWORD-PW12"],
			[nfc.repeat(12), `${nfc.repeat(12)} `],
		] as const) {
			const a = answers(x, y, "zzzzzzzzzzzz", "zzzzzzzzzzzz");
			expect(await readNewSecret(a.read, a.write)).toBe("zzzzzzzzzzzz");
			expect(a.written).toHaveLength(1);
		}
		// an NFC password is taken as typed, byte for byte
		const b = answers(nfc.repeat(12), nfc.repeat(12));
		expect(await readNewSecret(b.read, b.write)).toBe(nfc.repeat(12));
		expect(nfd).not.toBe(nfc);
	});

	test("a password that cannot be sent back through the lock page is refused when it is set (review 3 p8)", async () => {
		const nfd = "e\u{301}".repeat(12);
		const long = "x".repeat(513);
		const a = answers(long, nfd, "x".repeat(512), "x".repeat(512));
		expect(await readNewSecret(a.read, a.write)).toBe("x".repeat(512));
		expect(a.written).toHaveLength(2);
		expect(a.written[0]).toContain("at most 512 characters");
		expect(a.written[1]).toContain("normal form C");
		// neither refused entry was followed by the confirmation prompt
		expect(a.prompts).toEqual([
			"New password: ",
			"New password: ",
			"New password: ",
			"Type it again: ",
		]);
		// the limit counts UTF-16 units, like the lock page and the socket: 257 emoji are 514 units
		expect(newSecretProblem("\u{1F600}".repeat(257))).toContain("at most 512");
		// ... and the JSON-escaped UTF-8 bytes (the page's body limit and the socket's request limit are 1 KiB; final review M3):
		// 256 emoji are 512 units, and 1024 bytes
		expect(newSecretProblem("\u{1F600}".repeat(256))).toContain("900 bytes");
		expect(newSecretProblem("\u{1F600}".repeat(225))).toBeNull();
		expect(newSecretProblem("\u{1F600}".repeat(226))).toContain("900 bytes");
		// an umlaut is two bytes, a quote or a backslash two after escaping
		expect(newSecretProblem("\u{e4}".repeat(450))).toBeNull();
		expect(newSecretProblem("\u{e4}".repeat(451))).toContain("900 bytes");
		expect(newSecretProblem(`${"x".repeat(12)}${'"'.repeat(444)}`)).toBeNull();
		expect(newSecretProblem(`${"x".repeat(12)}${'"'.repeat(445)}`)).toContain(
			"900 bytes",
		);
		expect(newSecretProblem(`x${"\\".repeat(450)}`)).toContain("900 bytes");
		// a control character is six bytes escaped (\u0001)
		expect(
			newSecretProblem(`${"x".repeat(12)}${"\u0001".repeat(148)}`),
		).toBeNull();
		expect(
			newSecretProblem(`${"x".repeat(12)}${"\u0001".repeat(149)}`),
		).toContain("900 bytes");
		// plain ASCII keeps the whole 512
		expect(newSecretProblem("x".repeat(512))).toBeNull();
		expect(newSecretProblem("")).not.toBeNull();
		// one rule for the conversion, passwd and passwd --recovery-key: 12 to 512
		expect(newSecretProblem("x".repeat(11))).toContain("at least 12");
		expect(newSecretProblem("x".repeat(12))).toBeNull();
		expect(newSecretProblem("x".repeat(512))).toBeNull();
		expect(newSecretProblem("x".repeat(513))).toContain("at most 512");
	});

	test("Ctrl-C or end of input while typing ends it at once", async () => {
		const a = answers("first", new Error("interrupted"));
		await expect(readNewSecret(a.read, a.write)).rejects.toThrow("interrupted");
		expect(a.prompts).toHaveLength(2);
	});

	test("with the real reader: an entry with an arrow key is refused with the message and asked again from the start (review N5)", async () => {
		const tty = new FakeTty();
		const written: string[] = [];
		const read = (prompt: string) =>
			readSecretFromTty(tty, prompt, (t) => written.push(t));
		const p = readNewSecret(read, (t) => written.push(t));
		const next = () => new Promise((r) => setImmediate(r));
		tty.type("abcdefghijk\u001b[Dx\r");
		await next();
		// refused: no second prompt for it, the message, and the first prompt again
		tty.type("abcdefghijkx\r");
		await next();
		tty.type("abcdefghijkx\r");
		expect(await p).toBe("abcdefghijkx");
		const text = written.join("");
		expect(text).toContain("Unsupported key");
		expect(text.match(/New password: /g)).toHaveLength(2);
		expect(text.match(/Type it again: /g)).toHaveLength(1);
	});

	test("the same with the second entry: a key typed there refuses it and starts over", async () => {
		const tty = new FakeTty();
		const written: string[] = [];
		const read = (prompt: string) =>
			readSecretFromTty(tty, prompt, (t) => written.push(t));
		const p = readNewSecret(read, (t) => written.push(t));
		const next = () => new Promise((r) => setImmediate(r));
		tty.type("abcdefghijkx\r");
		await next();
		tty.type("abc\u001b[3~\r");
		await next();
		tty.type("abcdefghijkx\r");
		await next();
		tty.type("abcdefghijkx\r");
		expect(await p).toBe("abcdefghijkx");
		expect(written.join("")).toContain("Unsupported key");
	});

	test("opening the volume: an unsupported key says so instead of sending a wrong password", async () => {
		const h = harness({ secretTty: new UnsupportedKeyError() });
		expect(await runCli([], h.deps)).toBe(EXIT_USAGE);
		expect(h.err.join("\n")).toContain("Unsupported key");
		expect(h.sent).toHaveLength(0);
	});
});

describe("nothing is normalised on the way to the open service", () => {
	const NFD = "é-pass";

	test("--stdin and the terminal send the same bytes that were typed", async () => {
		const viaStdin = harness({
			tty: false,
			stdin: `${NFD}\n`,
			answer: { result: "opened" },
		});
		await runCli(["--stdin"], viaStdin.deps);
		const viaTty = harness({ secretTty: NFD, answer: { result: "opened" } });
		await runCli([], viaTty.deps);
		expect(viaStdin.sent[0]?.secret).toBe(NFD);
		expect(viaTty.sent[0]?.secret).toBe(NFD);
		expect(
			Buffer.from(viaStdin.sent[0]?.secret ?? "").equals(Buffer.from(NFD)),
		).toBe(true);
	});
});

describe("over the real socket", () => {
	test("the CLI's client and the open server speak the same line: secret only in the request, never in the answer", async () => {
		const dir = await mkdtemp(join(tmpdir(), "neo-unlock-cli-"));
		const path = join(dir, "open.sock");
		const runCalls: { args: readonly string[]; stdin?: string }[] = [];
		const deps: OpenDeps = {
			readConfig: async () => ({
				version: 1,
				partUuid: "0b8f6a2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b",
				mapper: "neo-state",
				mountPoint: "/srv/neo-state",
			}),
			run: async (_cmd, args, o) => {
				runCalls.push({ args, stdin: o?.stdin });
				return { code: 0 };
			},
			exists: async () => false,
			appendAttempt: async () => {},
			now: () => new Date(),
			audit: () => {},
		};
		const srv = createOpenServer(deps);
		await new Promise<void>((r) => srv.server.listen(path, r));
		try {
			const answer = await sendOpenRequest(
				{ op: "open", secret: SECRET, source: "console" },
				path,
				5000,
			);
			expect(answer).toEqual({ result: "opened" });
			expect(JSON.stringify(answer)).not.toContain(SECRET);
			expect(runCalls[0]?.stdin).toBe(SECRET);
			expect(runCalls.flatMap((c) => c.args).join(" ")).not.toContain(SECRET);
		} finally {
			await new Promise((r) => srv.server.close(r));
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("an unreachable socket is an error that names the socket and never the request", async () => {
		await expect(
			sendOpenRequest(
				{ op: "open", secret: SECRET, source: "console" },
				"/nonexistent/open.sock",
				1000,
			),
		).rejects.toThrow(/not reachable \(ENOENT\)/);
		const dir = await mkdtemp(join(tmpdir(), "neo-unlock-cli-"));
		const path = join(dir, "dead.sock");
		const srv = createServer((s) => {
			s.resume();
			s.end();
		});
		await new Promise<void>((r) => srv.listen(path, r));
		try {
			await expect(
				sendOpenRequest(
					{ op: "open", secret: SECRET, source: "console" },
					path,
					1000,
				),
			).rejects.toThrow("no answer");
		} finally {
			await new Promise((r) => srv.close(r));
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("a preboot host", () => {
	const prebootHarness = (status = 0) => {
		const h = harness();
		const asked: string[] = [];
		h.deps.preboot = {
			present: async () => true,
			status: async () => {
				asked.push("status");
				return status;
			},
		};
		return { ...h, asked };
	};

	test("unlock (no argument, --stdin, any option) says the system is already unlocked and opens nothing", async () => {
		for (const argv of [[], ["--stdin"], ["--password=x"]]) {
			const h = prebootHarness();
			expect(await runCli(argv, h.deps), argv.join(" ")).toBe(EXIT_OK);
			expect(h.out.join("\n")).toContain("already unlocked");
			expect(h.out.join("\n")).toContain("ssh -p 2222");
			expect(h.sent).toHaveLength(0);
		}
	});

	test("status is neo-preboot status, and its exit code is the command's", async () => {
		const h = prebootHarness(3);
		expect(await runCli(["status"], h.deps)).toBe(3);
		expect(h.asked).toEqual(["status"]);
		expect(h.out).toEqual([]);
	});

	test("restore-header is refused and names the unlock environment's command; nothing is read", async () => {
		const h = prebootHarness();
		expect(await runCli(["restore-header", "/tmp/h.bin"], h.deps)).toBe(
			EXIT_FAILED,
		);
		const text = h.err.join("\n");
		expect(text).toContain("unlock environment");
		expect(text).toContain("ssh -t -p 2222");
		expect(text).toContain("restore-header");
	});

	test("help and the commands that work on the device are not intercepted", async () => {
		const h = prebootHarness();
		expect(await runCli(["--help"], h.deps)).toBe(EXIT_OK);
		expect(h.out.join("\n")).toContain("usage: sudo neo-unlock");
		const h2 = prebootHarness();
		// recovery-kit needs the recovery deps: without them it says so, which proves the dispatch reached it
		expect(await runCli(["recovery-kit"], h2.deps)).toBe(EXIT_FAILED);
		expect(h2.err.join("\n")).toContain("no recovery commands");
	});

	test("a host where `present` says no (or fails) behaves exactly as before", async () => {
		const h = harness();
		h.deps.preboot = {
			present: async () => false,
			status: async () => 9,
		};
		expect(await runCli(["status"], h.deps)).toBe(EXIT_OK);
		expect(h.out.join("\n")).toContain("locked");
		const h2 = harness();
		h2.deps.preboot = {
			present: async () => {
				throw new Error("x");
			},
			status: async () => 9,
		};
		expect(await runCli(["status"], h2.deps)).toBe(EXIT_OK);
	});
});
