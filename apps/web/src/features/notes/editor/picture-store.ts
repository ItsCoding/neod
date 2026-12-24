// The bytes of the selected pictures, fetched ahead of a copy (a copy event cannot wait). Bytes are kept only while their
// picture is selected, and never more than one copy takes: a picture that does not fit is remembered by its size alone,
// and is not asked for again while it cannot fit.
import { NOTE_COPY } from "@neo/shared";

/** A selected picture: without `src` it is one that does not fit into the copy. */
export type FetchedPicture = { bytes: number; src?: string; name?: string };

/** Above this many pixels a picture drawn at copy time becomes a JPEG, so that it stays small. */
const PNG_PIXELS = 2_000_000;

/** The picture as the page shows it, drawn now: for a copy that comes before the bytes. */
export function drawPicture(
	img: HTMLImageElement | null,
): FetchedPicture | null {
	if (!img?.complete || img.naturalWidth === 0) return null;
	const canvas = document.createElement("canvas");
	canvas.width = img.naturalWidth;
	canvas.height = img.naturalHeight;
	const context = canvas.getContext("2d");
	if (!context) return null;
	const jpeg = canvas.width * canvas.height > PNG_PIXELS;
	// JPEG has no transparency: without a ground what is transparent turns black
	if (jpeg) {
		context.fillStyle = "#fff";
		context.fillRect(0, 0, canvas.width, canvas.height);
	}
	context.drawImage(img, 0, 0);
	const src = canvas.toDataURL(jpeg ? "image/jpeg" : "image/png", 0.9);
	return { src, bytes: Math.floor(((src.length - src.indexOf(",")) * 3) / 4) };
}

const dataUrl = (blob: Blob) =>
	new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result as string);
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});

/** The name the server sends with a picture. */
function sentName(headers: Headers): string | undefined {
	const found = /filename\*=UTF-8''([^;]+)/.exec(
		headers.get("content-disposition") ?? "",
	);
	try {
		return found?.[1] ? decodeURIComponent(found[1]) : undefined;
	} catch {
		return undefined;
	}
}

export function createPictureStore() {
	const selected = new Map<string, FetchedPicture | "pending">();
	const known = new Map<string, { bytes: number; name?: string }>();

	const kept = () => {
		let total = 0;
		for (const entry of selected.values())
			if (entry !== "pending" && entry.src) total += entry.bytes;
		return total;
	};
	const fits = (bytes: number) => kept() + bytes <= NOTE_COPY.MAX_BYTES;

	const settle = async (url: string, asked: Promise<Response>) => {
		const waiting = () => selected.get(url) === "pending";
		const leave = (bytes: number, name: string | undefined) => {
			known.set(url, { bytes, name });
			selected.set(url, { bytes, name });
		};
		try {
			const response = await asked;
			if (!response.ok || !waiting()) {
				void response.body?.cancel();
				if (waiting()) selected.delete(url);
				return;
			}
			const name = sentName(response.headers);
			const length = Number(response.headers.get("content-length"));
			if (length && !fits(length)) {
				void response.body?.cancel();
				leave(length, name);
				return;
			}
			const blob = await response.blob();
			const src = fits(blob.size) ? await dataUrl(blob) : undefined;
			if (!waiting()) return;
			if (src && fits(blob.size)) {
				known.set(url, { bytes: blob.size, name });
				selected.set(url, { bytes: blob.size, name, src });
			} else leave(blob.size, name);
		} catch {
			if (waiting()) selected.delete(url);
		}
	};

	return {
		get(url: string): FetchedPicture | undefined {
			const entry = selected.get(url);
			return entry === "pending" ? undefined : entry;
		},
		/** The pictures that are selected now, in the order of the page. */
		want(urls: readonly string[]) {
			for (const url of selected.keys())
				if (!urls.includes(url)) selected.delete(url);
			const asked: [string, Promise<Response>][] = [];
			// what is kept, and what is on its way as far as its size is known: asking for more than fits would be in vain
			let planned = kept();
			for (const url of urls) {
				const entry = selected.get(url);
				if (entry !== "pending" && entry?.src) continue;
				const size = known.get(url);
				if (entry === "pending") {
					planned += size?.bytes ?? 0;
					continue;
				}
				if (size && planned + size.bytes > NOTE_COPY.MAX_BYTES) {
					selected.set(url, size);
					continue;
				}
				planned += size?.bytes ?? 0;
				selected.set(url, "pending");
				const response = fetch(url);
				response.catch(() => {});
				asked.push([url, response]);
			}
			// Asked for together, taken in order: which picture does not fit is then the last one, not the slowest.
			void (async () => {
				for (const [url, response] of asked) await settle(url, response);
			})();
		},
	};
}
