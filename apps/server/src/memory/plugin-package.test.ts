import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BUNDLE } from "../claude-view/plugin/bundle.gen.js";
import { createPluginPackage, laptopFiles } from "./plugin-package.js";

const dir = mkdtempSync(join(tmpdir(), "neo-memory-package-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const bundled = (path: string) =>
	BUNDLE.files.find((file) => file.path === path)?.content;

describe("the plugin a computer gets", () => {
	const files = laptopFiles(BUNDLE);
	const byPath = new Map(files.map((file) => [file.path, file.content]));
	const manifest = JSON.parse(byPath.get(".claude-plugin/plugin.json") ?? "{}");

	it("runs nothing but the mod: no shell hook, so no event, approval or spool file", () => {
		expect(files.filter((file) => file.path.endsWith(".sh"))).toEqual([]);
		const hooks = JSON.parse(byPath.get("hooks/hooks.json") ?? "{}");
		expect(hooks).toEqual({ modules: ["./register.ts"] });
	});

	it("is the bundle's mod, with the memory part and its settings", () => {
		const mod = BUNDLE.files.filter((file) =>
			/^neo\/hooks\/.*\.ts$/.test(file.path),
		);
		expect(mod.length).toBeGreaterThan(5);
		for (const file of mod)
			expect(byPath.get(file.path.slice("neo/".length))).toBe(file.content);
		expect(files).toHaveLength(mod.length + 2);
		expect(manifest.name).toBe("neo");
		expect(manifest.version).toBe(BUNDLE.version);
		expect(manifest.userConfig).toEqual(
			JSON.parse(bundled("neo/.claude-plugin/plugin.json") ?? "{}").userConfig,
		);
		expect(manifest.userConfig.memory_token.sensitive).toBe(true);
	});

	// with the hooks left out, this is all that runs: it can write no file (only Claude Code's own store), and the one
	// program it starts is git, to read the owner's own commits for the timeline
	it("has no code that writes a file, and starts nothing but git", () => {
		const sources = files.filter((file) => file.path.endsWith(".ts"));
		for (const file of sources)
			expect(file.content, file.path).not.toMatch(
				/\$\.fs\.(write|rename|mkdir|remove)\(|\$\.process\.spawn\(/,
			);
		const starts = sources.flatMap((file) =>
			(file.content.match(/\$\.process\.run\([^\n]*/g) ?? []).map((call) => [
				file.path,
				call,
			]),
		);
		expect(starts).toEqual([
			[
				"hooks/memory/activity.ts",
				'$.process.run(["git", ...SAFE_GIT, ...args], {',
			],
		]);
	});

	it("says only what it does there", () => {
		expect(manifest.description).toContain("Yes");
		expect(manifest.description).toContain(
			"A No or Only facts you answered is remembered and said to neod again",
		);
		expect(manifest.description).not.toMatch(/permission|chat view|waits for/i);
	});

	it("is the same bytes each time, and the checksum is theirs", () => {
		const a = createPluginPackage(BUNDLE);
		const b = createPluginPackage(BUNDLE);
		expect(a.zip.equals(b.zip)).toBe(true);
		expect(a.sha256).toBe(createHash("sha256").update(a.zip).digest("hex"));
		expect(a.version).toBe(BUNDLE.version);
	});

	it("is a zip another program reads, with the plugin at its top", () => {
		const path = join(dir, "neo.zip");
		writeFileSync(path, createPluginPackage(BUNDLE).zip);
		execFileSync("unzip", ["-q", path, "-d", join(dir, "out")]);
		for (const file of files)
			expect(readFileSync(join(dir, "out", file.path), "utf8")).toBe(
				file.content,
			);
		const listed = execFileSync("unzip", ["-Z1", path], { encoding: "utf8" });
		expect(listed.trim().split("\n")).toEqual(files.map((file) => file.path));
	});

	it("is named by a marketplace with the archive's address and checksum", () => {
		const made = createPluginPackage(BUNDLE);
		expect(JSON.parse(made.marketplace("https://neo.lab.example.com"))).toEqual(
			{
				name: "neo-os",
				owner: { name: "neod" },
				plugins: [
					{
						name: "neo",
						version: BUNDLE.version,
						description: manifest.description,
						source: {
							source: "archive",
							url: `https://neo.lab.example.com/memory/plugin/neo-${BUNDLE.version}.zip`,
							sha256: made.sha256,
						},
					},
				],
			},
		);
	});
});
