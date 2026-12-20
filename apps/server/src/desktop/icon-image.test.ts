import { DESKTOP_ICON } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { fastestOf, gif, ico, jpeg, png, svg, webp } from "./icon-fixtures.js";
import { inspectIcon } from "./icon-image.js";

const kind = (buf: Buffer) => {
	const seen = inspectIcon(buf);
	return seen.ok ? seen.kind : `refused: ${seen.reason}`;
};

describe("inspectIcon: the type comes from the bytes", () => {
	test.each([
		["png", png()],
		["jpeg", jpeg()],
		["gif", gif()],
		["webp", webp()],
		["ico", ico()],
		["svg", svg()],
	] as const)("a plain %s is accepted", (name, buf) => {
		expect(kind(buf)).toBe(name);
	});

	test("the mime type is the one of the sniffed type", () => {
		const seen = inspectIcon(svg());
		expect(seen).toMatchObject({ ok: true, mime: "image/svg+xml" });
		expect(inspectIcon(ico())).toMatchObject({ mime: "image/x-icon" });
	});

	test("HTML, JavaScript and plain text served as 'icon.png' are refused", () => {
		for (const text of [
			"<!doctype html><html><body>login</body></html>",
			"<html><script>alert(1)</script></html>",
			"alert(document.cookie)",
			'{"a":1}',
			"",
		])
			expect(inspectIcon(Buffer.from(text)).ok).toBe(false);
	});

	test("a PNG with a script after its end (a polyglot) is refused", () => {
		const bad = png(16, 16, {
			trailing: Buffer.from("<script>alert(1)</script>"),
		});
		expect(kind(bad)).toMatch(/refused/);
	});

	test("a truncated picture is refused", () => {
		expect(inspectIcon(png().subarray(0, 40)).ok).toBe(false);
		expect(inspectIcon(gif().subarray(0, 20)).ok).toBe(false);
	});

	test("animated pictures are refused (APNG, GIF with frames)", () => {
		expect(kind(png(16, 16, { animated: true }))).toMatch(/Animated/);
		expect(kind(gif(16, 16, 2))).toMatch(/Animated/);
	});

	test("a huge picture is refused by its dimensions and by its size", () => {
		expect(kind(png(DESKTOP_ICON.MAX_SIDE + 1, 16))).toMatch(/too large/);
		expect(kind(png(100000, 100000))).toMatch(/too large/);
		expect(kind(jpeg(5000, 5000))).toMatch(/too large/);
		expect(kind(gif(2000, 10))).toMatch(/too large/);
		expect(kind(webp(2000, 10))).toMatch(/too large/);
		const big = Buffer.concat([png(), Buffer.alloc(DESKTOP_ICON.MAX_BYTES)]);
		expect(kind(big)).toMatch(/Too large/);
	});

	test("an icon whose picture lies outside the file is refused", () => {
		const bad = ico();
		bad.writeUInt32LE(5000, 14);
		expect(inspectIcon(bad).ok).toBe(false);
	});
});

