import { createHash } from "node:crypto";
import { PassThrough, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { describe, expect, test } from "vitest";
import { hashing, watched } from "./volume-stream.js";

// The two pieces a disk or an image travels through between boxes: what is sent is hashed and counted, and a stream that
// stalls or says too much is ended. The move and the copy of a library image say different things when that happens.

const sink = () => new Writable({ write: (_c, _e, done) => done() });

describe("hashing", () => {
	test("hashes and counts what passes through", async () => {
		const hasher = hashing(() => {}, 100);
		const source = new PassThrough();
		source.end(Buffer.from("abc"));
		await pipeline(source, hasher.stream, sink());
		expect(hasher.count()).toBe(3);
		expect(hasher.digest()).toBe(
			createHash("sha256").update("abc").digest("hex"),
		);
	});

	test("more bytes than the limit end it, in the caller's words", async () => {
		const hasher = hashing(() => {}, 2, {
			thing: "image",
			so: "so the copy was stopped",
		});
		const source = new PassThrough();
		source.end(Buffer.from("abc"));
		await expect(pipeline(source, hasher.stream, sink())).rejects.toThrow(
			"more bytes of an image than it said the image has, so the copy was stopped",
		);
	});
});

describe("watched", () => {
	test("a stream that sends nothing is destroyed with what the caller says follows", async () => {
		const source = new PassThrough();
		const gone = new Promise<Error>((resolve) => source.on("error", resolve));
		const stop = watched(
			source,
			{ stallMs: 20, graceMs: 60_000, floorBytesPerSecond: 1 },
			10,
			() => 0,
			"box-2",
			{ thing: "image", so: "so the image was not copied" },
		);
		const error = await gone;
		stop();
		expect(error.message).toContain("box-2 stopped sending");
		expect(error.message).toContain("so the image was not copied");
	});
});
