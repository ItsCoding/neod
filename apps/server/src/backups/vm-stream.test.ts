import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { StreamSetup } from "./browse/stream.js";
import { FakeRestic, IMAGE } from "./docker/mock-restic.js";
import {
	COUNTED_INPUT,
	INSPECT_BYTES,
	stdinBackupArgs,
	streamDiskFromRestic,
	streamDiskToRestic,
} from "./vm-stream.js";

const PASSWORD = "s".repeat(43);
const MIB = 2 ** 20;
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const bytesOf = (n: number, seed = 7) => {
	const out = Buffer.alloc(n);
	for (let i = 0; i < n; i++) out[i] = (i * 31 + seed) & 0xff;
	return out;
};

let dir = "";
let restic: FakeRestic;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-vm-stream-"));
	restic = new FakeRestic(() => 1_800_000_000_000);
	restic.repo = { password: PASSWORD, snapshots: [] };
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const setup = (): StreamSetup => ({
	docker: { runOnceStream: restic.runOnceStream },
	image: IMAGE,
	repoDir: join(dir, "repo"),
	cacheDir: join(dir, "cache"),
	scratchDir: dir,
	password: PASSWORD,
	jobId: "abcdefghijkl",
});

interface FakeSource {
	bytes: number;
	stream: PassThrough;
	readonly killed: boolean;
}

/**
 * What `readVolume` gives: pieces of `data`, then the end. `mode`: `ok` ends after the last byte, `fail` writes `failAt` bytes and
 * breaks, `hang` writes `failAt` bytes and then neither ends nor fails (until it is destroyed). `bytes` is what it says it carries.
 */
function source(
	data: Buffer,
	mode: "ok" | "fail" | "hang" = "ok",
	failAt = 0,
	bytes = data.length,
): FakeSource {
	const stream = new PassThrough();
	stream.on("error", () => {});
	const limit = mode === "ok" ? data.length : failAt;
	void (async () => {
		for (let at = 0; at < limit && !stream.destroyed; at += 65_536) {
			const piece = data.subarray(at, Math.min(at + 65_536, limit));
			if (!stream.write(piece))
				await new Promise((r) => {
					stream.once("drain", r);
					stream.once("close", r);
				});
		}
		if (stream.destroyed || mode === "hang") return;
		if (mode === "ok") stream.end();
		else stream.destroy(new Error("cannot receive data from volume x"));
	})();
	return {
		bytes,
		stream,
		get killed() {
			return stream.destroyed;
		},
	};
}

const base = (over: Partial<Parameters<typeof streamDiskToRestic>[0]> = {}) =>
	({
		setup: setup(),
		filename: "vda.qcow2",
		tags: [
			"vm:6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61",
			"backup:abc",
			"part:disk",
			"disk:vda",
		],
		signal: new AbortController().signal,
		...over,
	}) as Parameters<typeof streamDiskToRestic>[0];

