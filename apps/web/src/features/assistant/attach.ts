// The composer's files: the list of files waiting for a send, what may be sent, and how a picture is made smaller before it goes.
// The reducer and the checks are pure; `shrinkPicture` draws a picture on a canvas in the browser.
// The bounds are the ones the server keeps (A2's attachments), so a file this page lets through is one the server takes.
// The server still decides: a refused upload shows the server's own sentence.

import { formatBytes } from "@/lib/format";

export const ATTACH = {
	/** Files a message may carry. */
	perMessage: 5,
	/** A picture after `shrinkPicture` (the server's bound). */
	imageBytes: 2 * 1024 * 1024,
	/** Any other file. */
	fileBytes: 10 * 1024 * 1024,
	/** A picture bigger than this is not even tried: shrinking it would need more memory than a tab should spend. */
	pictureSourceBytes: 40 * 1024 * 1024,
} as const;

export type AttachLimits = {
	/** Files a message may carry. */
	perMessage: number;
	/** A picture after `shrinkPicture`. */
	imageBytes: number;
	/** Any other file. */
	fileBytes: number;
};

/** What the server says its limits are (`assistant.config`), for the page to apply; `ATTACH` is what it assumes before that. */
export const tooMany = (limits: AttachLimits = ATTACH) =>
	`A message can hold at most ${limits.perMessage} files.`;
export const TOO_MANY = tooMany();
/** What the file input offers: the picture types, and the documents and text files the Assistant reads. */
export const ACCEPT =
	"image/png,image/jpeg,image/gif,image/webp,.pdf,.txt,.md,.csv,.json,.log";

const LONGEST_SIDE = 1568;
/** The header that carries a file's name: percent-encoded, at most 400 characters (the server's bound). */
const NAME_HEADER_CHARS = 400;
const NAME_CHARS = 120;
const PICTURE_KINDS = new Set(["png", "jpeg", "gif", "webp"]);
const PICTURE_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a file is, as the server reads it from its bytes. */
export type Kind = "png" | "jpeg" | "gif" | "webp" | "pdf" | "text";
const KINDS: readonly string[] = ["png", "jpeg", "gif", "webp", "pdf", "text"];
export const isKind = (value: string): value is Kind => KINDS.includes(value);

/** A file the server holds: what the upload answered. */
export type Filed = { id: string; name: string; kind: Kind; bytes: number };

/** A file the owner picked, until a send takes it. Its state is the upload's. */
export type Waiting =
	| { key: string; name: string; bytes: number; state: "uploading" }
	| {
			key: string;
			name: string;
			bytes: number;
			state: "uploaded";
			file: Filed;
			/** A preview address for a picture (an object URL, never a remote address). */
			preview?: string;
	  }
	| {
			key: string;
			name: string;
			bytes: number;
			state: "failed";
			problem: string;
	  };

export type WaitingAction =
	| {
			type: "added";
			items: { key: string; name: string; bytes: number }[];
	  }
	| { type: "uploaded"; key: string; file: Filed; preview?: string }
	| { type: "failed"; key: string; problem: string }
	| { type: "removed"; key: string }
	| { type: "cleared" };

/** The waiting list after one action. An action on a key the list does not hold changes nothing. */
export function waitingReducer(
	list: Waiting[],
	action: WaitingAction,
): Waiting[] {
	switch (action.type) {
		case "added":
			return [
				...list,
				...action.items.map((item) => ({
					...item,
					state: "uploading" as const,
				})),
			];
		case "uploaded":
			return list.map(
				(item): Waiting =>
					item.key === action.key
						? {
								key: item.key,
								name: item.name,
								bytes: item.bytes,
								state: "uploaded",
								file: action.file,
								...(action.preview ? { preview: action.preview } : {}),
							}
						: item,
			);
		case "failed":
			return list.map(
				(item): Waiting =>
					item.key === action.key
						? {
								key: item.key,
								name: item.name,
								bytes: item.bytes,
								state: "failed",
								problem: action.problem,
							}
						: item,
			);
		case "removed":
			return list.filter((item) => item.key !== action.key);
		case "cleared":
			return [];
	}
}

/** Something may be sent: a text or a file, and no file is still uploading or has failed. */
export const canSend = (list: Waiting[], text: string): boolean =>
	(text.trim() !== "" || list.length > 0) &&
	list.every((item) => item.state === "uploaded");

/** Adding these would make more than the most a message holds. */
export const over = (
	list: Waiting[],
	files: readonly unknown[],
	limits: AttachLimits = ATTACH,
): boolean => list.length + files.length > limits.perMessage;

/** The files the server holds, of a list whose every file is uploaded (the caller checks `canSend` first). */
export const filedOf = (list: Waiting[]): Filed[] =>
	list.flatMap((item) => (item.state === "uploaded" ? [item.file] : []));

