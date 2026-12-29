import { mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DropError } from "../errors.js";
import { FilesClient, translate } from "./client.js";
import { type FilesRig, piecesOf, startFiles } from "./test-support.js";

let rig: FilesRig;
beforeEach(async () => {
	rig = await startFiles();
});
afterEach(() => rig.close());

describe("the error mapping", () => {
	const cases: [string, string, string][] = [
		["ENOENT", "not-found", "No such file"],
		["ELOOP", "forbidden", "A symlink is in the way"],
		["ENOTDIR", "forbidden", ""],
		["EISDIR", "forbidden", ""],
		["ENOTFILE", "forbidden", ""],
		["EACCES", "forbidden", ""],
		["EPERM", "forbidden", ""],
		["EROFS", "forbidden", ""],
		["EBADPATH", "forbidden", "Bad path"],
		["EEXIST", "incomplete", ""],
		["ENOTEMPTY", "incomplete", ""],
		["ENOSPC", "quota", ""],
		["EDQUOT", "quota", ""],
		["EFBIG", "too-large", ""],
		["EBADREQUEST", "bad-input", ""],
		["EINVAL", "bad-input", ""],
	];

	test.each(cases)("%s becomes a %s refusal", (code, reason, message) => {
		const error = translate(code, "from the process");
		expect(error).toBeInstanceOf(DropError);
		expect((error as DropError).reason).toBe(reason);
		if (message) expect(error.message).toBe(message);
		// what the process said (it may name an errno) is not repeated to the user
		expect(error.message).not.toContain("from the process");
	});

	test("anything else is an internal error that says what failed", () => {
		const error = translate("EIO", "disk gone");
		expect(error).toBeInstanceOf(NeoError);
		expect(error).not.toBeInstanceOf(DropError);
		expect((error as NeoError).code).toBe("INTERNAL");
	});

	test("a disk that is full reads like the D1 sentence", () => {
		expect(translate("ENOSPC", "").message).toBe(
			"The disk of the neod host is full, this upload cannot go on",
		);
	});
});

describe("a process that does not answer", () => {
	test("is UNAVAILABLE and tells the placement", async () => {
		const onDown = vi.fn();
		const lost = new FilesClient({
			socketPath: join(rig.dir, "nobody"),
			onDown,
		});
		await expect(lost.health()).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "Drop storage is not answering",
		});
		expect(onDown).toHaveBeenCalledTimes(1);
		await expect(
			lost.write("root", "x", piecesOf(Buffer.from("data"))),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("/health does not wait for one that takes the call and says nothing, or not all", async () => {
		for (const begins of [false, true]) {
			const socketPath = join(rig.dir, `silent-${begins}`);
			const silent = createServer((_req, res) => {
				if (begins) res.writeHead(200).write('{"ok":');
			});
			await new Promise<void>((r) => silent.listen(socketPath, r));
			const client = new FilesClient({ socketPath, healthMs: 50 });
			await expect(client.health()).rejects.toMatchObject({
				code: "UNAVAILABLE",
				message: "Drop storage is not answering",
			});
			silent.closeAllConnections();
			await new Promise((r) => silent.close(r));
		}
	});

	test("one that stops while a call is on its way is UNAVAILABLE too", async () => {
		const down = vi.fn();
		const client = new FilesClient({ socketPath: rig.socket, onDown: down });
		await rig.server.close();
		await expect(client.stat("root", "")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});
});

describe("streaming", () => {
	test("a large body goes through in pieces and comes back by range", async () => {
		const size = 12 * 1024 * 1024;
		const data = Buffer.alloc(size);
		for (let i = 0; i < size; i += 1024) data.writeUInt32LE(i, i);
		await rig.client.write("root", "big", piecesOf(data, 256 * 1024));
		expect(readFileSync(join(rig.root, "big")).equals(data)).toBe(true);
		const { stream, size: total } = await rig.client.read("root", "big", {
			start: 5_000_000,
			end: 5_000_099,
		});
		const chunks: Buffer[] = [];
		for await (const piece of stream) chunks.push(piece as Buffer);
		expect(total).toBe(size);
		expect(
			Buffer.concat(chunks).equals(data.subarray(5_000_000, 5_000_100)),
		).toBe(true);
	});

	test("a refusal that comes while the body is still being sent is the error, not a broken pipe", async () => {
		mkdirSync(join(rig.staging, "u"));
		const huge = piecesOf(Buffer.alloc(24 * 1024 * 1024, 1), 1024 * 1024);
		await expect(
			rig.client.writeSlots(
				"staging",
				"u",
				0,
				[{ path: "f", size: 10, start: 0 }],
				huge,
			),
		).rejects.toMatchObject({ reason: "too-large" });
		expect(statSync(join(rig.staging, "u/f")).size).toBe(10);
	});

	test("a source that throws ends the call with its own error", async () => {
		const failing = (async function* () {
			yield Buffer.from("first");
			throw new DropError("checksum", "mine");
		})();
		await expect(rig.client.write("root", "x", failing)).rejects.toMatchObject({
			reason: "checksum",
			message: "mine",
		});
	});
});

describe("many calls at once", () => {
	test("a burst far above the accept queue is all answered", async () => {
		const results = await Promise.allSettled(
			Array.from({ length: 400 }, () => rig.client.stat("root", "")),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(400);
	});
});
