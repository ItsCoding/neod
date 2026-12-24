import type { FileEntry } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	type EntryContext,
	type EntryMenuRow,
	EVERYTHING,
	entryActions,
} from "./entry-actions";
import { iconOf } from "./entry-icon";

const entry = (
	name: string,
	type: FileEntry["type"],
	link: FileEntry["link"] = null,
): FileEntry => ({ name, type, size: 1, mtime: 0, mode: 0o644, link });

const FOLDER = entry("docs", "dir");
const TEXT = entry("notes.txt", "file");
const PICTURE = entry("pic.png", "file");
const ZIP = entry("a.zip", "file");
const TO_FOLDER = entry("to-dir", "symlink", { target: "docs", kind: "dir" });
const TO_FILE = entry("to-file", "symlink", {
	target: "notes.txt",
	kind: "file",
});
const BROKEN = entry("gone", "symlink", { target: "x", kind: "broken" });
const SOCKET = entry("sock", "other");

/** A host page that may be changed and offers nothing of its own. */
const PLAIN: EntryContext = {
	frozen: false,
	readOnly: false,
	pinned: false,
	shareLink: false,
	openInTerminal: false,
};
const OFFERS = { ...PLAIN, shareLink: true, openInTerminal: true };
const FROZEN = { ...OFFERS, frozen: true, readOnly: true };
const WATCHING = { ...OFFERS, readOnly: true };
const PINNED = { ...OFFERS, pinned: true };
const NOTHING_MORE = {
	...OFFERS,
	capabilities: {
		zip: false,
		extract: false,
		copy: false,
		search: false,
		folderSize: false,
	},
};

/** The labels in order; "(off)" marks one that is greyed out, "|" is the divider. */
const shown = (rows: EntryMenuRow[]) =>
	rows.map((row) =>
		"divider" in row ? "|" : `${row.label}${row.disabled ? " (off)" : ""}`,
	);

const TABLE: [string, FileEntry, EntryContext, string][] = [
	[
		"a folder that can become a favorite",
		FOLDER,
		{ ...PLAIN, favorite: "add" },
		"Open, Add to Favorites, Download as zip, Info, Move to…, Copy to…, Rename, Copy path, |, Delete",
	],
	[
		"a favorite folder",
		FOLDER,
		{ ...PLAIN, favorite: "remove" },
		"Open, Remove from Favorites, Download as zip, Info, Move to…, Copy to…, Rename, Copy path, |, Delete",
	],
	[
		"a file, which no favorite is",
		TEXT,
		{ ...PLAIN, favorite: "add" },
		"Edit, Download, Info, Move to…, Copy to…, Rename, Copy path, |, Delete",
	],
	[
		"a folder",
		FOLDER,
		PLAIN,
		"Open, Download as zip, Info, Move to…, Copy to…, Rename, Copy path, |, Delete",
	],
	[
		"a folder, with a page that shares and opens terminals",
		FOLDER,
		OFFERS,
		"Open, Download as zip, Info, Move to…, Copy to…, Rename, Copy path, Share link, Open in terminal, |, Delete",
	],
	[
		"a text file",
		TEXT,
		OFFERS,
		"Edit, Download, Info, Move to…, Copy to…, Rename, Copy path, Share link, |, Delete",
	],
	[
		"a file that opens in the preview",
		PICTURE,
		PLAIN,
		"Open, Download, Info, Move to…, Copy to…, Rename, Copy path, |, Delete",
	],
	[
		"a zip",
		ZIP,
		PLAIN,
		"Edit, Download, Info, Extract…, Move to…, Copy to…, Rename, Copy path, |, Delete",
	],
	[
		"a link to a folder",
		TO_FOLDER,
		OFFERS,
		"Open, Info, Rename, Copy path, Open in terminal, |, Delete",
	],
	[
		"a link to a file",
		TO_FILE,
		OFFERS,
		"Edit, Download, Info, Rename, Copy path, |, Delete",
	],
	[
		"a broken link",
		BROKEN,
		OFFERS,
		"Edit (off), Info, Rename, Copy path, |, Delete",
	],
	[
		"a socket",
		SOCKET,
		OFFERS,
		"Edit (off), Info, Rename, Copy path, |, Delete",
	],
	["a folder, read-only", FOLDER, FROZEN, "Open, Download as zip, Info"],
	["a text file, read-only", TEXT, FROZEN, "Open, Download, Info"],
	["a zip, read-only", ZIP, FROZEN, "Open, Download, Info"],
	[
		"a zip, while only watching",
		ZIP,
		WATCHING,
		"Edit, Download, Info, Extract… (off), Move to… (off), Copy to… (off), Rename (off), Copy path, Share link, |, Delete (off)",
	],
	[
		"a file the page pins",
		TEXT,
		PINNED,
		"Edit, Download, Info, Move to… (off), Copy to…, Rename (off), Copy path, Share link, |, Delete (off)",
	],
	[
		"a zip where the place cannot zip, extract or copy",
		ZIP,
		NOTHING_MORE,
		"Edit, Download, Info, Move to…, Rename, Copy path, Share link, |, Delete",
	],
	[
		"a folder where the place cannot zip, extract or copy",
		FOLDER,
		NOTHING_MORE,
		"Open, Info, Move to…, Rename, Copy path, Open in terminal, |, Delete",
	],
];