/** A picture kind is shown inline; every other kind is a file to download. */
export const isPicture = (kind: string): boolean => PICTURE_KINDS.has(kind);

const isPictureFile = (file: { type: string }): boolean =>
	PICTURE_TYPES.has(file.type);

/** A size as the chip shows it: kilobytes, or megabytes with one decimal. */
export const sizeText = (bytes: number): string => formatBytes(bytes);

export type FilePlan = {
	/** Files to upload now. */
	take: File[];
	/** Files refused before any upload, each with the sentence shown to the owner. */
	refused: { name: string; reason: string }[];
	/** Said once when the count was over (the first files that fit are taken). */
	notice: string | null;
};

/**
 * What to do with files the owner picked, pasted or dropped, before anything is uploaded: the count (the first files that fit
 * are taken and the owner is told why) and the size of each (a file over its bound is never sent). The bounds are the server's.
 */
export function planFiles(
	waitingCount: number,
	picked: readonly File[],
	limits: AttachLimits = ATTACH,
): FilePlan {
	const room = Math.max(0, limits.perMessage - waitingCount);
	const take: File[] = [];
	const refused: FilePlan["refused"] = [];
	for (const file of picked.slice(0, room)) {
		const bound = isPictureFile(file)
			? ATTACH.pictureSourceBytes
			: limits.fileBytes;
		if (file.size > bound) {
			refused.push({
				name: file.name,
				reason: `${file.name} is over ${sizeText(bound)}.`,
			});
			continue;
		}
		take.push(file);
	}
	return {
		take,
		refused,
		notice: picked.length > room ? tooMany(limits) : null,
	};
}

/** A picture that is still over the bound after `shrinkPicture` (a GIF is never shrunk): refused before the upload with a sentence of its own. */
export function afterFit(
	name: string,
	blob: Blob,
	limits: AttachLimits = ATTACH,
): string | null {
	const bound = isPictureFile(blob) ? limits.imageBytes : limits.fileBytes;
	return blob.size > bound
		? `${name} is still over ${sizeText(bound)} after shrinking.`
		: null;
}

/**
 * The address of an attachment, built from its id only. An id that is not a UUID has no address: the file is shown as text.
 * Nothing else of a stored file (its name, its kind) goes into an address.
 */
export const attachmentHref = (id: string): string | undefined =>
	UUID.test(id) ? `/api/assistant/attachments/${id}` : undefined;

/**
 * The value of the x-file-name header: the name cut to what the server keeps, percent-encoded. Characters are taken whole,
 * so the encoded value never ends in half of one. An empty name is sent as "file".
 */
export function headerName(name: string): string {
	let kept = "";
	for (const char of Array.from(name).slice(0, NAME_CHARS)) {
		if (encodeURIComponent(kept + char).length > NAME_HEADER_CHARS) break;
		kept += char;
	}
	return encodeURIComponent(kept) || "file";
}

/** The sentence of a refusal answer: the server's own `error` text if it sent one. */
export function refusalText(answer: unknown, fallback: string): string {
	if (typeof answer === "object" && answer !== null && "error" in answer) {
		const text = (answer as { error: unknown }).error;
		if (typeof text === "string" && text.trim() !== "") return text;
	}
	return fallback;
}

/**
 * A picture as it is sent. A PNG, JPEG or WebP whose longest side is over 1,568 pixels, or that is over 2 MiB, is drawn on a canvas
 * (on white, so a transparent picture keeps no black) and written as JPEG at quality 0.85, and at 0.7 when that is still over 2 MiB.
 * A GIF and every other file is passed on as it is, and so is a picture the browser cannot read: the server then says what it is.
 */
export async function shrinkPicture(
	file: Blob,
	limits: AttachLimits = ATTACH,
): Promise<Blob> {
	if (!["image/png", "image/jpeg", "image/webp"].includes(file.type))
		return file;
	let picture: ImageBitmap;
	try {
		picture = await createImageBitmap(file);
	} catch {
		return file;
	}
	const longest = Math.max(picture.width, picture.height);
	if (longest <= LONGEST_SIDE && file.size <= limits.imageBytes) {
		picture.close();
		return file;
	}
	const scale = Math.min(1, LONGEST_SIDE / longest);
	const width = Math.max(1, Math.round(picture.width * scale));
	const height = Math.max(1, Math.round(picture.height * scale));
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	const context = canvas.getContext("2d");
	if (!context) {
		picture.close();
		return file;
	}
	context.fillStyle = "white";
	context.fillRect(0, 0, width, height);
	context.drawImage(picture, 0, 0, width, height);
	picture.close();
	const jpeg = (quality: number) =>
		new Promise<Blob | null>((resolve) =>
			canvas.toBlob(resolve, "image/jpeg", quality),
		);
	const first = await jpeg(0.85);
	if (!first) return file;
	if (first.size <= limits.imageBytes) return first;
	return (await jpeg(0.7)) ?? first;
}
