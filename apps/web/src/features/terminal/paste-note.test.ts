import { NOTE_COPY } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { notePaste, withPaths } from "./paste-note";

const DATA = "data:image/png;base64,iVBORw0KGgo=";
const img = (line: string, src = DATA) =>
	`<img data-neo-image-line="${line}" src="${src}" alt="shot">`;

describe("notePaste", () => {
	it("HTML without the mark is none of ours", () => {
		expect(notePaste(`<p><img src="${DATA}"></p>`)).toBeNull();
		expect(notePaste("")).toBeNull();
		expect(notePaste("<p>data-neo-image-line</p>")).toBeNull();
	});

	it("reads each marked picture as a file with its line", async () => {
		const found = notePaste(
			`<div>${img("1")}${img("4", "data:image/jpeg;base64,/9j/")}</div>`,
		);
		expect(found?.leftOut).toEqual({ kind: 0, limit: 0 });
		expect(found?.pictures.map((p) => [p.line, p.file.name])).toEqual([
			[1, "picture-1.png"],
			[4, "picture-2.jpg"],
		]);
		expect(found?.pictures[0]?.file.type).toBe("image/png");
		const first = found?.pictures[0]?.file ?? new File([], "none");
		const head = new Uint8Array(await first.arrayBuffer()).slice(1, 4);
		expect(String.fromCharCode(...head)).toBe("PNG");
	});

	it("takes only data: pictures of the four kinds", () => {
		const found = notePaste(
			[
				img("0", "https://example.com/x.png"),
				img("1", "data:image/svg+xml;base64,PHN2Zz4="),
				img("2", "data:image/png,plain"),
				img("3", "data:text/html;base64,PGI+"),
				img("4", "data:image/png;base64,***"),
				img("x"),
				img("-1"),
				img("5", "data:image/webp;base64,UklGRg=="),
			].join(""),
		);
		expect(found?.pictures.map((p) => p.line)).toEqual([5]);
		expect(found?.leftOut).toEqual({ kind: 7, limit: 0 });
	});

	it("keeps to 10 pictures and 20 MB", () => {
		const eleven = notePaste(
			Array.from({ length: 11 }, (_, i) => img(String(i))).join(""),
		);
		expect(eleven?.pictures).toHaveLength(NOTE_COPY.MAX_IMAGES);
		expect(eleven?.leftOut).toEqual({ kind: 0, limit: 1 });
		const huge = `data:image/png;base64,${"A".repeat(Math.ceil((NOTE_COPY.MAX_BYTES * 4) / 3) + 8)}`;
		const big = notePaste(img("0", huge) + img("1"));
		expect(big?.pictures.map((p) => p.line)).toEqual([1]);
		expect(big?.leftOut).toEqual({ kind: 0, limit: 1 });
		const icon = notePaste(img("0", "data:image/x-icon;base64,AAAB"));
		expect(icon?.leftOut).toEqual({ kind: 1, limit: 0 });
	});

	it("runs nothing of the HTML", () => {
		const found = notePaste(
			`<img src="x" onerror="window.pwned=1">${img("0")}<script>window.pwned=1</script>`,
		);
		expect(found?.pictures).toHaveLength(1);
		expect((window as { pwned?: number }).pwned).toBeUndefined();
	});
});

describe("withPaths", () => {
	const text = "Look\n[Image: a.png]\nand\n[Image: b]\n";

	it("puts each path on the line it stands for, shell-quoted, with no Enter at the end", () => {
		expect(
			withPaths(text, [
				{ line: 1, path: "/p/a.png" },
				{ line: 3, path: "/h/a b/b.png" },
			]),
		).toBe("Look\n/p/a.png\nand\n'/h/a b/b.png'");
	});

	it("keeps the line of a picture that did not arrive", () => {
		expect(withPaths(text, [{ line: 3, path: "/p/b.png" }])).toBe(
			"Look\n[Image: a.png]\nand\n/p/b.png",
		);
	});

	it("appends a path whose line is not a picture's line to the last line: a new line would run what stands before it", () => {
		expect(
			withPaths("rm -rf\r\n[Image: a]", [
				{ line: 0, path: "/p/x.png" },
				{ line: 9, path: "/p/y.png" },
				{ line: 1, path: "/p/a.png" },
			]),
		).toBe("rm -rf\n/p/a.png /p/x.png /p/y.png");
		expect(withPaths("rm -rf", [{ line: 7, path: "/p/x.png" }])).toBe(
			"rm -rf /p/x.png",
		);
		expect(withPaths("", [{ line: 0, path: "/p/x.png" }])).toBe("/p/x.png");
	});
});