describe("entryActions", () => {
	it.each(TABLE)("%s", (_, of, context, expected) => {
		expect(shown(entryActions(of, context)).join(", ")).toBe(expected);
	});

	it("takes a place to do everything unless it says otherwise", () => {
		expect(entryActions(ZIP, PLAIN)).toEqual(
			entryActions(ZIP, { ...PLAIN, capabilities: EVERYTHING }),
		);
	});

	// The host and a machine answer all five capabilities true; a saved server answers none of them.
	it.each([
		["a folder", FOLDER, ["Download as zip", "Copy to…", "Share link"]],
		["a text file", TEXT, ["Copy to…"]],
		["a zip", ZIP, ["Extract…", "Copy to…"]],
		["a link to a folder", TO_FOLDER, []],
	] as [string, FileEntry, string[]][])(
		"offers %s on a saved server everything but what it cannot do there",
		(_name, of, missing) => {
			const onHost = shown(entryActions(of, OFFERS));
			const onServer = shown(
				entryActions(of, {
					...NOTHING_MORE,
				}),
			);
			expect(onHost.filter((row) => !onServer.includes(row))).toEqual(missing);
			expect(onServer.filter((row) => !onHost.includes(row))).toEqual([]);
		},
	);

	it("says which command each row is, with its icon, key and danger", () => {
		expect(entryActions(TEXT, OFFERS)).toEqual([
			{ command: "open", label: "Edit", icon: "edit", disabled: false },
			{ command: "download", label: "Download", icon: "download" },
			{ command: "info", label: "Info", icon: "info" },
			{
				command: "move",
				label: "Move to…",
				icon: "arrow-right",
				disabled: false,
			},
			{ command: "copy", label: "Copy to…", icon: "copy", disabled: false },
			{
				command: "rename",
				label: "Rename",
				icon: "edit",
				kbd: "F2",
				disabled: false,
			},
			{ command: "copyPath", label: "Copy path", icon: "copy" },
			{ command: "shareLink", label: "Share link", icon: "link" },
			{ divider: true },
			{
				command: "delete",
				label: "Delete",
				icon: "trash",
				danger: true,
				kbd: "Del",
				disabled: false,
			},
		]);
		expect(entryActions(FOLDER, PLAIN)[0]).toEqual({
			command: "open",
			label: "Open",
			icon: "folder",
			disabled: false,
		});
		expect(entryActions(PICTURE, PLAIN)[0]).toMatchObject({ icon: "eye" });
	});
});

describe("iconOf", () => {
	it.each([
		[FOLDER, "folder"],
		[TO_FOLDER, "folder"],
		[TEXT, "file-text"],
		[TO_FILE, "link"],
		[BROKEN, "link"],
		[SOCKET, "circle-dot"],
	] as [FileEntry, string][])("%#", (of, icon) => {
		expect(iconOf(of)).toBe(icon);
	});
});
