import { FILES, type FileEntry } from "@neo/shared";
import { formatBytes } from "@/lib/format";

/** The folder that holds `path` (the root holds itself). */
export function parentOf(path: string): string {
	if (path === "/") return "/";
	const at = path.lastIndexOf("/");
	return at <= 0 ? "/" : path.slice(0, at);
}

export function baseName(path: string): string {
	return path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1);
}

export function joinPath(dir: string, name: string): string {
	return dir === "/" ? `/${name}` : `${dir}/${name}`;
}

/** `/a/b` gives `/`, `/a`, `/a/b`. */
export function ancestorsOf(path: string): string[] {
	const out = ["/"];
	if (path === "/") return out;
	let current = "";
	for (const part of path.slice(1).split("/")) {
		current = `${current}/${part}`;
		out.push(current);
	}
	return out;
}

/** Whether `path` is `root` or below it. */
export const isWithin = (path: string, root: string) =>
	root === "/" || path === root || path.startsWith(`${root}/`);

/** The folders from `/` to `path`; with a `root` the list starts there, and the root's crumb is called `rootLabel`. */
export function breadcrumbsOf(
	path: string,
	root?: string,
	rootLabel?: string,
): { name: string; path: string }[] {
	const all = ancestorsOf(path).map((p) => ({
		name: p === "/" ? "/" : baseName(p),
		path: p,
	}));
	if (root === undefined || !isWithin(path, root)) return all;
	const from = all.filter((crumb) => isWithin(crumb.path, root));
	if (rootLabel !== undefined && from[0])
		from[0] = { name: rootLabel, path: root };
	return from;
}

/** A path as a person might type it into the address bar: relative to `base`, with `~` for the home folder. */
export function resolveTyped(
	input: string,
	base: string,
	home: string,
): string | null {
	let text = input.trim();
	if (text === "") return null;
	if (text === "~" || text.startsWith("~/")) text = `${home}${text.slice(1)}`;
	const absolute = text.startsWith("/") ? text : joinPath(base, text);
	const parts: string[] = [];
	for (const part of absolute.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
	}
	const out = `/${parts.join("/")}`;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
	return /[\u0000-\u001f\u007f]/.test(out) ? null : out;
}

/** Why `name` cannot be a file name, or null. */
export function nameProblem(name: string): string | null {
	if (name === "") return "Enter a name";
	if (name === "." || name === "..") return "That name is not allowed";
	if (name.includes("/")) return "A name cannot contain /";
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
	if (/[\u0000-\u001f\u007f-\u009f]/.test(name))
		return "A name cannot contain control characters";
	if (new TextEncoder().encode(name).length > 255)
		return "That name is too long";
	return null;
}

/** `'` quoting for a POSIX shell: nothing inside is special. */
export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The one byte formatter (`lib/format`, decimal units); the Docker stack file list reads it through this name. */
export const formatSize = formatBytes;

/** `rwxr-xr--` for the permission bits. */
export function formatMode(mode: number): string {
	const bits = "rwxrwxrwx";
	let out = "";
	for (let i = 0; i < 9; i++) out += mode & (0o400 >> i) ? bits[i] : "-";
	return out;
}

/** What says what an entry is; a list without the whole `FileEntry` has this much too. */
export type EntryKind = Pick<FileEntry, "type"> &
	Partial<Pick<FileEntry, "link">>;

/** Whether the entry is a folder, or a link to one: a click on it goes in. */
export const isFolder = (entry: EntryKind) =>
	entry.type === "dir" ||
	(entry.type === "symlink" && entry.link?.kind === "dir");

/** Is this file name a zip archive. */
export const isZip = (name: string) => /\.zip$/i.test(name);

/** Whether the entry is a file, or a link to one: a click on it opens the editor. */
export const isRegular = (entry: FileEntry) =>
	entry.type === "file" ||
	(entry.type === "symlink" && entry.link?.kind === "file");

export type SortKey = "name" | "size" | "mtime";

/** Folders first, then by the key; names compare the way a person reads them (numbers by value). */
export function sortEntries<
	T extends {
		name: string;
		size: number;
		mtime: number;
		// a volume's listing says "link" and "other"
		type: string;
		link?: FileEntry["link"];
	},
>(entries: readonly T[], key: SortKey, dir: "asc" | "desc"): T[] {
	const sign = dir === "asc" ? 1 : -1;
	const names = new Intl.Collator(undefined, {
		numeric: true,
		sensitivity: "base",
	});
	return [...entries].sort((a, b) => {
		const folders =
			Number(isFolder(b as EntryKind)) - Number(isFolder(a as EntryKind));
		if (folders !== 0) return folders;
		const byKey =
			key === "size"
				? a.size - b.size
				: key === "mtime"
					? a.mtime - b.mtime
					: 0;
		return (
			(byKey || names.compare(a.name, b.name) || (a.name < b.name ? -1 : 1)) *
			sign
		);
	});
}

/** Line ending a text uses: CRLF if most of its lines end that way. A textarea hands out LF only, so a save puts this back. */
export function eolOf(text: string): "\n" | "\r\n" {
	const crlf = (text.match(/\r\n/g) ?? []).length;
	if (crlf === 0) return "\n";
	const lf = (text.match(/\n/g) ?? []).length;
	return crlf * 2 >= lf ? "\r\n" : "\n";
}

export const toEditorText = (text: string) => text.replace(/\r\n/g, "\n");
export const fromEditorText = (text: string, eol: "\n" | "\r\n") =>
	eol === "\n" ? text : text.replace(/\n/g, "\r\n");

/** What names a place in the address of a download or a preview. */
type UrlWhere = { session?: string; server?: string; machine?: string };

const fileUrl = (route: string, path: string, where: UrlWhere) => {
	const whose = where.machine
		? `&machine=${encodeURIComponent(where.machine)}`
		: where.session
			? `&session=${encodeURIComponent(where.session)}`
			: where.server
				? `&server=${encodeURIComponent(where.server)}`
				: "";
	return `${route}?path=${encodeURIComponent(path)}${whose}`;
};

export const downloadUrl = (path: string, where: UrlWhere = {}) =>
	fileUrl("/api/files/download", path, where);

/** A file shown inline: an element's `src`, or a tab for a PDF. */
export const previewUrl = (path: string, where: UrlWhere = {}) =>
	fileUrl(FILES.PREVIEW_PATH, path, where);

/** The link of a prepared zip (`files.archivePrepare`): the ticket is the whole address, it is good once and for a minute. */
export const archiveUrl = (ticket: string) =>
	`/api/files/archive?ticket=${encodeURIComponent(ticket)}`;

/**
 * Whether `value` holds a control character (a newline, an escape, Ctrl-C, DEL) or a line separator. Quoting a path for a
 * shell does not neutralise these once they are typed into a pty (Ctrl-C interrupts the line, a newline runs the next
 * one), so a path that has one is not used for that and does not come in through an address.
 */
export const hasControlChars = (value: string): boolean =>
	/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
