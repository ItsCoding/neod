import { WALLPAPER, WallpaperUploadResult } from "@neo/shared";
import { getCsrfToken } from "@/lib/session";

export const wallpaperUrl = (hash: string) => `${WALLPAPER.PATH}/${hash}`;

/** Size after scaling so the longest side is at most `max`; never enlarges. */
export function fitWithin(
	width: number,
	height: number,
	max: number,
): { width: number; height: number } {
	const scale = Math.min(1, max / Math.max(width, height));
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale)),
	};
}

/**
 * Re-encodes the chosen picture (longest side at most 3840 px) as WebP, or as JPEG in a browser that has no WebP encoder
 * (Safari answers a PNG when asked for WebP). Drawing it on a canvas drops everything but the pixels, whichever format
 * comes out: EXIF, GPS and any other metadata never leave the device (spec 9.8). A JPEG has no alpha, so transparent
 * areas are filled with black first. The server checks the result again.
 */
export async function encodeWallpaper(file: Blob): Promise<Blob> {
	let bitmap: ImageBitmap;
	try {
		bitmap = await createImageBitmap(file);
	} catch {
		throw new Error("That file is not a picture this browser can open.");
	}
	try {
		const { width, height } = fitWithin(
			bitmap.width,
			bitmap.height,
			WALLPAPER.MAX_SIDE,
		);
		const canvas = document.createElement("canvas");
		canvas.width = width;
		canvas.height = height;
		const context = canvas.getContext("2d");
		if (!context) throw new Error("This browser cannot resize pictures.");
		context.drawImage(bitmap, 0, 0, width, height);
		const toBlob = (type: string) =>
			new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.85));
		let blob = await toBlob("image/webp");
		// A browser without a WebP encoder answers a PNG instead: fall back to JPEG.
		if (!blob || blob.type !== "image/webp") {
			// Paint black behind whatever is transparent (JPEG cannot store alpha).
			context.globalCompositeOperation = "destination-over";
			context.fillStyle = "#000";
			context.fillRect(0, 0, width, height);
			blob = await toBlob("image/jpeg");
			if (!blob || blob.type !== "image/jpeg")
				throw new Error("This browser cannot convert pictures.");
		}
		if (blob.size > WALLPAPER.MAX_BYTES)
			throw new Error("That picture is too large even after shrinking it.");
		return blob;
	} finally {
		bitmap.close();
	}
}

/** `POST /desktop/wallpaper`: resolves to the hash the picture is stored under. */
export async function uploadWallpaper(blob: Blob): Promise<string> {
	const token = getCsrfToken();
	const response = await fetch(WALLPAPER.PATH, {
		method: "POST",
		headers: {
			// What encodeWallpaper produced; the server decides from the bytes anyway.
			"content-type": blob.type === "image/jpeg" ? "image/jpeg" : "image/webp",
			...(token ? { "x-neo-csrf": token } : {}),
		},
		body: blob,
	});
	if (!response.ok) {
		let message = `The upload failed (${response.status})`;
		try {
			const body = (await response.json()) as { error?: string };
			if (typeof body.error === "string") message = body.error;
		} catch {
			// Not JSON (a proxy's page): the status says enough.
		}
		throw new Error(message);
	}
	return WallpaperUploadResult.parse(await response.json()).hash;
}
