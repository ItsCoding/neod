import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { NeoError, type ReleasePutDone } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { AgentHelper } from "./ops.js";
import {
	createReleaseHandlers,
	type ReleaseHandlers,
	type ReleaseOpsDeps,
} from "./release-ops.js";
import type { StreamStart } from "./session.js";

// The agent's release operations against a temporary folder and a fake helper: where the bytes go, what is checked on the way, and
// that the root check is the helper's (the agent starts nothing without it).

let dir = "";
let uploads = "";
let releases = "";
let statusFile = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-agent-release-"));
	uploads = join(dir, "updates");
	releases = join(dir, "releases");
	statusFile = join(dir, "status.json");
	mkdirSync(releases);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const BODY = Buffer.from("not a real tarball, but bytes".repeat(100));
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const MANIFEST = '{"format":"neo-release"}\n';
const SIGNATURE = "untrusted comment: signature\nRWQ=\n";
const putArgs = (over: Partial<{ sha256: string; bytes: number }> = {}) => ({
	sha256: sha(BODY),
	bytes: BODY.length,
	manifest: MANIFEST,
	signature: SIGNATURE,
	...over,
});

interface Call {
	op: string;
	args: unknown;
}
function fakeHelper(
	answers: Record<string, unknown | Error> = {},
): AgentHelper & { calls: Call[] } {
	const calls: Call[] = [];
	return {
		calls,
		async call(op, args) {
			calls.push({ op, args });
			const answer = answers[op];
			if (answer instanceof Error) throw answer;
			return answer;
		},
	};
}

function handlers(over: Partial<ReleaseOpsDeps> = {}): ReleaseHandlers {
	return createReleaseHandlers({
		uploadsDir: uploads,
		releasesDir: releases,
		statusFile,
		running: () => "0.1.0-old",
		diskFree: async () => 10 * 1024 * 1024 * 1024,
		...over,
	});
}

/** Runs a `release.put` with `chunks` as the bytes after the first line; returns the line the agent wrote afterwards. */
async function put(
	h: ReleaseHandlers,
	args: ReturnType<typeof putArgs>,
	chunks: Buffer[],
	signal = new AbortController().signal,
): Promise<{
	start: StreamStart;
	done: ReleasePutDone | null;
	input: Readable;
}> {
	const start = await h.put(args, { signal });
	expect(start.result).toEqual({ ready: true });
	const input = Readable.from(chunks);
	const output = new PassThrough();
	const lines: string[] = [];
	output.on("data", (c: Buffer) => lines.push(c.toString("utf8")));
	await start.run({ input, output, signal });
	const text = lines.join("");
	return {
		start,
		input,
		done: text === "" ? null : (JSON.parse(text.trim()) as ReleasePutDone),
	};
}