describe("streamDiskToRestic", () => {
	test("3 MiB become one snapshot whose dump gives the same bytes, with the right hash, count, tags and argv", async () => {
		const data = bytesOf(3 * MIB);
		const out = await streamDiskToRestic(base({ source: source(data) }));
		expect(out.bytes).toBe(data.length);
		expect(out.sha256).toBe(sha(data));
		expect(out.snapshotId).toMatch(/^[0-9a-f]{64}$/);
		const snapshot = restic.repo?.snapshots.find(
			(s) => s.id === out.snapshotId,
		);
		expect(snapshot?.tags).toEqual([
			"neo",
			"vm:6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61",
			"backup:abc",
			"part:disk",
			"disk:vda",
		]);
		expect(snapshot?.files?.get("/vda.qcow2")?.equals(data)).toBe(true);
		const call = restic.calledWith("backup")[0];
		expect(call?.args).toEqual(
			expect.arrayContaining(["--stdin-filename", "vda.qcow2"]),
		);
		// restic reads through a command that counts: it saves nothing of an input of another length, whatever becomes of neod
		expect(call?.args).not.toContain("--stdin");
		expect(call?.args.slice(call.args.indexOf("--stdin-from-command"))).toEqual(
			[
				"--stdin-from-command",
				"--",
				"sh",
				"-c",
				COUNTED_INPUT,
				"sh",
				String(data.length),
			],
		);
		expect(restic.streams[0]?.entrypoint).toBe("sh");
		expect(restic.streams[0]?.args.slice(0, 3)).toEqual([
			"-c",
			'exec 3<&0; exec restic "$@"',
			"restic",
		]);
		expect(call?.args).toContain("--retry-lock");
		expect(call?.args).not.toContain("--no-lock");
		expect(restic.streams[0]?.stdin).toBe(true);
		// the repository is writable for a backup
		expect(call?.spec.mounts.find((m) => m.target === "/repo")?.readOnly).toBe(
			false,
		);
		// the password reached restic through its env file only
		expect(call?.password).toBe(PASSWORD);
		expect(
			JSON.stringify(restic.calls.map((c) => [c.args, c.spec.args])),
		).not.toContain(PASSWORD);
		// the bytes dump back
		const back: Buffer[] = [];
		const dumped = await streamDiskFromRestic({
			setup: setup(),
			snapshotId: out.snapshotId,
			filename: "vda.qcow2",
			sink: new Writable({
				write(chunk, _e, cb) {
					back.push(chunk);
					cb();
				},
			}),
			signal: new AbortController().signal,
		});
		expect(Buffer.concat(back).equals(data)).toBe(true);
		expect(dumped).toEqual({ sha256: sha(data), bytes: data.length });
	});

	// what stands between a neod that dies mid-run and a truncated part: the command in the container. Run here by a real shell.
	test("the counting command exits 0 only when its input is exactly the size, and passes the bytes on", () => {
		const data = bytesOf(MIB);
		// through `cat`: restic gives the command a pipe, and Node would give a socket, which Linux cannot open again as /dev/fd/4
		const run = (input: Buffer, size: number) =>
			spawnSync(
				"bash",
				[
					"-c",
					'set -o pipefail; exec 3<&0; sh -c "$1" sh "$2" | cat',
					"bash",
					COUNTED_INPUT,
					String(size),
				],
				{ input, maxBuffer: 8 * MIB },
			);
		const whole = run(data, data.length);
		expect(whole.status).toBe(0);
		expect(whole.stdout.equals(data)).toBe(true);
		expect(run(data.subarray(0, MIB - 1), data.length).status).not.toBe(0);
		expect(run(Buffer.alloc(0), data.length).status).not.toBe(0);
		expect(run(data, data.length - 1).status).not.toBe(0);
		expect(stdinBackupArgs(5, "vda.qcow2", []).at(-1)).toBe("5");
	});

	test("a source that fails after 1 MiB rejects with its message; restic is killed with no end of input and no snapshot", async () => {
		const data = bytesOf(3 * MIB);
		const src = source(data, "fail", MIB);
		await expect(streamDiskToRestic(base({ source: src }))).rejects.toThrow(
			"cannot receive data from volume x",
		);
		expect(restic.stdinBackups).toHaveLength(1);
		expect(restic.stdinBackups[0]).toMatchObject({ eof: false, killed: true });
		expect(restic.repo?.snapshots).toEqual([]);
		expect(restic.streamKills).toBe(1);
	});

	test("a source that ends cleanly but short: 'read short', restic killed, no snapshot", async () => {
		const data = bytesOf(2 * MIB);
		const src = source(data, "ok", 0, data.length + 1);
		await expect(streamDiskToRestic(base({ source: src }))).rejects.toThrow(
			`The disk vda.qcow2 was read short (${data.length} of ${data.length + 1} bytes); nothing was kept`,
		);
		expect(restic.stdinBackups[0]).toMatchObject({ eof: false, killed: true });
		expect(restic.repo?.snapshots).toEqual([]);
		expect(src.killed).toBe(true);
	});

	test("more bytes than expected is refused too", async () => {
		const data = bytesOf(MIB);
		await expect(
			streamDiskToRestic(
				base({ source: source(data, "ok", 0, data.length - 1) }),
			),
		).rejects.toThrow(/delivered .* nothing was kept/);
		expect(restic.repo?.snapshots).toEqual([]);
	});

	test("abort mid-stream: both are killed, the abort's reason is the error, no snapshot", async () => {
		const data = bytesOf(3 * MIB);
		const src = source(data, "hang", MIB);
		const controller = new AbortController();
		const result = streamDiskToRestic(
			base({
				source: src,
				signal: controller.signal,
			}),
		);
		result.catch(() => {});
		await new Promise((r) => setTimeout(r, 100));
		controller.abort(new Error("The machine wrote too much"));
		await expect(result).rejects.toThrow("The machine wrote too much");
		expect(src.killed).toBe(true);
		expect(restic.stdinBackups[0]).toMatchObject({ eof: false, killed: true });
		expect(restic.repo?.snapshots).toEqual([]);
	});

	test("an abort that came before anything started stops the source and starts no restic", async () => {
		const src = source(bytesOf(MIB));
		const controller = new AbortController();
		controller.abort();
		await expect(
			streamDiskToRestic(base({ source: src, signal: controller.signal })),
		).rejects.toBeInstanceOf(Error);
		expect(src.killed).toBe(true);
		expect(restic.calls).toEqual([]);
	});

	test("restic exiting 1 (repository locked) rejects with restic's line and the source is killed", async () => {
		restic.fail.backup =
			"unable to create lock in backend: repository is already locked exclusively by PID 12";
		const data = bytesOf(3 * MIB);
		const src = source(data, "hang", MIB);
		await expect(streamDiskToRestic(base({ source: src }))).rejects.toThrow(
			/repository is already locked/,
		);
		expect(src.killed).toBe(true);
		expect(restic.repo?.snapshots).toEqual([]);
	});

	test("a wrong password never shows in the error", async () => {
		const wrong = {
			...base({ source: source(bytesOf(MIB)) }),
		};
		wrong.setup = { ...wrong.setup, password: "w".repeat(43) };
		const error = await streamDiskToRestic(wrong).catch((e: Error) => e);
		expect((error as Error).message).toBe(
			"The repository password does not open this repository",
		);
		expect(JSON.stringify(error)).not.toContain("w".repeat(43));
	});

	test.each([
		"../x",
		"vda.raw",
		"vda.qcow2;x",
		"vda.qcow2\n",
		"",
		"a/vda.qcow2",
	])(
		"the file name %j is INVALID, the source is stopped, restic never starts",
		async (filename) => {
			const src = source(bytesOf(MIB));
			await expect(
				streamDiskToRestic(base({ source: src, filename })),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(src.killed).toBe(true);
			expect(restic.calls).toEqual([]);
		},
	);

	test("a tag with a comma or a space is INVALID", async () => {
		for (const tag of ["a,b", "a b", "--stdin", ""]) {
			await expect(
				streamDiskToRestic(
					base({
						source: source(bytesOf(MIB)),
						tags: [tag],
					}),
				),
			).rejects.toMatchObject({ code: "INVALID" });
		}
		expect(restic.calls).toEqual([]);
	});

	test("progress is reported and ends at the full count", async () => {
		const data = bytesOf(2 * MIB);
		const seen: number[] = [];
		await streamDiskToRestic(
			base({
				source: source(data),
				onBytes: (b) => seen.push(b),
			}),
		);
		expect(seen.at(-1)).toBe(data.length);
	});
});

describe("streamDiskFromRestic", () => {
	async function stored(data: Buffer) {
		const out = await streamDiskToRestic(base({ source: source(data) }));
		return out.snapshotId;
	}
	const collect = () => {
		const chunks: Buffer[] = [];
		const sink = new Writable({
			write(chunk, _e, cb) {
				chunks.push(chunk);
				cb();
			},
		});
		return { sink, size: () => chunks.reduce((n, c) => n + c.length, 0) };
	};

	test("inspect gets exactly the first 2 MiB before the sink gets anything", async () => {
		const data = bytesOf(5 * MIB);
		const snapshotId = await stored(data);
		const out = collect();
		let seen: Buffer | null = null;
		let sinkAtInspect = -1;
		const result = await streamDiskFromRestic({
			setup: setup(),
			snapshotId,
			filename: "vda.qcow2",
			sink: out.sink,
			signal: new AbortController().signal,
			inspect: (head) => {
				seen = head;
				sinkAtInspect = out.size();
			},
		});
		expect(sinkAtInspect).toBe(0);
		expect((seen as unknown as Buffer).length).toBe(INSPECT_BYTES);
		expect(
			(seen as unknown as Buffer).equals(data.subarray(0, INSPECT_BYTES)),
		).toBe(true);
		expect(out.size()).toBe(data.length);
		expect(result).toEqual({ sha256: sha(data), bytes: data.length });
	});

	test("a disk shorter than 2 MiB is inspected whole, before the sink", async () => {
		const data = bytesOf(MIB / 2);
		const snapshotId = await stored(data);
		const out = collect();
		let sinkAtInspect = -1;
		let length = -1;
		await streamDiskFromRestic({
			setup: setup(),
			snapshotId,
			filename: "vda.qcow2",
			sink: out.sink,
			signal: new AbortController().signal,
			inspect: (head) => {
				length = head.length;
				sinkAtInspect = out.size();
			},
		});
		expect(length).toBe(data.length);
		expect(sinkAtInspect).toBe(0);
		expect(out.size()).toBe(data.length);
	});

	test("a throwing inspect kills the dump, the sink got nothing, and the error propagates", async () => {
		const snapshotId = await stored(bytesOf(5 * MIB));
		const out = collect();
		await expect(
			streamDiskFromRestic({
				setup: setup(),
				snapshotId,
				filename: "vda.qcow2",
				sink: out.sink,
				signal: new AbortController().signal,
				inspect: () => {
					throw new Error("it needs a backing file");
				},
			}),
		).rejects.toThrow("it needs a backing file");
		expect(out.size()).toBe(0);
		expect(out.sink.writableEnded).toBe(false);
	});

	test("a sink that breaks while the dump is read fails the call instead of waiting for it", async () => {
		const snapshotId = await stored(bytesOf(5 * MIB));
		// takes everything at once, and is destroyed without a word after the first piece
		const sink: PassThrough = new PassThrough({ highWaterMark: 64 * MIB });
		let seen = 0;
		const write = sink.write.bind(sink);
		sink.write = ((chunk: Buffer) => {
			const room = write(chunk);
			if (seen++ === 0) sink.destroy();
			return room;
		}) as typeof sink.write;
		await expect(
			streamDiskFromRestic({
				setup: setup(),
				snapshotId,
				filename: "vda.qcow2",
				sink,
				signal: new AbortController().signal,
			}),
		).rejects.toThrow("The disk transfer was stopped");
	});

	test("without a sink the bytes are only hashed", async () => {
		const data = bytesOf(3 * MIB);
		const snapshotId = await stored(data);
		expect(
			await streamDiskFromRestic({
				setup: setup(),
				snapshotId,
				filename: "vda.qcow2",
				signal: new AbortController().signal,
			}),
		).toEqual({ sha256: sha(data), bytes: data.length });
	});

	test("a snapshot that does not exist fails and the sink is not ended", async () => {
		const out = collect();
		await expect(
			streamDiskFromRestic({
				setup: setup(),
				snapshotId: "ab".repeat(32),
				filename: "vda.qcow2",
				sink: out.sink,
				signal: new AbortController().signal,
			}),
		).rejects.toBeInstanceOf(Error);
		expect(out.sink.writableEnded).toBe(false);
	});

	test.each(["../x", "vda.raw", "vda.qcow2;x"])(
		"the file name %j is INVALID",
		async (filename) => {
			await expect(
				streamDiskFromRestic({
					setup: setup(),
					snapshotId: "ab".repeat(32),
					filename,
					signal: new AbortController().signal,
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		},
	);

	test("a snapshot id that is not hex is INVALID", async () => {
		await expect(
			streamDiskFromRestic({
				setup: setup(),
				snapshotId: "--password-file=/x",
				filename: "vda.qcow2",
				signal: new AbortController().signal,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("an abort stops the dump with the abort's reason", async () => {
		const snapshotId = await stored(bytesOf(3 * MIB));
		restic.holdStream = new Promise(() => {});
		const controller = new AbortController();
		const result = streamDiskFromRestic({
			setup: setup(),
			snapshotId,
			filename: "vda.qcow2",
			signal: controller.signal,
		});
		result.catch(() => {});
		await new Promise((r) => setTimeout(r, 50));
		controller.abort(new Error("cancelled by the owner"));
		await expect(result).rejects.toThrow("cancelled by the owner");
	});
});

// A NAS that goes away fails nothing by itself (neod mounts it `hard`): restic waits for ever, with the machine on its layer.
describe("a repository that stands still", () => {
	/** A container that stops taking input ("input"), never ends after its input did ("end"), or says nothing ("output"). */
	function stuck(mode: "input" | "end" | "output") {
		const state = { killed: false };
		const runOnceStream = () => {
			const out = new PassThrough();
			const err = new PassThrough();
			let exit: (code: number | null) => void = () => {};
			const stdin = new Writable({
				highWaterMark: 1024,
				write(_chunk, _encoding, callback) {
					if (mode !== "input") callback();
				},
			});
			return {
				stdout: out,
				stderr: err,
				stdin,
				kill() {
					state.killed = true;
					out.end();
					err.end();
					exit(null);
				},
				onExit(cb: (code: number | null) => void) {
					exit = cb;
				},
			};
		};
		return {
			state,
			setup: { ...setup(), docker: { runOnceStream } } as StreamSetup,
		};
	}

	test.each(["input", "end"] as const)(
		"a backup whose container takes no more %s fails and is killed",
		async (mode) => {
			const s = stuck(mode);
			const data = bytesOf(3 * MIB);
			const src = source(data);
			await expect(
				streamDiskToRestic(
					base({ source: src, setup: s.setup, stallMs: 100 }),
				),
			).rejects.toMatchObject({
				code: "UNAVAILABLE",
				message:
					"The repository did not take any data for 15 minutes (is the NAS still there?); nothing was kept",
			});
			expect(s.state.killed).toBe(true);
		},
	);

	test("a disk that is read back and gets nothing fails too", async () => {
		const s = stuck("output");
		await expect(
			streamDiskFromRestic({
				setup: s.setup,
				snapshotId: "a".repeat(64),
				filename: "vda.qcow2",
				signal: new AbortController().signal,
				stallMs: 100,
			}),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message:
				"The repository did not deliver any data for 15 minutes (is the NAS still there?)",
		});
		expect(s.state.killed).toBe(true);
	});
});
