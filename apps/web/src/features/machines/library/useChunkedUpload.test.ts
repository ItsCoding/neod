import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChunkedUpload } from "./useChunkedUpload";

const mocks = vi.hoisted(() => ({
	begin: vi.fn(),
	status: vi.fn(),
	finish: vi.fn(),
	abort: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		iso: {
			upload: {
				begin: { mutate: mocks.begin },
				status: { query: mocks.status },
				finish: { mutate: mocks.finish },
				abort: { mutate: mocks.abort },
			},
		},
	},
}));

const UPLOAD_ID = "0123456789abcdef0123456789abcdef";
const CHUNK = 4;

/** A 10-byte file: three chunks of 4, 4 and 2 bytes with the test's chunk size. */
const file = () =>
	new File([new Uint8Array(10)], "debian.iso", { lastModified: 1 });

/** What the PUT calls were: the offset header of each, in order. */
function offsetsOf(fetchMock: ReturnType<typeof vi.fn>) {
	return fetchMock.mock.calls.map(
		(call) =>
			(call[1] as RequestInit & { headers: Record<string, string> }).headers[
				"x-neo-offset"
			],
	);
}

const received = (n: number) =>
	new Response(null, { status: 204, headers: { "x-neo-received": String(n) } });

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
	sessionStorage.clear();
	mocks.begin
		.mockReset()
		.mockResolvedValue({ uploadId: UPLOAD_ID, chunkBytes: CHUNK });
	mocks.status.mockReset();
	mocks.finish.mockReset().mockResolvedValue({ jobId: "abcdefghijkl" });
	mocks.abort.mockReset().mockResolvedValue({ ok: true });
	fetchMock = vi.fn();
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("useChunkedUpload", () => {
	it("sends 3 chunks with increasing offsets", async () => {
		fetchMock
			.mockResolvedValueOnce(received(4))
			.mockResolvedValueOnce(received(8))
			.mockResolvedValueOnce(received(10));
		const { result } = renderHook(() =>
			useChunkedUpload({ retryDelaysMs: [0] }),
		);

		await act(async () => {
			await result.current.start(file(), "debian.iso");
		});
		await waitFor(() => expect(result.current.progress.state).toBe("done"));

		expect(offsetsOf(fetchMock)).toEqual(["0", "4", "8"]);
		expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
			`/upload/iso/${UPLOAD_ID}`,
		);
		expect(mocks.finish).toHaveBeenCalledWith({ uploadId: UPLOAD_ID });
		expect(result.current.progress.jobId).toBe("abcdefghijkl");
	});

	it("a 409 resumes from receivedBytes", async () => {
		fetchMock
			.mockResolvedValueOnce(received(4))
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ receivedBytes: 6 }), {
					status: 409,
					headers: { "content-type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(received(10));
		const { result } = renderHook(() =>
			useChunkedUpload({ retryDelaysMs: [0] }),
		);

		await act(async () => {
			await result.current.start(file(), "debian.iso");
		});
		await waitFor(() => expect(result.current.progress.state).toBe("done"));

		expect(offsetsOf(fetchMock)).toEqual(["0", "4", "6"]);
	});

	it("a network error retries the same chunk", async () => {
		fetchMock
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockResolvedValueOnce(received(4));
		mocks.begin.mockResolvedValue({ uploadId: UPLOAD_ID, chunkBytes: 4 });
		const { result } = renderHook(() =>
			useChunkedUpload({ retryDelaysMs: [0] }),
		);
		const four = new File([new Uint8Array(4)], "small.iso", {
			lastModified: 2,
		});

		await act(async () => {
			await result.current.start(four, "small.iso");
		});
		await waitFor(() => expect(result.current.progress.state).toBe("done"));

		expect(offsetsOf(fetchMock)).toEqual(["0", "0"]);
	});

	it("abort calls iso.upload.abort and stops", async () => {
		fetchMock.mockReturnValue(new Promise(() => {}));
		const { result } = renderHook(() =>
			useChunkedUpload({ retryDelaysMs: [0] }),
		);

		await act(async () => {
			void result.current.start(file(), "debian.iso");
		});
		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

		act(() => {
			result.current.abort();
		});

		expect(mocks.abort).toHaveBeenCalledWith({ uploadId: UPLOAD_ID });
		expect(result.current.progress.state).toBe("idle");
	});

	it("413 fails with the message", async () => {
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 413 }));
		const { result } = renderHook(() =>
			useChunkedUpload({ retryDelaysMs: [0] }),
		);

		await act(async () => {
			await result.current.start(file(), "debian.iso");
		});
		await waitFor(() => expect(result.current.progress.state).toBe("failed"));

		expect(result.current.progress.error).toBe(
			"The file is larger than the size declared at the start.",
		);
	});
});
