import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { keptApp } from "@/test/kept-app";
import type { SocketLike } from "./collab";
import { CONNECT_TIMEOUT_MS, useNoteDoc } from "./useNoteDoc";

/** A socket that never opens: the connection hangs (a proxy without the websocket route). */
const hanging = (): SocketLike => ({
	binaryType: "arraybuffer",
	readyState: 0,
	onopen: null,
	onmessage: null,
	onclose: null,
	onerror: null,
	send: () => {},
	close: () => {},
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("useNoteDoc", () => {
	it("keeps its phone app mounted while the note is not synced", () => {
		const createSocket = vi.fn(hanging);
		const { Kept, held } = keptApp();
		renderHook(() => useNoteDoc("n00000000001", { createSocket }), {
			wrapper: Kept,
		});
		expect(held()).toBe(true);
	});

	it("reports a connection that does not open within 15 s, and Try again starts a new one", async () => {
		const createSocket = vi.fn(hanging);
		const { result } = renderHook(() =>
			useNoteDoc("n00000000001", { createSocket, label: "Desk" }),
		);
		expect(result.current.timedOut).toBe(false);
		await act(() => vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 100));
		expect(result.current.timedOut).toBe(false);
		await act(() => vi.advanceTimersByTimeAsync(200));
		expect(result.current.timedOut).toBe(true);
		expect(result.current.state).toBe("connecting");

		const firstDoc = result.current.doc;
		act(() => result.current.retry());
		expect(result.current.timedOut).toBe(false);
		expect(result.current.doc).not.toBe(firstDoc);
		// the wait starts again
		await act(() => vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS + 100));
		expect(result.current.timedOut).toBe(true);
	});

	it("text typed while the first connection hangs is still there after Try again", async () => {
		const createSocket = vi.fn(hanging);
		const { result } = renderHook(() =>
			useNoteDoc("n00000000001", { createSocket, label: "Desk" }),
		);
		await act(() => vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS + 100));
		expect(result.current.timedOut).toBe(true);

		const first = result.current.doc;
		first?.ydoc.get("content", Y.XmlText).insert(0, "typed while waiting");
		act(() => result.current.retry());

		const second = result.current.doc;
		expect(second).not.toBe(first);
		expect(second?.ydoc.get("content", Y.XmlText).toString()).toBe(
			"typed while waiting",
		);
	});

	it("another note does not start from the text of the one that was closed", async () => {
		const createSocket = vi.fn(hanging);
		const { result, rerender } = renderHook(
			({ id }) => useNoteDoc(id, { createSocket, label: "Desk" }),
			{ initialProps: { id: "n00000000001" } },
		);
		result.current.doc?.ydoc.get("content", Y.XmlText).insert(0, "first page");
		rerender({ id: "n00000000002" });
		expect(result.current.doc?.ydoc.get("content", Y.XmlText).toString()).toBe(
			"",
		);
	});
});
