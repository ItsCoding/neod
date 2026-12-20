import { PASTE, PasteResult } from "@neo/shared";
import { shellQuote } from "@/features/files/paths";
import { formatBytes } from "@/lib/format";
import { getCsrfToken } from "@/lib/session";

/** An upload the server refused or that broke off. `status` 0: the request never got an answer. */
export class PasteError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = "PasteError";
	}
}

/** The files of a paste or a drop. Some browsers fill `items` only. */
export function filesOf(data: DataTransfer | null | undefined): File[] {
	if (!data) return [];
	const files = Array.from(data.files ?? []);
	if (files.length > 0) return files;
	return Array.from(data.items ?? [])
		.filter((item) => item.kind === "file")
		.map((item) => item.getAsFile())
		.filter((file): file is File => file !== null);
}

/** Whether a drag carries files (the drop itself has them; a drag only says so). */
export function dragHasFiles(data: DataTransfer | null | undefined): boolean {
	return Array.from(data?.types ?? []).includes("Files");
}

/** Whether clipboard text is just the name of the file it came with: the name, its base name, or a path ending in it. */
export function namesFile(text: string, fileName: string): boolean {
	const t = text.trim();
	const name = fileName.split(/[\\/]/).pop() ?? "";
	if (t === "" || name === "") return false;
	const dot = name.lastIndexOf(".");
	const base = dot > 0 ? name.slice(0, dot) : name;
	return (
		t === name ||
		t === base ||
		t.endsWith(`/${name}`) ||
		t.endsWith(`\\${name}`)
	);
}

/** The name of a file as a toast shows it: short, with nothing a terminal or a toast could misread. */
export function labelOf(file: Pick<File, "name">): string {
	const base = file.name.split(/[\\/]/).pop() ?? "";
	const clean = [...base]
		.map((char) => (/^[\p{L}\p{N} ._()-]$/u.test(char) ? char : "_"))
		.join("")
		.trim();
	const cut = [...clean].slice(0, 40).join("");
	return cut === "" ? "file" : cut;
}

/** Why these files cannot be sent, or null. The server checks the same limits again. */
export function pasteProblem(files: readonly File[]): string | null {
	if (files.length > PASTE.MAX_FILES) {
		return `At most ${PASTE.MAX_FILES} files at a time (you chose ${files.length})`;
	}
	for (const file of files) {
		if (file.size === 0) {
			return `${labelOf(file)} is empty (or a folder, which cannot be pasted)`;
		}
		if (file.size > PASTE.MAX_FILE_BYTES) {
			return `${labelOf(file)} is larger than ${formatBytes(PASTE.MAX_FILE_BYTES)}`;
		}
	}
	return null;
}

/** What a path needs in front of a shell: nothing for the usual characters, `'` quoting for anything else. */
const PLAIN = /^[A-Za-z0-9_@%+=:,./-]+$/;
export const pathWord = (path: string): string =>
	PLAIN.test(path) ? path : shellQuote(path);

/**
 * The text to paste into the session: the paths shell-safe, separated by a space, with a trailing space (no Enter: the
 * owner finishes the line). A plain path stays a plain path, which is what Claude Code recognises as a file to attach.
 */
export const pastePaths = (paths: readonly string[]): string =>
	`${paths.map(pathWord).join(" ")} `;

/** `POST /api/terminal/:id/paste`: the file is the body. Resolves with the path on the session's machine. */
export async function uploadPasteFile(input: {
	sessionId: string;
	device: string;
	file: File;
	signal?: AbortSignal;
}): Promise<PasteResult> {
	const token = getCsrfToken();
	const query = new URLSearchParams({
		device: input.device,
		name: input.file.name.slice(0, 200),
	});
	let response: Response;
	try {
		response = await fetch(`${PASTE.path(input.sessionId)}?${query}`, {
			method: "POST",
			headers: {
				"content-type": "application/octet-stream",
				...(token ? { "x-neo-csrf": token } : {}),
			},
			body: input.file,
			signal: input.signal,
		});
	} catch {
		throw new PasteError("The connection broke off", 0);
	}
	if (!response.ok) {
		let message = `The upload failed (${response.status})`;
		try {
			const body = (await response.json()) as { error?: unknown };
			if (typeof body.error === "string") message = body.error;
		} catch {
			// Not JSON (a proxy's page): the status says enough.
		}
		throw new PasteError(message, response.status);
	}
	try {
		return PasteResult.parse(await response.json());
	} catch {
		throw new PasteError(
			"The server's answer was not understood",
			response.status,
		);
	}
}
