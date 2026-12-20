import { expect, test } from "vitest";
import { parseStoreList } from "./casaos-stores.js";

// A synthetic list in the shape of Awesome-CasaOS (no upstream content).
const LIST = `---
title: Third-party app stores
---

## 1. Alpha Store

Alpha description here.

\`\`\`bash
https://github.com/Alpha-Owner/alpha-store/archive/refs/heads/main.zip
\`\`\`

[GitHub Repo](https://github.com/Alpha-Owner/alpha-store)

## 2. Beta Store

Tagged release.

\`\`\`bash
https://github.com/beta-owner/beta-store/archive/refs/tags/v1.2.zip
\`\`\`

## 3. Gamma Store

Third-party zip with a GitHub link.

\`\`\`bash
https://apps.example.org/gamma.zip
\`\`\`

[GitHub Repo](https://github.com/Gamma-Owner/Gamma-Store.git)

## 4. Delta Store

No repository link.

\`\`\`bash
https://apps.example.org/delta.zip
\`\`\`

## 5. Epsilon Store

Link is not on GitHub.

\`\`\`bash
https://apps.example.org/epsilon.zip
\`\`\`

[GitHub Repo](https://gitlab.example.org/eps/epsilon)
`;

test("reads the name, description, zip and repository of each entry", () => {
	expect(parseStoreList(LIST)).toEqual([
		{
			name: "Alpha Store",
			description: "Alpha description here.",
			zipUrls: [
				"https://github.com/Alpha-Owner/alpha-store/archive/refs/heads/main.zip",
			],
			repo: "https://github.com/alpha-owner/alpha-store",
			ref: { kind: "branch", name: "main" },
			problem: null,
		},
		{
			name: "Beta Store",
			description: "Tagged release.",
			zipUrls: [
				"https://github.com/beta-owner/beta-store/archive/refs/tags/v1.2.zip",
			],
			repo: "https://github.com/beta-owner/beta-store",
			ref: { kind: "tag", name: "v1.2" },
			problem: null,
		},
		{
			name: "Gamma Store",
			description: "Third-party zip with a GitHub link.",
			zipUrls: ["https://apps.example.org/gamma.zip"],
			repo: "https://github.com/gamma-owner/gamma-store",
			ref: null,
			problem: null,
		},
		{
			name: "Delta Store",
			description: "No repository link.",
			zipUrls: ["https://apps.example.org/delta.zip"],
			repo: null,
			ref: null,
			problem: "no GitHub repository",
		},
		{
			name: "Epsilon Store",
			description: "Link is not on GitHub.",
			zipUrls: ["https://apps.example.org/epsilon.zip"],
			repo: null,
			ref: null,
			problem: "repository is not on github.com",
		},
	]);
});

test("returns nothing for an input over 256 KiB", () => {
	expect(parseStoreList(LIST + "x".repeat(256 * 1024))).toEqual([]);
});

test("cuts the list to 200 entries", () => {
	const many = Array.from(
		{ length: 260 },
		(_, i) =>
			`## ${i + 1}. Store ${i}\n\n\`\`\`bash\nhttps://github.com/o/r${i}/archive/refs/heads/main.zip\n\`\`\`\n`,
	).join("\n");
	const parsed = parseStoreList(many);
	expect(parsed).toHaveLength(200);
	expect(parsed.at(-1)?.name).toBe("Store 199");
});

test.each([65536, 4194304])(
	"bounded parsing at %i bytes",
	{ timeout: 60000 },
	(size) => {
		for (const unit of [
			"## 1. ",
			"[GitHub Repo](",
			"https://github.com/",
			"```bash\n",
			"https://github.com/a/b/archive/refs/heads/",
			" ",
			"x",
		]) {
			const text = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
			const start = performance.now();
			expect(Array.isArray(parseStoreList(text))).toBe(true);
			expect(performance.now() - start).toBeLessThan(8000);
		}
	},
);

test("never throws on mutated input", () => {
	let seed = 7;
	const next = () => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		return seed / 0x7fffffff;
	};
	const inserts = ["\u0000", "```", "## 9. ", "](", "https://", ".zip", "\r"];
	for (let i = 0; i < 300; i++) {
		let text = LIST;
		for (let k = 0; k < 4; k++) {
			const at = Math.floor(next() * (text.length + 1));
			const insert = inserts[Math.floor(next() * inserts.length)] ?? "";
			text = text.slice(0, at) + insert + text.slice(at + 3);
		}
		for (const candidate of parseStoreList(text)) {
			expect(typeof candidate.name).toBe("string");
			expect(Array.isArray(candidate.zipUrls)).toBe(true);
		}
	}
});