describe("release.put", () => {
	test("keeps the tarball, the manifest and the signature where the helper reads them, private to the service user", async () => {
		const r = await put(handlers(), putArgs(), [
			BODY.subarray(0, 100),
			BODY.subarray(100),
		]);
		expect(r.done).toEqual({ done: true });
		expect(readFileSync(join(uploads, "pending.tar.gz"))).toEqual(BODY);
		expect(readFileSync(join(uploads, "pending.manifest.json"), "utf8")).toBe(
			MANIFEST,
		);
		expect(
			readFileSync(join(uploads, "pending.manifest.json.minisig2"), "utf8"),
		).toBe(SIGNATURE);
		for (const name of [
			"pending.tar.gz",
			"pending.manifest.json",
			"pending.manifest.json.minisig2",
		])
			expect(statSync(join(uploads, name)).mode & 0o077, name).toBe(0);
		// no half-written file stays
		expect(existsSync(join(uploads, "pending.tar.gz.partial"))).toBe(false);
	});

	test("takes exactly the bytes it was told of and leaves the session's input open for box 1's next word", async () => {
		const extra = Buffer.from("more than was announced");
		const r = await put(handlers(), putArgs(), [Buffer.concat([BODY, extra])]);
		expect(r.done).toEqual({ done: true });
		expect(readFileSync(join(uploads, "pending.tar.gz"))).toEqual(BODY);
		// box 1 waits for the answer on this stream: reading must not have destroyed it
		expect(r.input.destroyed).toBe(false);
	});

	test("a wrong checksum is refused and leaves nothing for the helper to find", async () => {
		const r = await put(handlers(), putArgs({ sha256: "0".repeat(64) }), [
			BODY,
		]);
		expect(r.done).toEqual({
			failed: { code: "INVALID", message: "The release did not arrive intact" },
		});
		for (const name of [
			"pending.tar.gz",
			"pending.tar.gz.partial",
			"pending.manifest.json",
			"pending.manifest.json.minisig2",
		])
			expect(existsSync(join(uploads, name)), name).toBe(false);
	});

	test("bytes that stop early are refused", async () => {
		const r = await put(handlers(), putArgs(), [BODY.subarray(0, 50)]);
		expect(r.done).toEqual({
			failed: {
				code: "UNAVAILABLE",
				message: "The release did not arrive whole",
			},
		});
		expect(existsSync(join(uploads, "pending.tar.gz"))).toBe(false);
	});

	test("without room for it the box says so before it takes a byte", async () => {
		const h = handlers({ diskFree: async () => 1024 });
		await expect(
			h.put(putArgs(), { signal: new AbortController().signal }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "There is not enough free disk space for the release",
		});
		expect(existsSync(join(uploads, "pending.tar.gz.partial"))).toBe(false);
	});

	test("what an earlier send left is gone before a new one", async () => {
		mkdirSync(uploads, { recursive: true });
		writeFileSync(join(uploads, "pending.tar.gz"), "old");
		writeFileSync(join(uploads, "pending.manifest.json"), "old");
		writeFileSync(join(uploads, "pending.manifest.json.minisig2"), "old");
		const r = await put(handlers(), putArgs(), [BODY]);
		expect(r.done).toEqual({ done: true });
		expect(readFileSync(join(uploads, "pending.manifest.json"), "utf8")).toBe(
			MANIFEST,
		);
	});

	test("stops when the session ends and leaves no file behind", async () => {
		const controller = new AbortController();
		const h = handlers();
		const start = await h.put(putArgs(), { signal: controller.signal });
		// the first chunk comes, then box 1 goes away
		async function* gone() {
			yield BODY.subarray(0, 10);
			controller.abort();
			yield BODY.subarray(10, 20);
		}
		const output = new PassThrough();
		await start.run({
			input: Readable.from(gone()),
			output,
			signal: controller.signal,
		});
		expect(existsSync(join(uploads, "pending.tar.gz"))).toBe(false);
		expect(existsSync(join(uploads, "pending.tar.gz.partial"))).toBe(false);
	});
});

