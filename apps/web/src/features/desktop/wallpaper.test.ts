import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCsrfToken } from "@/lib/session";
import { encodeWallpaper, uploadWallpaper } from "./wallpaper";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	setCsrfToken(null);
});

describe("encodeWallpaper", () => {
	/** What the canvas answers for a WebP request, and for a JPEG request (a browser without a WebP encoder answers a PNG). */
	function stubCanvas(
		blobType: string | null,
		size = 100,
		jpegType: string | null = "image/jpeg",
	) {
		const drawImage = vi.fn();
		const fillRect = vi.fn();
		const requested: string[] = [];
		const context = {
			drawImage,
			fillRect,
			fillStyle: "",
			globalCompositeOperation: "source-over",
		};
		const canvas = {
			width: 0,
			height: 0,
			getContext: () => context,
			toBlob: (
				cb: (blob: Blob | null) => void,
				type: string,
				quality: number,
			) => {
				requested.push(type);
				expect(quality).toBe(0.85);
				const answer = type === "image/webp" ? blobType : jpegType;
				cb(answer ? new Blob([new Uint8Array(size)], { type: answer }) : null);
			},
		};
		vi.spyOn(document, "createElement").mockImplementation(((tag: string) =>
			tag === "canvas"
				? canvas
				: document.createElementNS(
						"http://www.w3.org/1999/xhtml",
						tag,
					)) as never);
		return { canvas, drawImage, fillRect, context, requested };
	}
	const bitmap = (width: number, height: number) => ({
		width,
		height,
		close: vi.fn(),
	});

	it("draws the picture scaled to at most 3840 px on a canvas and returns the WebP", async () => {
		const decoded = bitmap(7680, 4320);
		vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(decoded));
		const { canvas, drawImage } = stubCanvas("image/webp");
		const blob = await encodeWallpaper(new Blob(["jpeg"]));
		expect(blob.type).toBe("image/webp");
		expect([canvas.width, canvas.height]).toEqual([3840, 2160]);
		// only pixels are drawn: no metadata of the original can reach the output
		expect(drawImage).toHaveBeenCalledWith(decoded, 0, 0, 3840, 2160);
		expect(decoded.close).toHaveBeenCalled();
	});

	it("refuses a file the browser cannot open as a picture", async () => {
		vi.stubGlobal(
			"createImageBitmap",
			vi.fn().mockRejectedValue(new Error("x")),
		);
		await expect(encodeWallpaper(new Blob(["<svg/>"]))).rejects.toThrow(
			"not a picture this browser can open",
		);
	});

	it("answers WebP without a JPEG attempt or a black fill when the browser has a WebP encoder", async () => {
		vi.stubGlobal(
			"createImageBitmap",
			vi.fn().mockResolvedValue(bitmap(10, 10)),
		);
		const { requested, fillRect } = stubCanvas("image/webp");
		await encodeWallpaper(new Blob(["x"]));
		expect(requested).toEqual(["image/webp"]);
		expect(fillRect).not.toHaveBeenCalled();
	});

	it("falls back to JPEG when the browser has no WebP encoder (it answers a PNG), with black behind transparent areas", async () => {
		const decoded = bitmap(10, 10);
		vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(decoded));
		const { requested, fillRect, context } = stubCanvas("image/png");
		const blob = await encodeWallpaper(new Blob(["x"]));
		expect(blob.type).toBe("image/jpeg");
		expect(requested).toEqual(["image/webp", "image/jpeg"]);
		expect(context.globalCompositeOperation).toBe("destination-over");
		expect(context.fillStyle).toBe("#000");
		expect(fillRect).toHaveBeenCalledWith(0, 0, 10, 10);
		expect(decoded.close).toHaveBeenCalled();
	});

	it("refuses when the browser can encode neither WebP nor JPEG", async () => {
		const decoded = bitmap(10, 10);
		vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(decoded));
		stubCanvas("image/png", 100, "image/png");
		await expect(encodeWallpaper(new Blob(["x"]))).rejects.toThrow(
			"This browser cannot convert pictures.",
		);
		expect(decoded.close).toHaveBeenCalled();
	});

	it("refuses when toBlob gives nothing at all", async () => {
		vi.stubGlobal(
			"createImageBitmap",
			vi.fn().mockResolvedValue(bitmap(10, 10)),
		);
		stubCanvas(null, 100, null);
		await expect(encodeWallpaper(new Blob(["x"]))).rejects.toThrow(
			"cannot convert pictures",
		);
	});

	it("refuses a JPEG fallback over the size cap too", async () => {
		vi.stubGlobal(
			"createImageBitmap",
			vi.fn().mockResolvedValue(bitmap(10, 10)),
		);
		stubCanvas("image/png", 4 * 1024 * 1024 + 1);
		await expect(encodeWallpaper(new Blob(["x"]))).rejects.toThrow("too large");
	});

	it("refuses a result over the server's size cap", async () => {
		vi.stubGlobal(
			"createImageBitmap",
			vi.fn().mockResolvedValue(bitmap(10, 10)),
		);
		stubCanvas("image/webp", 4 * 1024 * 1024 + 1);
		await expect(encodeWallpaper(new Blob(["x"]))).rejects.toThrow("too large");
	});
});

describe("uploadWallpaper", () => {
	const HASH = "a".repeat(64);
	const fetchMock = vi.fn();
	beforeEach(() => {
		fetchMock.mockReset();
		vi.stubGlobal("fetch", fetchMock);
	});

	it("posts the picture with the CSRF token and returns the hash", async () => {
		setCsrfToken("tok");
		fetchMock.mockResolvedValue(
			new Response(JSON.stringify({ hash: HASH }), { status: 200 }),
		);
		const blob = new Blob(["w"], { type: "image/webp" });
		await expect(uploadWallpaper(blob)).resolves.toBe(HASH);
		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("/desktop/wallpaper");
		expect(init.method).toBe("POST");
		expect(init.headers).toMatchObject({
			"x-neo-csrf": "tok",
			"content-type": "image/webp",
		});
		expect(init.body).toBe(blob);
	});

	it("labels a JPEG as image/jpeg", async () => {
		fetchMock.mockResolvedValue(
			new Response(JSON.stringify({ hash: HASH }), { status: 200 }),
		);
		await uploadWallpaper(new Blob(["j"], { type: "image/jpeg" }));
		expect(fetchMock.mock.calls[0]?.[1].headers).toMatchObject({
			"content-type": "image/jpeg",
		});
	});

	it("says what the server said when it refuses", async () => {
		fetchMock.mockResolvedValue(
			new Response(JSON.stringify({ error: "That picture is too large" }), {
				status: 413,
			}),
		);
		await expect(uploadWallpaper(new Blob(["w"]))).rejects.toThrow(
			"That picture is too large",
		);
	});

	it("falls back to the status for an answer that is not JSON", async () => {
		fetchMock.mockResolvedValue(new Response("<html>", { status: 502 }));
		await expect(uploadWallpaper(new Blob(["w"]))).rejects.toThrow(
			"The upload failed (502)",
		);
	});

	it("does not trust an answer that is not a hash", async () => {
		fetchMock.mockResolvedValue(
			new Response(JSON.stringify({ hash: "../../x" }), { status: 200 }),
		);
		await expect(uploadWallpaper(new Blob(["w"]))).rejects.toThrow();
	});
});
