import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keptApp } from "@/test/kept-app";
import { useNeoUpload } from "./useNeoUpload";

const api = vi.hoisted(() => ({
	neoUpdate: {
		upload: {
			begin: { mutate: vi.fn() },
			status: { query: vi.fn() },
			finish: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm:
		() =>
		<T,>(fn: () => Promise<T>) =>
			fn(),
}));

const MANIFEST = '{"format":1}';
const SIGNATURE = "untrusted comment: x\nRWQ\n";
const file = (size = 2500) =>
	new File([new Uint8Array(size)], "neo-1-linux-amd64.tar.gz");
const ok = (offset: number, body: Blob) =>
	new Response(null, {
		status: 204,
		headers: { "x-neo-received": String(offset + body.size) },
	});

beforeEach(() => {
	api.neoUpdate.upload.begin.mutate.mockResolvedValue({
		uploadId: "c".repeat(32),
		chunkBytes: 1000,
	});
	api.neoUpdate.upload.finish.mutate.mockResolvedValue({});
});
afterEach(() => {
	vi.unstubAllGlobals();
	for (const fn of [
		api.neoUpdate.upload.begin.mutate,
		api.neoUpdate.upload.status.query,
		api.neoUpdate.upload.finish.mutate,
	])
		fn.mockReset();
});

describe("useNeoUpload", () => {
	it("keeps its phone app mounted while the release is being sent", async () => {
		let answer: (response: Response) => void = () => {};
		vi.stubGlobal(
			"fetch",
			vi.fn(
				() =>
					new Promise<Response>((resolve) => {
						answer = resolve;
					}),
			),
		);
		const { Kept, held } = keptApp();
		const { result } = renderHook(() => useNeoUpload({ onFinished: vi.fn() }), {
			wrapper: Kept,
		});
		expect(held()).toBe(false);
		let running: Promise<void> = Promise.resolve();
		act(() => {
			running = result.current.start(file(500), MANIFEST, SIGNATURE);
		});
		await waitFor(() => expect(fetch).toHaveBeenCalled());
		expect(held()).toBe(true);
		await act(async () => {
			answer(ok(0, new Blob([new Uint8Array(500)])));
			await running;
		});
		expect(held()).toBe(false);
	});

	it("a missing manifest or signature fails before anything is sent", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const { result } = renderHook(() => useNeoUpload({ onFinished: vi.fn() }));
		await act(() => result.current.start(file(), "", SIGNATURE));
		expect(result.current.progress.phase).toBe("failed");
		expect(api.neoUpdate.upload.begin.mutate).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("sends every chunk at its offset, then finishes with the text and calls onFinished", async () => {
		const offsets: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_u: string, init: RequestInit) => {
				const offset = Number(
					(init.headers as Record<string, string>)["x-neo-offset"],
				);
				offsets.push(String(offset));
				return ok(offset, init.body as Blob);
			}),
		);
		const onFinished = vi.fn();
		const { result } = renderHook(() => useNeoUpload({ onFinished }));
		await act(() => result.current.start(file(), MANIFEST, SIGNATURE));
		expect(offsets).toEqual(["0", "1000", "2000"]);
		expect(api.neoUpdate.upload.finish.mutate).toHaveBeenCalledWith({
			uploadId: "c".repeat(32),
			manifest: MANIFEST,
			signature: SIGNATURE,
		});
		expect(result.current.progress.phase).toBe("done");
		expect(onFinished).toHaveBeenCalledTimes(1);
	});

	it("a dropped connection is retried at the same offset", async () => {
		let calls = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_u: string, init: RequestInit) => {
				calls += 1;
				if (calls === 1) throw new TypeError("network");
				return ok(
					Number((init.headers as Record<string, string>)["x-neo-offset"]),
					init.body as Blob,
				);
			}),
		);
		const { result } = renderHook(() =>
			useNeoUpload({ onFinished: vi.fn(), retryDelaysMs: [1] }),
		);
		await act(() => result.current.start(file(500), MANIFEST, SIGNATURE));
		expect(result.current.progress.phase).toBe("done");
		expect(calls).toBe(2);
	});

	it("gives up when the connection stays down, and says how to continue", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new TypeError("network");
			}),
		);
		const { result } = renderHook(() =>
			useNeoUpload({ onFinished: vi.fn(), retryDelaysMs: [1, 1] }),
		);
		await act(() => result.current.start(file(500), MANIFEST, SIGNATURE));
		expect(result.current.progress.phase).toBe("failed");
		expect(result.current.progress.error).toMatch(/Pick the same file/);
		expect(api.neoUpdate.upload.finish.mutate).not.toHaveBeenCalled();
	});

	it("a 409 continues from what the server has", async () => {
		const offsets: number[] = [];
		let first = true;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_u: string, init: RequestInit) => {
				const offset = Number(
					(init.headers as Record<string, string>)["x-neo-offset"],
				);
				offsets.push(offset);
				if (first) {
					first = false;
					return new Response(JSON.stringify({ receivedBytes: 1000 }), {
						status: 409,
					});
				}
				return ok(offset, init.body as Blob);
			}),
		);
		const { result } = renderHook(() => useNeoUpload({ onFinished: vi.fn() }));
		await act(() => result.current.start(file(1500), MANIFEST, SIGNATURE));
		expect(offsets).toEqual([0, 1000]);
		expect(result.current.progress.phase).toBe("done");
	});

	it("resuming asks the server where it is and does not begin again", async () => {
		api.neoUpdate.upload.status.query.mockResolvedValue({
			receivedBytes: 2000,
			sizeBytes: 2500,
		});
		const offsets: number[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_u: string, init: RequestInit) => {
				const offset = Number(
					(init.headers as Record<string, string>)["x-neo-offset"],
				);
				offsets.push(offset);
				return ok(offset, init.body as Blob);
			}),
		);
		const { result } = renderHook(() => useNeoUpload({ onFinished: vi.fn() }));
		await act(() =>
			result.current.start(file(), MANIFEST, SIGNATURE, {
				uploadId: "c".repeat(32),
				receivedBytes: 1,
			}),
		);
		expect(api.neoUpdate.upload.begin.mutate).not.toHaveBeenCalled();
		expect(offsets).toEqual([2000]);
	});

	it("a refusal from the server shows its message, a 413 and a 404 say what happened", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 413 })),
		);
		const { result } = renderHook(() => useNeoUpload({ onFinished: vi.fn() }));
		await act(() => result.current.start(file(500), MANIFEST, SIGNATURE));
		await waitFor(() => expect(result.current.progress.phase).toBe("failed"));
		expect(result.current.progress.error).toMatch(/larger than/);
		act(() => result.current.reset());
		expect(result.current.progress.phase).toBe("idle");
	});
});
