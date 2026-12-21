import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createMockTerminal } from "./mock/terminal.js";
import {
	driveScript,
	PASTE_SCRIPT,
	parsePasteAnswer,
	pasteArgs,
} from "./paste.js";

const NAME = "paste-20260101120000-0123456789abcdef.png";
const DAY = 24 * 60 * 60;

/** The scripts run under the system sh (bash in posix mode on a Mac) and under dash, which is what Debian's sh is. */
const SHELLS = ["/bin/sh", ...(existsSync("/bin/dash") ? ["/bin/dash"] : [])];
let shell = "/bin/sh";
let root = "";
let cache = "";
let base = "";
/** The folder of earlier versions: only swept now, never made. */
let oldBase = "";

const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
	PATH: process.env.PATH,
	HOME: join(root, "home"),
	XDG_CACHE_HOME: cache,
	...extra,
});

function run(
	args: string[],
	data: Buffer | null,
	extra: NodeJS.ProcessEnv = {},
	stream?: Readable,
) {
	const child = spawn(shell, ["-c", PASTE_SCRIPT, ...args], {
		stdio: ["pipe", "pipe", "pipe"],
		env: env(extra),
	});
	return driveScript(child, {
		stream: stream ?? Readable.from(data ? [data] : []),
	});
}

/** What is in the folder; none if the script was stopped before it made it. */
const listing = () => (existsSync(base) ? readdirSync(base) : []);

