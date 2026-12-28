import { repoUrl } from "@neo/shared";
import { describe, expect, it } from "vitest";
import type { LinkView } from "../internal-protocol.js";
import { ASSETS, STYLE_PATH } from "./assets.js";
import {
	linkPage,
	NEUTRAL_PAGE,
	neutralPage,
	passwordPage,
	roomPage,
} from "./pages.js";

const UNTIL = Date.UTC(2027, 0, 2, 12);

type Download = Extract<LinkView, { kind: "download" }>;

const fileView = (name: string): Download => ({
	kind: "download",
	title: name,
	expiresAt: UNTIL,
	item: {
		id: "i1",
		name,
		kind: "file",
		size: 4_100_000,
		files: [],
		moreFiles: 0,
	},
});

const roomView: Extract<LinkView, { kind: "room" }> = {
	kind: "room",
	title: "Birthday <pictures>",
	expiresAt: UNTIL,
	remainingBytes: 1000,
	directAllowed: true,
};

describe("public Drop pages", () => {
	it("say that a file is still being uploaded, and offer to look again", () => {
		const page = linkPage("en", "/l/x", {
			kind: "pending",
			title: "<film>.mp4",
			expiresAt: UNTIL,
		});
		expect(page).toContain("&lt;film&gt;.mp4");
		expect(page).toContain("This file is still being uploaded.");
		expect(page).toContain('href="/l/x/again"');
		expect(page).toContain("Available until Saturday, 2 January.");
		expect(page).not.toContain("/item/");
		expect(page).not.toContain("<script");
	});

	it("carry a Source link to the repository on every page (AGPL section 13), with no version", () => {
		const link = (word: string) =>
			`<a href="${repoUrl()}" rel="noopener noreferrer">${word}</a>`;
		expect(NEUTRAL_PAGE).toContain(link("Source"));
		expect(passwordPage("en", "/l/x", false)).toContain(link("Source"));
		expect(neutralPage("de")).toContain(link("Quellcode"));
	});

	it("say what a download is, how large, and until when, with one button", () => {
		const page = linkPage("en", "/l/x", fileView("Holiday photos.zip"));
		expect(page).toContain('<html lang="en">');
		expect(page).toContain("<h1>Holiday photos.zip</h1>");
		expect(page).toContain("ZIP file · 4.1 MB");
		expect(page).toContain('href="/l/x/item/i1/content"');
		expect(page).toContain("Download</a>");
		expect(page).toContain("Available until Saturday, 2 January.");
		const german = linkPage("de", "/l/x", fileView("Holiday photos.zip"));
		expect(german).toContain('<html lang="de">');
		expect(german).toContain("ZIP-Datei · 4,1 MB");
		expect(german).toContain("Herunterladen</a>");
		expect(german).toContain("Verfügbar bis Samstag, 2. Januar.");
	});

	it.each([
		["beach.JPG", "Picture", "Bild"],
		["walk.mp4", "Video", "Video"],
		["song.flac", "Audio", "Audio"],
		["Invoice.pdf", "PDF", "PDF"],
		["notes.txt", "File", "Datei"],
		["jpg", "File", "Datei"],
	])("call %s by its kind", (name, en, de) => {
		expect(linkPage("en", "/l/x", fileView(name))).toContain(`${en} · `);
		expect(linkPage("de", "/l/x", fileView(name))).toContain(`${de} · `);
	});

	it("show a picture or a video only when neod says so, with the name made safe", () => {
		const shown = (preview?: "image" | "video") => {
			const view = fileView('a"b.jpg');
			return linkPage("en", "/l/x", {
				...view,
				item: { ...view.item, preview },
			});
		};
		expect(shown()).not.toContain("/view");
		expect(shown("image")).toContain(
			'<img class="preview" src="/l/x/item/i1/view" alt="a&quot;b.jpg">',
		);
		expect(shown("video")).toContain(
			'<video class="preview" src="/l/x/item/i1/view" controls playsinline',
		);
		expect(shown("video")).toContain('href="/l/x/item/i1/content"');
	});

	it("list a folder's files with their sizes, how many more there are, and one button for all", () => {
		const view: Download = {
			kind: "download",
			title: "Trip",
			expiresAt: UNTIL,
			item: {
				id: "i2",
				name: "Trip",
				kind: "folder",
				size: 52_000_000,
				files: [{ path: "day-1/<beach>.jpg", size: 4_100_000 }],
				moreFiles: 2,
			},
		};
		const page = linkPage("de", "/l/x", view);
		expect(page).toContain("3 Dateien · 52 MB");
		expect(page).toContain("day-1/&lt;beach&gt;.jpg");
		expect(page).toContain("4,1 MB");
		expect(page).toContain("und 2 weitere");
		expect(page).toContain('href="/l/x/item/i2/zip"');
		expect(page).toContain("Alle herunterladen");
	});

	it("ask for the password in the guest's language, and say when it was wrong", () => {
		expect(passwordPage("en", "/l/x", false)).toContain(
			"Enter the password you were given.",
		);
		expect(passwordPage("en", "/l/x", false)).not.toContain('role="alert"');
		const wrong = passwordPage("de", "/l/x", true);
		expect(wrong).toContain("Passwort nötig");
		expect(wrong).toContain("Das Passwort stimmt nicht.");
		expect(wrong).toContain('action="/l/x/password"');
	});

	it("give the reasons a link may not open, the same for every case", () => {
		expect(NEUTRAL_PAGE).toBe(neutralPage("en"));
		expect(neutralPage("en")).toContain("This link cannot be opened.");
		expect(neutralPage("en")).toContain(
			"Ask the person who sent it for a new link.",
		);
		expect(neutralPage("de")).toContain("Dieser Link lässt sich nicht öffnen.");
		expect(neutralPage("de")).not.toContain("<script");
	});

	it("ask a guest of a room for a name, with the room's title as text", () => {
		const page = roomPage("de", "/r/x", roomView);
		expect(page).toContain("Birthday &lt;pictures&gt;");
		expect(page).toContain("Alle hier können bis Samstag, 2. Januar, Dateien");
		expect(page).toContain("Raum betreten");
		expect(page).toContain('placeholder="Gast"');
		expect(page).toContain("Eine Datei direkt an jemanden senden");
	});

	it("tell a guest who may send files up to what size and until when", () => {
		const page = linkPage("en", "/l/x", {
			kind: "upload",
			title: "Photos from the trip",
			expiresAt: UNTIL,
			remainingBytes: 2_000_000_000,
		});
		expect(page).toContain("Up to 2.0 GB, until Saturday, 2 January.");
		expect(page).toContain("Choose files to send");
		expect(page).toContain('data-remaining="2000000000"');
	});

	it("have no inline script and no inline style, and take their icons from the style sheet", () => {
		for (const page of [
			linkPage("en", "/l/x", fileView("a.zip")),
			roomPage("en", "/r/x", roomView),
			passwordPage("en", "/l/x", true),
			neutralPage("de"),
		]) {
			expect(page).not.toMatch(/ style=|<style|<script(?! src=)/);
			const icons = [...page.matchAll(/class="i i-([a-z-]+)"/g)].map(
				(m) => m[1],
			);
			expect(icons.length).toBeGreaterThan(0);
			const css = ASSETS[STYLE_PATH]?.body.toString("utf8") ?? "";
			for (const name of icons) expect(css).toContain(`.i-${name} {`);
		}
	});
});
