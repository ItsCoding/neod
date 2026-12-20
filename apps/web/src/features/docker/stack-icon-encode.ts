import { DESKTOP_ICON, STACK_ICON } from "@neo/shared";
import { fitWithin } from "@/features/desktop/wallpaper";

/**
 * Re-encodes a chosen picture as a PNG with its longest side at most `STACK_ICON.SIDE`, and answers it as base64.
 * Drawing it on a canvas drops everything but the pixels. The server checks the result again.
 */
export async function encodeStackIcon(file: Blob): Promise<string> {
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
			STACK_ICON.SIDE,
		);
		const canvas = document.createElement("canvas");
		canvas.width = width;
		canvas.height = height;
		const context = canvas.getContext("2d");
		if (!context) throw new Error("This browser cannot resize pictures.");
		context.drawImage(bitmap, 0, 0, width, height);
		const blob = await new Promise<Blob | null>((resolve) =>
			canvas.toBlob(resolve, "image/png"),
		);
		if (!blob || blob.type !== "image/png")
			throw new Error("This browser cannot convert pictures.");
		if (blob.size > DESKTOP_ICON.MAX_BYTES)
			throw new Error("That picture is too large even after shrinking it.");
		return await new Promise<string>((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
			reader.onerror = () => reject(reader.error);
			reader.readAsDataURL(blob);
		});
	} finally {
		bitmap.close();
	}
}
