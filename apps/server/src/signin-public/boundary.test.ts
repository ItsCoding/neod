import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = dirname(HERE);

/** What the public sign-in may import besides its own folder and Node. */
const FILES = ["listen-fd.ts", "drop/internal-protocol.ts"];
const PACKAGES = ["@neo/shared", "fastify", "oidc-provider", "zod"];

/** Every module a module names: `import … from`, `export … from`, `import "…"` and `import("…")`. */
function importsOf(source: string): string[] {
	return [
		...source.matchAll(
			/(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gm,
		),
	].map((match) => match[1] as string);
}

/** The files of neod and the packages that `main.ts` brings in, over every step. */
function reachedFromMain() {
	const files = new Set<string>();
	const packages = new Set<string>();
	const next = [join(HERE, "main.ts")];
	for (let file = next.pop(); file; file = next.pop()) {
		const name = relative(SRC, file);
		if (files.has(name)) continue;
		files.add(name);
		for (const named of importsOf(readFileSync(file, "utf8"))) {
			if (named.startsWith("."))
				next.push(join(dirname(file), named.replace(/\.js$/, ".ts")));
			else if (!named.startsWith("node:")) packages.add(named);
		}
	}
	return { files: [...files], packages: [...packages] };
}

describe("the public part imports nothing of neod", () => {
	test("its own folder, two small files and named libraries", () => {
		const { files, packages } = reachedFromMain();
		expect(files).toContain("signin-public/server.ts");
		expect(files).toContain("signin-public/provider.ts");
		expect(
			files.filter(
				(f) => !f.startsWith("signin-public/") && !FILES.includes(f),
			),
		).toEqual([]);
		expect(files).not.toContain("signin-public/test-support.ts");
		expect(packages.filter((p) => !PACKAGES.includes(p))).toEqual([]);
	});

	test("main passes no login page and no PKCE switch", () => {
		const main = readFileSync(join(HERE, "main.ts"), "utf8");
		expect(main).toContain("createSignInServer(");
		expect(main).not.toMatch(/\blogin\b|requirePkce/);
	});
});
