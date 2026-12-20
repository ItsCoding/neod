import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CLIPBOARD_EMPTY,
	CLIPBOARD_REFUSED,
	CLIPBOARD_TOO_LARGE,
	MAX_CLIPBOARD_BYTES,
	readClipboardForGuest,
} from "./clipboard";

const readText = vi.fn();

beforeEach(() => {
	readText.mockReset();
	Object.defineProperty(window, "isSecureContext", {
		value: true,
		configurable: true,
	});
	Object.defineProperty(navigator, "clipboard", {
		value: { readText, writeText: vi.fn() },
		configurable: true,
	});
});
afterEach(() => {
	Object.defineProperty(window, "isSecureContext", {
		value: true,
		configurable: true,
	});
});

describe("readClipboardForGuest", () => {
	it("returns the text", async () => {
		readText.mockResolvedValue("hello");
		expect(await readClipboardForGuest()).toEqual({ ok: true, text: "hello" });
	});

	it("says so when the browser refuses", async () => {
		readText.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
		expect(await readClipboardForGuest()).toEqual({
			ok: false,
			message: CLIPBOARD_REFUSED,
		});
		expect(CLIPBOARD_REFUSED).toBe(
			"The browser did not allow reading the clipboard; use Paste text instead",
		);
	});

	it("refuses an empty clipboard", async () => {
		readText.mockResolvedValue("");
		expect(await readClipboardForGuest()).toEqual({
			ok: false,
			message: CLIPBOARD_EMPTY,
		});
	});

	it("refuses text over 1 MiB in bytes, not characters, and takes exactly 1 MiB", async () => {
		readText.mockResolvedValue("a".repeat(MAX_CLIPBOARD_BYTES));
		expect((await readClipboardForGuest()).ok).toBe(true);
		readText.mockResolvedValue("a".repeat(MAX_CLIPBOARD_BYTES + 1));
		expect(await readClipboardForGuest()).toEqual({
			ok: false,
			message: CLIPBOARD_TOO_LARGE,
		});
		// 600 000 two-byte characters are fewer than 1 MiB characters but more than 1 MiB of bytes
		readText.mockResolvedValue("é".repeat(600_000));
		expect((await readClipboardForGuest()).ok).toBe(false);
	});

	it("does not read without a secure context", async () => {
		Object.defineProperty(window, "isSecureContext", {
			value: false,
			configurable: true,
		});
		expect((await readClipboardForGuest()).ok).toBe(false);
		expect(readText).not.toHaveBeenCalled();
	});
});