describe("inspectIcon: the SVG policy", () => {
	test("an SVG with a script, an event handler, a link out or an animation is refused", () => {
		const bad = [
			'<script>alert(1)</script><circle r="1"/>',
			'<circle r="1" onload="alert(1)"/>',
			'<g onclick = "x()"><circle r="1"/></g>',
			'<foreignObject><body xmlns="http://www.w3.org/1999/xhtml"/></foreignObject>',
			'<a href="javascript:alert(1)"><circle r="1"/></a>',
			'<image href="https://evil.example/x.png"/>',
			'<image xlink:href="http://10.0.0.1/x.png"/>',
			'<use href="//evil.example/a.svg#x"/>',
			"<style>@import url(https://evil.example/a.css);</style>",
			'<circle r="1" style="fill:url(http://evil.example/a)"/>',
			'<circle r="1"><animate attributeName="r" to="5"/></circle>',
			'<svg:script xmlns:svg="http://www.w3.org/2000/svg">1</svg:script>',
		];
		for (const body of bad) {
			const seen = inspectIcon(svg(body));
			expect(seen.ok, body).toBe(false);
		}
	});

	test("an SVG with a doctype or entities is refused", () => {
		const entity = Buffer.from(
			'<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "aaaa">]><svg xmlns="http://www.w3.org/2000/svg">&a;</svg>',
		);
		expect(inspectIcon(entity).ok).toBe(false);
	});

	test("an SVG that is not an SVG (HTML with an svg inside) is refused", () => {
		expect(
			inspectIcon(
				Buffer.from("<html><svg xmlns='http://www.w3.org/2000/svg'/></html>"),
			).ok,
		).toBe(false);
	});

	test("an SVG that links inside itself and inlines a raster picture is accepted", () => {
		const ok = svg(
			'<defs><linearGradient id="g"/></defs><circle r="1" fill="url(#g)"/><use href="#g"/><image href="data:image/png;base64,iVBORw0KGgo="/>',
		);
		expect(inspectIcon(ok).ok).toBe(true);
	});

	test("the XML declaration: UTF-8 and ASCII only, a bounded length, a name after encoding=", () => {
		const open =
			'<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>';
		const reason = (decl: string) => {
			const seen = inspectIcon(Buffer.from(`${decl}${open}`));
			return seen.ok ? "accepted" : seen.reason;
		};
		for (const decl of [
			'<?xml version="1.0" encoding="UTF-8"?>',
			"<?xml version='1.0' encoding='utf-8' standalone='no'?>",
			'<?xml version="1.0" encoding = "us-ascii" ?>',
			'<?xml version="1.0"?>',
			"<?XML ENCODING=UTF-8?>",
		])
			expect(reason(decl), decl).toBe("accepted");
		for (const decl of [
			'<?xml version="1.0" encoding="ISO-2022-JP"?>',
			'<?xml encoding="utf-16"?>',
			"<?xml encoding=latin1?>",
			'<?xml encoding=""?>',
			'<?xml encoding="  "?>',
			"<?xml encoding=?>",
			"<?xml encoding?>",
			`<?xml version="${"1".repeat(300)}"?>`,
		])
			expect(reason(decl), decl).not.toBe("accepted");
	});
});