const store = (name: string, data: Buffer, extra: NodeJS.ProcessEnv = {}) =>
	run(pasteArgs("store", name, data.length), data, extra);

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-paste-"));
	mkdirSync(join(root, "home"));
	cache = join(root, "cache");
	mkdirSync(cache);
	base = join(root, "home", ".neo", "uploads");
	oldBase = join(cache, "neo", "paste");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe.each(SHELLS)("the paste script under %s", (name) => {
	beforeEach(() => {
		shell = name;
	});

	test("stores the file in a private folder: 0700 directory, 0600 file, the path it answers with", async () => {
		const data = Buffer.from("hello\n");
		const { path } = await store(NAME, data);
		expect(path).toBe(join(base, NAME));
		expect(readFileSync(path)).toEqual(data);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(base).mode & 0o777).toBe(0o700);
		expect(readdirSync(base)).toEqual([NAME]);
	});

	test("the folder is ~/.neo/uploads whatever XDG_CACHE_HOME says, and ~/.neo is private too", async () => {
		const home = join(root, "home");
		const first = await store(NAME, Buffer.from("a"), {
			XDG_CACHE_HOME: undefined,
		});
		expect(first.path).toBe(join(home, ".neo", "uploads", NAME));
		const second = await store(
			"paste-20260101120000-ffffffffffffffff.png",
			Buffer.from("b"),
			{ XDG_CACHE_HOME: "relative/dir" },
		);
		expect(second.path).toBe(
			join(
				home,
				".neo",
				"uploads",
				"paste-20260101120000-ffffffffffffffff.png",
			),
		);
		expect(statSync(join(home, ".neo")).mode & 0o777).toBe(0o700);
		expect(existsSync(join(home, ".cache"))).toBe(false);
		expect(existsSync(oldBase)).toBe(false);
	});

	test("a user without a home directory is refused", async () => {
		await expect(
			store(NAME, Buffer.from("x"), { HOME: undefined }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			store(NAME, Buffer.from("x"), { HOME: "relative" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("refuses ~/.neo when it is a symlink, and writes nothing through it", async () => {
		const elsewhere = join(root, "elsewhere");
		mkdirSync(elsewhere);
		symlinkSync(elsewhere, join(root, "home", ".neo"));
		await expect(store(NAME, Buffer.from("x"))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(readdirSync(elsewhere)).toEqual([]);
	});

	test("handles bytes that are not text, and an empty file", async () => {
		const data = Buffer.from([0, 1, 2, 0xff, 0xfe, 0x0a, 0x0d, 0x1b]);
		const { path } = await store(NAME, data);
		expect(readFileSync(path)).toEqual(data);
		const empty = await store(
			"paste-20260101120000-eeeeeeeeeeeeeeee.bin",
			Buffer.alloc(0),
		);
		expect(statSync(empty.path).size).toBe(0);
	});

	test("never overwrites: an existing file of that name is a conflict and stays as it was", async () => {
		mkdirSync(base, { recursive: true, mode: 0o700 });
		writeFileSync(join(base, NAME), "mine");
		await expect(store(NAME, Buffer.from("other"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(readFileSync(join(base, NAME), "utf8")).toBe("mine");
		expect(readdirSync(base)).toEqual([NAME]);
	});

	test("an existing .part file (or a symlink in its place) is not written through", async () => {
		mkdirSync(base, { recursive: true, mode: 0o700 });
		const victim = join(root, "victim");
		writeFileSync(victim, "keep");
		symlinkSync(victim, join(base, `${NAME}.part`));
		await expect(store(NAME, Buffer.from("x"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(readFileSync(victim, "utf8")).toBe("keep");
		// A dangling symlink is not followed either (O_EXCL).
		const missing = join(root, "not-there");
		const other = "paste-20260101120000-aaaaaaaaaaaaaaaa.png";
		symlinkSync(missing, join(base, `${other}.part`));
		await expect(store(other, Buffer.from("x"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(existsSync(missing)).toBe(false);
	});

	test("refuses a folder that is a symlink", async () => {
		mkdirSync(join(root, "home", ".neo"));
		const elsewhere = join(root, "elsewhere");
		mkdirSync(elsewhere);
		symlinkSync(elsewhere, base);
		await expect(store(NAME, Buffer.from("x"))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(readdirSync(elsewhere)).toEqual([]);
	});

	test("refuses a folder that belongs to another user", async () => {
		// `id -u` says somebody else is running the script, so the folder the test made counts as foreign.
		const shim = join(root, "shim");
		mkdirSync(shim);
		writeFileSync(join(shim, "id"), "#!/bin/sh\necho 4242\n", { mode: 0o755 });
		mkdirSync(base, { recursive: true, mode: 0o700 });
		await expect(
			store(NAME, Buffer.from("x"), { PATH: `${shim}:${process.env.PATH}` }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(readdirSync(base)).toEqual([]);
	});

	test("puts a loose folder mode right (the user owns it)", async () => {
		mkdirSync(base, { recursive: true });
		chmodSync(base, 0o777);
		await store(NAME, Buffer.from("x"));
		expect(statSync(base).mode & 0o777).toBe(0o700);
	});

	test.each([
		"../../x",
		"/etc/passwd",
		"paste-x/../../y",
		"paste-a b.png",
		"paste-$(id).png",
		"paste-`id`.png",
		"paste-;rm.png",
		"paste-‮gnp.exe",
		"paste-é.png",
		"-paste-x.png",
		"evil.png",
		"",
		`paste-${"a".repeat(200)}.png`,
		"paste-x\nOK /etc/passwd",
	])("refuses the hostile name %j", async (name) => {
		await expect(
			run(pasteArgs("store", name, 1), Buffer.from("x")),
		).rejects.toMatchObject({ code: "INVALID" });
		const folder = existsSync(base) ? readdirSync(base) : [];
		expect(folder).toEqual([]);
		expect(existsSync(join(root, "x"))).toBe(false);
	});

	test.each(["", "-1", "1e3", "12 3", "abc", "9999999999999999"])(
		"refuses the size %j",
		async (size) => {
			await expect(
				run(["neo-paste", "store", NAME, size], Buffer.from("x")),
			).rejects.toMatchObject({ code: "INVALID" });
		},
	);

	test("a file that arrives short is removed and reported", async () => {
		await expect(
			run(pasteArgs("store", NAME, 100), Buffer.from("only a few bytes")),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(readdirSync(base)).toEqual([]);
	});

	test("takes exactly the declared size, no more", async () => {
		const { path } = await run(
			pasteArgs("store", NAME, 4),
			Buffer.from("abcdefgh"),
		);
		expect(readFileSync(path, "utf8")).toBe("abcd");
	});

	test("a broken input stream kills the script and leaves no partial file", async () => {
		let sent = false;
		const broken = new Readable({
			read() {
				if (sent) return;
				sent = true;
				this.push(Buffer.from("partial"));
				setTimeout(() => this.destroy(new Error("client left")), 20);
			},
		});
		await expect(
			run(pasteArgs("store", NAME, 1000), null, {}, broken),
		).rejects.toThrow("client left");
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(listing()).toEqual([]);
	});

	test("a stream that closes without ending is an interrupted upload", async () => {
		let sent = false;
		const cut = new Readable({
			read() {
				if (sent) return;
				sent = true;
				this.push(Buffer.from("partial"));
				setImmediate(() => this.destroy());
			},
		});
		await expect(
			run(pasteArgs("store", NAME, 1000), null, {}, cut),
		).rejects.toMatchObject({ message: "The upload was interrupted" });
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(listing()).toEqual([]);
	});

	test("an aborted signal stops the script", async () => {
		const abort = new AbortController();
		const never = new Readable({ read() {} });
		const child = spawn(
			shell,
			["-c", PASTE_SCRIPT, ...pasteArgs("store", NAME, 10)],
			{
				stdio: ["pipe", "pipe", "pipe"],
				env: env(),
			},
		);
		const done = driveScript(child, { stream: never, signal: abort.signal });
		setTimeout(() => abort.abort(), 30);
		await expect(done).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(listing()).toEqual([]);
	});

	describe("cleanup", () => {
		const age = (path: string, seconds: number) => {
			const then = Date.now() / 1000 - seconds;
			utimesSync(path, then, then);
		};

		test("deletes our paste-* regular files older than a day and nothing else", async () => {
			mkdirSync(base, { recursive: true, mode: 0o700 });
			const outside = join(root, "outside");
			writeFileSync(outside, "precious");
			age(outside, 5 * DAY);

			const oldPaste = join(base, "paste-20250101000000-1111111111111111.png");
			const freshPaste = join(
				base,
				"paste-20260101000000-2222222222222222.png",
			);
			const oldPart = join(
				base,
				"paste-20250101000000-3333333333333333.png.part",
			);
			const notOurs = join(base, "notes.txt");
			const oldDir = join(base, "paste-dir");
			const link = join(base, "paste-link.png");
			writeFileSync(oldPaste, "x");
			writeFileSync(freshPaste, "x");
			writeFileSync(oldPart, "x");
			writeFileSync(notOurs, "x");
			mkdirSync(oldDir);
			writeFileSync(join(oldDir, "paste-inside.png"), "x");
			symlinkSync(outside, link);
			for (const path of [
				oldPaste,
				oldPart,
				notOurs,
				oldDir,
				join(oldDir, "paste-inside.png"),
			]) {
				age(path, 3 * DAY);
			}

			await store(NAME, Buffer.from("new"));

			expect(existsSync(oldPaste)).toBe(false);
			expect(existsSync(oldPart)).toBe(false);
			expect(existsSync(freshPaste)).toBe(true);
			expect(existsSync(notOurs)).toBe(true);
			expect(existsSync(join(oldDir, "paste-inside.png"))).toBe(true);
			expect(lstatSync(link).isSymbolicLink()).toBe(true);
			expect(readFileSync(outside, "utf8")).toBe("precious");
		});

		test("also clears our old paste-* files in ~/.cache/neo/paste once they are a day old, and leaves the rest of that folder", async () => {
			mkdirSync(oldBase, { recursive: true });
			const oldPaste = join(
				oldBase,
				"paste-20250101000000-1111111111111111.png",
			);
			const freshPaste = join(
				oldBase,
				"paste-20260101000000-2222222222222222.png",
			);
			const notOurs = join(oldBase, "notes.txt");
			writeFileSync(oldPaste, "x");
			writeFileSync(freshPaste, "x");
			writeFileSync(notOurs, "x");
			for (const path of [oldPaste, notOurs]) age(path, 3 * DAY);

			await store(NAME, Buffer.from("new"));

			expect(existsSync(oldPaste)).toBe(false);
			expect(existsSync(freshPaste)).toBe(true);
			expect(existsSync(notOurs)).toBe(true);
			expect(existsSync(oldBase)).toBe(true);
		});

		test("does not enter the old folder when it is a symlink", async () => {
			const elsewhere = join(root, "elsewhere");
			mkdirSync(elsewhere);
			const victim = join(
				elsewhere,
				"paste-20250101000000-1111111111111111.png",
			);
			writeFileSync(victim, "keep");
			age(victim, 3 * DAY);
			mkdirSync(join(cache, "neo"), { recursive: true });
			symlinkSync(elsewhere, oldBase);

			await store(NAME, Buffer.from("new"));

			expect(readFileSync(victim, "utf8")).toBe("keep");
		});

		test("sweep does the same without storing anything", async () => {
			mkdirSync(base, { recursive: true, mode: 0o700 });
			const old = join(base, "paste-20250101000000-1111111111111111.png");
			writeFileSync(old, "x");
			age(old, 2 * DAY);
			const answer = await run(pasteArgs("sweep"), null);
			expect(answer.path).toBe(base);
			expect(readdirSync(base)).toEqual([]);
		});

		test("remove deletes one paste file and its .part, and refuses other names", async () => {
			mkdirSync(base, { recursive: true, mode: 0o700 });
			const keep = join(base, "notes.txt");
			writeFileSync(keep, "x");
			writeFileSync(join(base, NAME), "x");
			writeFileSync(join(base, `${NAME}.part`), "x");
			await run(pasteArgs("remove", NAME), null);
			expect(readdirSync(base)).toEqual(["notes.txt"]);
			await expect(
				run(pasteArgs("remove", "notes.txt"), null),
			).rejects.toMatchObject({ code: "INVALID" });
			await expect(
				run(pasteArgs("remove", "../../etc/passwd"), null),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(existsSync(keep)).toBe(true);
		});
	});
});

describe("parsePasteAnswer", () => {
	test("takes the OK line and ignores noise around it", () => {
		expect(
			parsePasteAnswer("Welcome!\nOK /home/a/.cache/neo/paste/x.png\n"),
		).toEqual({
			path: "/home/a/.cache/neo/paste/x.png",
		});
	});
	test("an ERR line becomes a NeoError with the script's words", () => {
		expect(() =>
			parsePasteAnswer("ERR FOREIGN /x belongs to another user\n"),
		).toThrow("belongs to another user");
	});
	test("no answer is unavailable, with the first line of stderr", () => {
		expect(() => parsePasteAnswer("", "sh: head: not found\nmore")).toThrow(
			"sh: head: not found",
		);
	});
	test("a relative path or one with a control character is no answer", () => {
		expect(() => parsePasteAnswer("OK relative/path\n")).toThrow();
		expect(() => parsePasteAnswer("OK /a\u0007b\n")).toThrow();
	});
});

describe("the mock terminal's paste methods", () => {
	test("run the same script on this machine", async () => {
		const term = createMockTerminal(Date.now, { env: env() });
		const stored = await term.storePaste?.({
			name: NAME,
			size: 3,
			stream: Readable.from([Buffer.from("abc")]),
		});
		expect(stored?.path).toBe(join(base, NAME));
		await term.removePaste?.(undefined, NAME);
		expect(readdirSync(base)).toEqual([]);
		await term.sweepPaste?.();
	});
});

describe("the mock terminal's spawnRemote", () => {
	test("runs the command on this machine, words as given, and reports its exit", async () => {
		const term = createMockTerminal(Date.now, { env: env() });
		const proc = await term.spawnRemote?.({
			target: "any-vm",
			command: ["cat"],
		});
		if (!proc) throw new Error("spawnRemote expected");
		const chunks: Buffer[] = [];
		proc.stdout.on("data", (c: Buffer) => chunks.push(c));
		proc.stdin.end("it's; $(id)");
		expect(await proc.exited).toMatchObject({ code: 0, stderr: "" });
		expect(Buffer.concat(chunks).toString()).toBe("it's; $(id)");
	});

	test("a command that is not there exits 127 instead of throwing, and kill stops a running one", async () => {
		const term = createMockTerminal(Date.now, { env: env() });
		const missing = await term.spawnRemote?.({
			target: "any-vm",
			command: ["/no/such/command"],
		});
		expect((await missing?.exited)?.code).toBe(127);
		const sleeper = await term.spawnRemote?.({
			target: "any-vm",
			command: ["sleep", "30"],
		});
		sleeper?.kill();
		expect((await sleeper?.exited)?.code).toBeNull();
	});
});
