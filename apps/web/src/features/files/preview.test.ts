import type { FileEntry } from "@neo/shared";
import { describe, expect, it, vi } from "vitest";
import { previewUrl } from "./paths";
import { isIOS, openInTab, previewSiblings } from "./preview";

const IPHONE =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";
const MAC =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";
const WINDOWS =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36";

describe("isIOS", () => {
	it("knows an iPhone, and an iPad that calls itself a Macintosh", () => {
		expect(isIOS(IPHONE, 5)).toBe(true);
		expect(isIOS(MAC, 5)).toBe(true);
		expect(isIOS(MAC, 0)).toBe(false);
		expect(isIOS(WINDOWS, 0)).toBe(false);
		expect(isIOS(WINDOWS, 10)).toBe(false);
	});
});

const entry = (name: string, extra: Partial<FileEntry> = {}): FileEntry => ({
	name,
	type: "file",
	size: 1,
	mtime: 0,
	mode: 0o644,
	link: null,
	...extra,
});

describe("previewSiblings", () => {
	it("is the files the dialog can show, in the order given", () => {
		const entries = [
			entry("a.png"),
			entry("b.txt"),
			entry("c.pdf"),
			entry("sub", { type: "dir" }),
			entry("d.md"),
			entry("e.mp4"),
			entry("f.png", {
				type: "symlink",
				link: { target: "sub", kind: "dir" },
			}),
		];
		expect(previewSiblings("/d", entries)).toEqual([
			"/d/a.png",
			"/d/d.md",
			"/d/e.mp4",
		]);
	});
});

describe("openInTab", () => {
	it("clicks a link to a new tab that keeps the referrer", () => {
		const clicked: HTMLAnchorElement[] = [];
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(function (this: HTMLAnchorElement) {
				clicked.push(this);
			});
		openInTab("/api/files/preview?path=%2Fa.pdf");
		expect(clicked).toHaveLength(1);
		expect(clicked[0]?.target).toBe("_blank");
		// `noreferrer` would be refused by the server's gate
		expect(clicked[0]?.rel).toBe("noopener");
		expect(clicked[0]?.getAttribute("href")).toBe(
			"/api/files/preview?path=%2Fa.pdf",
		);
		expect(clicked[0]?.isConnected).toBe(false);
		click.mockRestore();
	});
});

it("previewUrl names the file, and the machine's session", () => {
	expect(previewUrl("/a b.png", { session: "s1" })).toBe(
		"/api/files/preview?path=%2Fa%20b.png&session=s1",
	);
	expect(previewUrl("/a.png")).toBe("/api/files/preview?path=%2Fa.png");
});