describe("inspectIcon: hostile bytes cost linear time", () => {
	const open = '<svg xmlns="http://www.w3.org/2000/svg">';
	const pathological = (size: number): [string, string][] => [
		["url( repeated", `${open}${"url(".repeat(size / 4)}</svg>`],
		[
			"url( then blanks",
			`${open}${"url(".repeat(1000)}${" ".repeat(size)}</svg>`,
		],
		["url(# repeated", `${open}${"url(#a) ".repeat(size / 8)}</svg>`],
		[
			"empty comments before the root",
			`${"<!---->".repeat(size / 7)}${open}</svg>`,
		],
		["<!-- repeated, never closed", `${"<!--".repeat(size / 4)}${open}</svg>`],
		["an xml declaration never closed", `<?xml ${"?".repeat(size)}`],
		["<?xml repeated", `${"<?xml ".repeat(size / 6)}${open}</svg>`],
		[
			"encoding= and blanks",
			`<?xml encoding=${" ".repeat(size)}?>${open}</svg>`,
		],
		[
			'encoding=" and blanks',
			`<?xml encoding="${" ".repeat(size)}"?>${open}</svg>`,
		],
		["encoding and blanks", `<?xml encoding${" ".repeat(size)}?>${open}</svg>`],
		[
			"blanks before encoding",
			`<?xml${" ".repeat(size)}encoding="utf-8"?>${open}</svg>`,
		],
		[
			"encoding= repeated",
			`<?xml ${" encoding=".repeat(size / 10)}?>${open}</svg>`,
		],
		["a huge version", `<?xml version="${"1".repeat(size)}"?>${open}</svg>`],
		[
			"a huge standalone",
			`<?xml standalone="${"x".repeat(size)}" encoding="utf-8"?>${open}</svg>`,
		],
		["doctype and blanks", `<!doctype${" ".repeat(size)}svg>${open}</svg>`],
		["doctype svg never closed", `<!doctype svg ${"a".repeat(size)}`],
		[
			"doctype svg repeated",
			`${"<!doctype svg [".repeat(size / 15)}${open}</svg>`,
		],
		["many href=", `${open}${" href=".repeat(size / 6)}</svg>`],
		["href= and blanks", `${open}<use href=${" ".repeat(size)}</svg>`],
		["many href with a quote", `${open}${' href="#'.repeat(size / 8)}</svg>`],
		[
			"many href with a single quote",
			`${open}${" href='#".repeat(size / 8)}</svg>`,
		],
		["one href never closed", `${open}<use href="${"#".repeat(size)}</svg>`],
		["many on", `${open}<g ${" on".repeat(size / 3)}/></svg>`],
		["on and letters", `${open}<g on${"a".repeat(size)}/></svg>`],
		[
			"on, letters and blanks",
			`${open}<g on${"a".repeat(10)}${" ".repeat(size)}/></svg>`,
		],
		["ona repeated", `${open}${" ona".repeat(size / 4)}</svg>`],
		["< repeated", `${open}${"<".repeat(size)}</svg>`],
		["< and a blank repeated", `${open}${"< ".repeat(size / 2)}</svg>`],
		["< and blanks", `${open}<${" ".repeat(size)}</svg>`],
		["< and a long name", `${open}<${"a".repeat(size)}</svg>`],
		["< and a name repeated", `${open}${"<a.b-c_d".repeat(size / 8)}</svg>`],
		["javascript and blanks", `${open}javascript${" ".repeat(size)}</svg>`],
		["javascript repeated", `${open}${"javascript".repeat(size / 10)}</svg>`],
		[
			"javascript and a blank repeated",
			`${open}${"javascript ".repeat(size / 11)}</svg>`,
		],
		[
			"data and blanks",
			`${open}data${" ".repeat(size)}:${" ".repeat(size)}</svg>`,
		],
		["data: repeated", `${open}${"data : ".repeat(size / 7)}</svg>`],
		["expression and blanks", `${open}expression${" ".repeat(size)}</svg>`],
		["quotes never closed", `${open}<g a="${`'"`.repeat(size / 2)}</svg>`],
		["backslashes", `${open}${"\\".repeat(size)}</svg>`],
		["upper case", `${open}${"URL(#A) ".repeat(size / 8)}</svg>`],
	];

	// 256 KB is the cap (a longer file is refused by size before it is read); 64 KB is a typical large icon.
	for (const size of [64 * 1024, DESKTOP_ICON.MAX_BYTES - 64]) {
		test.each(pathological(size))(
			`%s: under 150 ms for ${size / 1024} KB`,
			(_name, text) => {
				const buffer = Buffer.from(text).subarray(0, DESKTOP_ICON.MAX_BYTES);
				expect(fastestOf(() => inspectIcon(buffer))).toBeLessThan(150);
			},
		);
	}

	test("the input that took 126 s is refused at once", () => {
		const buffer = Buffer.from(
			`<?xml encoding=${" ".repeat(DESKTOP_ICON.MAX_BYTES - 200)}?>${open}</svg>`,
		);
		const started = performance.now();
		const seen = inspectIcon(buffer);
		expect(performance.now() - started).toBeLessThan(150);
		expect(seen.ok).toBe(false);
	});

	test("a file over the cap is refused without being read", () => {
		const started = performance.now();
		expect(
			inspectIcon(Buffer.from(`${open}${" ".repeat(1024 * 1024)}`)).ok,
		).toBe(false);
		expect(performance.now() - started).toBeLessThan(150);
	});
});