describe("release.apply", () => {
	const staged = {
		version: "0.1.0-new",
		arch: "amd64",
		migrations: 3,
		entries: 10,
		unpackedBytes: 100,
		channel: "release",
		keyId: "0123456789ABCDEF",
	};
	const leave = () => {
		mkdirSync(uploads, { recursive: true });
		for (const name of [
			"pending.tar.gz",
			"pending.manifest.json",
			"pending.manifest.json.minisig2",
		])
			writeFileSync(join(uploads, name), "x");
	};

	test("asks the root helper to check and stage, then to start the installer, and in that order only", async () => {
		leave();
		const helper = fakeHelper({
			"neo.update.stage": staged,
			"neo.update.apply": { runId: "0123456789abcdef" },
		});
		const result = await handlers({ helper }).apply(
			{},
			{ signal: new AbortController().signal },
		);
		expect(result).toEqual({ runId: "0123456789abcdef", version: "0.1.0-new" });
		expect(helper.calls).toEqual([
			{ op: "neo.update.stage", args: {} },
			{ op: "neo.update.apply", args: {} },
		]);
		// the helper has its own root copy: the files of the service user are of no use any more
		expect(existsSync(join(uploads, "pending.tar.gz"))).toBe(false);
	});

	test("a build the helper refuses (signature, version, room) starts nothing and says why", async () => {
		leave();
		const helper = fakeHelper({
			"neo.update.stage": new NeoError(
				"INVALID",
				"The signature does not match the manifest",
			),
		});
		await expect(
			handlers({ helper }).apply({}, { signal: new AbortController().signal }),
		).rejects.toMatchObject({
			code: "INVALID",
			message: "The signature does not match the manifest",
		});
		expect(helper.calls.map((c) => c.op)).toEqual(["neo.update.stage"]);
		expect(existsSync(join(uploads, "pending.tar.gz"))).toBe(false);
	});

	test("an installer that cannot be started is an error, not a started run", async () => {
		leave();
		const helper = fakeHelper({
			"neo.update.stage": staged,
			"neo.update.apply": new NeoError(
				"CONFLICT",
				"An update is already running",
			),
		});
		await expect(
			handlers({ helper }).apply({}, { signal: new AbortController().signal }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("an answer of the helper that is not a run is not passed on", async () => {
		leave();
		const helper = fakeHelper({
			"neo.update.stage": staged,
			"neo.update.apply": { runId: "../../etc" },
		});
		await expect(
			handlers({ helper }).apply({}, { signal: new AbortController().signal }),
		).rejects.toMatchObject({ code: "INTERNAL" });
	});

	test("without neo-helper nothing is installed", async () => {
		await expect(
			handlers().apply({}, { signal: new AbortController().signal }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});

describe("release.rollback", () => {
	test("asks the helper for a rollback to that release and for no database copy (a box has no database)", async () => {
		const helper = fakeHelper({
			"neo.update.rollback": { runId: "0123456789abcdef" },
		});
		const result = await handlers({ helper }).rollback(
			{ version: "0.1.0-old" },
			{ signal: new AbortController().signal },
		);
		expect(result).toEqual({ runId: "0123456789abcdef" });
		expect(helper.calls).toEqual([
			{
				op: "neo.update.rollback",
				args: { release: "0.1.0-old", restoreDatabase: false },
			},
		]);
	});

	test("a release that is not installed here is the helper's refusal, passed on", async () => {
		const helper = fakeHelper({
			"neo.update.rollback": new NeoError(
				"NOT_FOUND",
				"That release is not installed",
			),
		});
		await expect(
			handlers({ helper }).rollback(
				{ version: "9.9.9" },
				{ signal: new AbortController().signal },
			),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "That release is not installed",
		});
	});
});

describe("release.status", () => {
	test("lists the installed releases newest first, the release that runs, and the last run", async () => {
		for (const [name, when] of [
			["0.1.0-old", 1_700_000_000],
			["0.1.0-new", 1_800_000_000],
			[".0.1.0-copy", 1_900_000_000],
		] as const) {
			mkdirSync(join(releases, name));
			utimesSync(join(releases, name), when, when);
		}
		writeFileSync(join(releases, "stray-file"), "x");
		writeFileSync(
			statusFile,
			`${JSON.stringify({
				runId: "0123456789abcdef",
				kind: "update",
				state: "running",
				exitCode: null,
				version: "0.1.0-new",
				message: null,
				at: 1,
			})}\n`,
		);
		const status = await handlers().status();
		expect(status.release).toBe("0.1.0-old");
		expect(status.installed).toEqual(["0.1.0-new", "0.1.0-old"]);
		expect(status.run).toEqual({
			runId: "0123456789abcdef",
			kind: "update",
			state: "running",
			version: "0.1.0-new",
			message: null,
			reason: null,
		});
		expect(status.diskFreeBytes).toBeGreaterThan(0);
	});

	test("no run yet, or a status file that is not whole, is no run", async () => {
		expect((await handlers().status()).run).toBeNull();
		writeFileSync(statusFile, "{not json");
		expect((await handlers().status()).run).toBeNull();
		writeFileSync(statusFile, `{"runId":"x"}`);
		expect((await handlers().status()).run).toBeNull();
	});
});
