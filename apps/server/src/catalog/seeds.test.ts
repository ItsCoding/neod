import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { writeSeeds } from "./seeds.js";

test("seeds stay inside project and cannot overwrite existing files or follow links", () => {
	const dir = mkdtempSync(join(tmpdir(), "neo-seed-"));
	try {
		const write = (path: string) => writeSeeds(dir, [{ path, base64: "YQ==" }]);
		write("data/x");
		expect(readFileSync(join(dir, "data/x"), "utf8")).toBe("a");
		// a Dokploy template's mounted files
		write("files/conf/y.yml");
		expect(readFileSync(join(dir, "files/conf/y.yml"), "utf8")).toBe("a");
		symlinkSync(tmpdir(), join(dir, "data/link"));
		for (const path of [
			"data/x",
			"data/../secret",
			"data/link/y",
			"/etc/passwd",
			"compose.yaml",
			"files/../secret",
			"filesx/x",
		])
			expect(() => write(path)).toThrow();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("seeded files are readable and their folders searchable by the user of a container", () => {
	const dir = mkdtempSync(join(tmpdir(), "neo-seed-modes-"));
	try {
		writeSeeds(dir, [
			{ path: "files/provisioning/datasources.yml", base64: "YQ==" },
			{ path: "data/db/config", base64: "YQ==" },
		]);
		const mode = (path: string) => statSync(join(dir, path)).mode & 0o777;
		expect(mode("files/provisioning/datasources.yml")).toBe(0o644);
		expect(mode("data/db/config")).toBe(0o644);
		for (const folder of ["files", "files/provisioning", "data", "data/db"])
			expect(mode(folder)).toBe(0o755);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
