import { ICloudSummary } from "@neo/shared";

// What the worker counted of the archive (`apps/server/icloud/summary.py`), read into the shape the page takes. Everything in it
// is data from a container and from the owner's own iCloud: counts are counts or 0, names are one line of plain text, and anything
// this does not know is dropped. It never throws; a summary that is not one is `undefined` and the page shows what it has.

const MAX_NAME = 100;
const MAX_LIST = 20;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** One line of plain text, at most 100 UTF-16 units (what the page's schema counts), never half of a surrogate pair. */
export function cleanName(text: string): string {
	const line = text
		.replace(/\s/gu, " ")
		.replace(CONTROL, "")
		.replace(/ {2,}/g, " ")
		.trim();
	if (line.length <= MAX_NAME) return line;
	let end = MAX_NAME;
	const last = line.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end -= 1;
	return line.slice(0, end).trimEnd();
}

type Raw = Record<string, unknown>;

const record = (value: unknown): Raw | null =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Raw)
		: null;

const count = (value: unknown): number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: 0;

const names = (value: unknown): string[] =>
	Array.isArray(value)
		? value
				.filter((name): name is string => typeof name === "string")
				.map(cleanName)
				.filter((name) => name !== "")
				.slice(0, MAX_LIST)
		: [];

function photoPart(value: unknown) {
	const raw = record(value);
	return raw
		? {
				items: count(raw.items),
				fresh: count(raw.fresh),
				bytes: count(raw.bytes),
			}
		: undefined;
}

function drive(value: unknown) {
	const raw = record(value);
	if (!raw) return undefined;
	const top = Array.isArray(raw.top) ? raw.top : [];
	return {
		folders: count(raw.folders),
		files: count(raw.files),
		fresh: count(raw.fresh),
		bytes: count(raw.bytes),
		top: top
			.flatMap((entry) => {
				const folder = record(entry);
				return folder
					? [
							{
								name:
									typeof folder.name === "string" ? cleanName(folder.name) : "",
								files: count(folder.files),
								bytes: count(folder.bytes),
							},
						]
					: [];
			})
			.slice(0, MAX_LIST),
		topCount: count(raw.topCount),
	};
}

/** The summary of a `done` event, or `undefined` when the worker said none (an older one) or it is not one. */
export function cleanSummary(value: unknown): ICloudSummary | undefined {
	const raw = record(value);
	if (!raw) return undefined;
	const albums = record(raw.albums);
	const shared = record(raw.sharedAlbums);
	const sharedPart = photoPart(raw.sharedAlbums);
	const out = {
		photos: photoPart(raw.photos),
		sharedLibrary: photoPart(raw.sharedLibrary),
		hidden: photoPart(raw.hidden),
		sharedAlbums:
			sharedPart && shared
				? { ...sharedPart, albums: count(shared.albums) }
				: undefined,
		albums: albums
			? { count: count(albums.count), names: names(albums.names) }
			: undefined,
		favorites: "favorites" in raw ? count(raw.favorites) : undefined,
		drive: drive(raw.drive),
	};
	// a key that is absent, not `undefined`: the schema is strict about what it holds
	const kept = Object.fromEntries(
		Object.entries(out).filter(([, part]) => part !== undefined),
	);
	const parsed = ICloudSummary.safeParse(kept);
	return parsed.success ? parsed.data : undefined;
}
