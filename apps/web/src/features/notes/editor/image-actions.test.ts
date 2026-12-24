import { afterEach, describe, expect, it, vi } from "vitest";
import { copyImage, downloadImage } from "./image-actions";

const URL_ = "/api/notes/files/abcdefghij12";

class Item {
	constructor(readonly data: Record<string, Promise<Blob>>) {}
}

function clipboard(write: unknown) {
	vi.stubGlobal("navigator", { clipboard: write ? { write } : undefined });
	vi.stubGlobal("ClipboardItem", Item);
}

const served = (type: string) =>
	vi.fn(async () => ({
		ok: true,
		blob: async () => new Blob(["x"], { type }),
	}));

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("copyImage", () => {
	it("writes a PNG item at once, inside the click", async () => {
		const write = vi.fn(async (_items: Item[]) => {});
		clipboard(write);
		vi.stubGlobal("fetch", served("image/png"));
		const notify = vi.fn();
		const done = copyImage(URL_, notify);
		// called before anything was awaited: Safari wants the write inside the gesture
		expect(write).toHaveBeenCalledTimes(1);
		const item = write.mock.calls[0]?.[0][0] as Item;
		expect((await item.data["image/png"])?.type).toBe("image/png");
		await done;
		expect(notify).toHaveBeenCalledWith("Picture copied", "success");
	});

	it("turns another type into PNG through a canvas", async () => {
		const write = vi.fn(async (items: Item[]) => {
			await items[0]?.data["image/png"];
		});
		clipboard(write);
		vi.stubGlobal("fetch", served("image/jpeg"));
		const close = vi.fn();
		vi.stubGlobal(
			"createImageBitmap",
			vi.fn(async () => ({ width: 2, height: 3, close })),
		);
		const drawImage = vi.fn();
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
			drawImage,
		} as unknown as CanvasRenderingContext2D);
		vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) =>
			done(new Blob(["p"], { type: "image/png" })),
		);
		await copyImage(URL_, vi.fn());
		expect(drawImage).toHaveBeenCalled();
		expect(close).toHaveBeenCalled();
		const item = write.mock.calls[0]?.[0][0] as Item;
		expect((await item.data["image/png"])?.type).toBe("image/png");
	});

	it("says why and names Download when there is no picture clipboard", async () => {
		clipboard(null);
		const notify = vi.fn();
		await copyImage(URL_, notify);
		expect(notify).toHaveBeenCalledWith(
			expect.stringMatching(/https.*Download/),
			"error",
		);
	});

	it("a picture that cannot be fetched is not blamed on the browser", async () => {
		clipboard(
			vi.fn(async (items: Item[]) => {
				await items[0]?.data["image/png"];
			}),
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: false, status: 404 })),
		);
		const notify = vi.fn();
		await copyImage(URL_, notify);
		expect(notify).toHaveBeenCalledWith(
			"The picture could not be loaded, so it was not copied.",
			"error",
		);
	});

	it("says so when the browser refuses", async () => {
		clipboard(vi.fn(async () => Promise.reject(new Error("NotAllowedError"))));
		vi.stubGlobal("fetch", served("image/png"));
		const notify = vi.fn();
		await copyImage(URL_, notify);
		expect(notify).toHaveBeenCalledWith(
			expect.stringMatching(/not allow.*Download/),
			"error",
		);
	});
});

describe("downloadImage", () => {
	it("clicks a same-origin link with the file's name", () => {
		const clicked: { href: string | null; download: string | null }[] = [];
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
			this: HTMLAnchorElement,
		) {
			clicked.push({
				href: this.getAttribute("href"),
				download: this.getAttribute("download"),
			});
		});
		downloadImage(URL_, "holiday.jpg");
		downloadImage(URL_);
		expect(clicked).toEqual([
			{ href: URL_, download: "holiday.jpg" },
			// empty: the name the server sends is used
			{ href: URL_, download: "" },
		]);
		expect(document.querySelector("a")).toBeNull();
	});
});
