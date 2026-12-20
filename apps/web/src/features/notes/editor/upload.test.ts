import { NOTES_LIMITS } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCsrfToken } from "@/lib/session";
import { FakeXhr, STORED } from "./test-xhr";
import { UploadError, uploadNoteFile, uploadProblem } from "./upload";

const png = (name = "pic.png") =>
	new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });

beforeEach(() => {
	FakeXhr.reset();
	vi.stubGlobal("XMLHttpRequest", FakeXhr);
	setCsrfToken("csrf-token");
});
afterEach(() => {
	vi.unstubAllGlobals();
	setCsrfToken(null);
});

const failure = async (promise: Promise<unknown>) => {
	try {
		await promise;
	} catch (error) {
		return error as UploadError;
	}
	throw new Error("the upload did not fail");
};

describe("uploadNoteFile", () => {
	it("posts the raw file with the CSRF token and the encoded name, and reports progress", async () => {
		const progress: number[] = [];
		const done = uploadNoteFile("abcdefghij12", png("é pic.png"), {
			onProgress: (p) => progress.push(p),
		});
		const xhr = FakeXhr.last;
		expect(xhr.method).toBe("POST");
		expect(xhr.url).toBe("/api/notes/abcdefghij12/files");
		expect(xhr.headers["content-type"]).toBe("application/octet-stream");
		expect(xhr.headers["x-neo-csrf"]).toBe("csrf-token");
		expect(decodeURIComponent(xhr.headers["x-file-name"] ?? "")).toBe(
			"é pic.png",
		);
		expect(xhr.body).toBeInstanceOf(File);
		xhr.progress(1, 3);
		xhr.respond(200, STORED);
		await expect(done).resolves.toEqual(STORED);
		expect(progress).toEqual([33, 100]);
	});

	it.each([
		[503, "storage-down", /NAS storage is down/],
		[413, "too-large", /larger than 52 MB/],
		[415, "type", /not accepted/],
		[429, "rate", /Too many uploads/],
		[507, "no-space", /storage is full/],
		[401, "signed-out", /signed out/],
		[500, "other", /failed \(500\)/],
	] as const)(
		"turns a %i answer into a message (%s)",
		async (status, kind, text) => {
			const done = failure(uploadNoteFile("abcdefghij12", png()));
			FakeXhr.last.respond(status, { error: "the reason" });
			const error = await done;
			expect(error).toBeInstanceOf(UploadError);
			expect(error.kind).toBe(kind);
			expect(error.message).toMatch(text);
			expect(error.status).toBe(status);
		},
	);

	it("carries the server's reason on a 503", async () => {
		const done = failure(uploadNoteFile("abcdefghij12", png()));
		FakeXhr.last.respond(503, { error: "The share is not mounted" });
		expect((await done).message).toContain("The share is not mounted");
	});

	it("reports a broken connection, and an answer it cannot read", async () => {
		const lost = failure(uploadNoteFile("abcdefghij12", png()));
		FakeXhr.last.networkError();
		expect((await lost).kind).toBe("network");

		const odd = failure(uploadNoteFile("abcdefghij12", png()));
		FakeXhr.last.respond(200, { not: "a file" });
		expect((await odd).kind).toBe("other");
	});

	it("does not send an empty file or one over the limit", async () => {
		const empty = new File([], "empty.txt");
		expect((await failure(uploadNoteFile("abcdefghij12", empty))).kind).toBe(
			"empty",
		);
		const big = { name: "big.bin", size: NOTES_LIMITS.maxFileBytes + 1 };
		expect(uploadProblem(big)?.kind).toBe("too-large");
		expect(FakeXhr.instances).toHaveLength(0);
	});

	it("sends at most three uploads at a time and starts the next as one finishes", async () => {
		const results = Array.from({ length: 5 }, (_, i) =>
			uploadNoteFile("abcdefghij12", png(`f${i}.png`)),
		);
		await Promise.resolve();
		expect(FakeXhr.instances).toHaveLength(3);
		FakeXhr.instances[0]?.respond(200, STORED);
		await results[0];
		await Promise.resolve();
		expect(FakeXhr.instances).toHaveLength(4);
		for (const xhr of FakeXhr.instances.slice(1)) xhr.respond(200, STORED);
		await Promise.resolve();
		await Promise.resolve();
		FakeXhr.instances[4]?.respond(200, STORED);
		await Promise.all(results);
		expect(FakeXhr.instances).toHaveLength(5);
	});

	it("stops a queued upload that is cancelled", async () => {
		const first = Array.from({ length: 3 }, (_, i) =>
			uploadNoteFile("abcdefghij12", png(`f${i}.png`)),
		);
		const controller = new AbortController();
		const queued = failure(
			uploadNoteFile("abcdefghij12", png("late.png"), {
				signal: controller.signal,
			}),
		);
		await Promise.resolve();
		controller.abort();
		expect((await queued).message).toMatch(/cancelled/);
		for (const xhr of FakeXhr.instances) xhr.respond(200, STORED);
		await Promise.all(first);
		expect(FakeXhr.instances).toHaveLength(3);
	});
});
