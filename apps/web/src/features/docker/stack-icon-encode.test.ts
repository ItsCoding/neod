import { DESKTOP_ICON } from "@neo/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeStackIcon } from "./stack-icon-encode";

const close = vi.fn();
const draw = vi.fn();
let size = { width: 0, height: 0 };

/** jsdom has no canvas: the decode and the drawing are stood in for. */
function canvasAnswers(blob: Blob | null, width = 1024, height = 512) {
	vi.stubGlobal(
		"createImageBitmap",
		vi.fn(async () => ({ width, height, close })),
	);
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
		drawImage: draw,
	} as never);
	vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (
		this: HTMLCanvasElement,
		done,
	) {
		size = { width: this.width, height: this.height };
		done(blob);
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	close.mockClear();
});

const file = new Blob(["x"]);

describe("encodeStackIcon", () => {
	it("scales the longest side to 256 and answers bare base64 of a PNG", async () => {
		canvasAnswers(new Blob(["png-bytes"], { type: "image/png" }));
		expect(await encodeStackIcon(file)).toBe(btoa("png-bytes"));
		expect(size).toEqual({ width: 256, height: 128 });
		expect(close).toHaveBeenCalled();
	});

	it("never enlarges", async () => {
		canvasAnswers(new Blob(["p"], { type: "image/png" }), 48, 32);
		await encodeStackIcon(file);
		expect(size).toEqual({ width: 48, height: 32 });
	});

	it("refuses what is no PNG or too large", async () => {
		for (const blob of [
			null,
			new Blob(["x"], { type: "image/jpeg" }),
			new Blob([new Uint8Array(DESKTOP_ICON.MAX_BYTES + 1)], {
				type: "image/png",
			}),
		]) {
			canvasAnswers(blob);
			await expect(encodeStackIcon(file)).rejects.toThrow();
		}
	});

	it("says so when the file is not a picture", async () => {
		vi.stubGlobal(
			"createImageBitmap",
			vi.fn(async () => {
				throw new Error("decode");
			}),
		);
		await expect(encodeStackIcon(file)).rejects.toThrow(/not a picture/);
	});
});
