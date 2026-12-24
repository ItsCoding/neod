import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
	BOOTSTRAP,
	LOADER_HOOKS,
	VM_MARK,
	vmHelperPrelude,
} from "./vm-helper.js";

describe("the bootstrap", () => {
	test("has no quote and no backslash: every login shell passes it on as it is", () => {
		expect(BOOTSTRAP).not.toContain("'");
		expect(BOOTSTRAP).not.toContain("\\");
		expect(BOOTSTRAP).not.toContain("\n");
		// small enough to be one ssh argument with room to spare
		expect(BOOTSTRAP.length).toBeLessThan(4000);
	});

	test("the loader hooks serve only what was sent", () => {
		expect(LOADER_HOOKS).toContain("not part of the file helper");
	});

	function runBootstrap(input: Buffer | string) {
		return new Promise<{ code: number | null; stderr: string; stdout: string }>(
			(resolve) => {
				const child = spawn(process.execPath, ["-e", BOOTSTRAP], {
					stdio: ["pipe", "pipe", "pipe"],
				});
				let stderr = "";
				let stdout = "";
				child.stderr.on("data", (c: Buffer) => {
					stderr += c.toString();
				});
				child.stdout.on("data", (c: Buffer) => {
					stdout += c.toString();
				});
				child.stdin.on("error", () => {});
				child.once("close", (code) => resolve({ code, stderr, stdout }));
				child.stdin.end(input);
			},
		);
	}

	test("input that does not start with the mark is refused", async () => {
		const result = await runBootstrap("hello there\n");
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("neo-files: bad start");
	});

	test("a length that is not a number, or too large, is refused", async () => {
		expect((await runBootstrap(`${VM_MARK} abc\n`)).code).toBe(2);
		expect((await runBootstrap(`${VM_MARK} 99999999\n`)).code).toBe(2);
	});

	test("input that ends before the announced payload is refused", async () => {
		const result = await runBootstrap(`${VM_MARK} 500\nshort`);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("input ended early");
	});

	test("a start line that never ends is refused", async () => {
		const result = await runBootstrap("x".repeat(500));
		expect(result.code).toBe(2);
	});

	test("a payload that is not JSON is refused", async () => {
		const junk = Buffer.from("not json at all");
		const result = await runBootstrap(
			Buffer.concat([Buffer.from(`${VM_MARK} ${junk.length}\n`), junk]),
		);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("bad payload");
	});

	test("a payload without the helper's modules fails and does not look on the disk", async () => {
		const payload = Buffer.from(
			JSON.stringify({ hooks: LOADER_HOOKS, modules: {} }),
		);
		const result = await runBootstrap(
			Buffer.concat([Buffer.from(`${VM_MARK} ${payload.length}\n`), payload]),
		);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("neo-files:");
	});
});

describe("the prelude", () => {
	test("is the mark line and as many bytes as it says, with the eight modules", async () => {
		const prelude = await vmHelperPrelude();
		const newline = prelude.indexOf(10);
		const [mark, length] = prelude.subarray(0, newline).toString().split(" ");
		expect(mark).toBe(VM_MARK);
		expect(Number(length)).toBe(prelude.length - newline - 1);
		const payload = JSON.parse(prelude.subarray(newline + 1).toString()) as {
			hooks: string;
			modules: Record<string, string>;
		};
		expect(Object.keys(payload.modules).sort()).toEqual([
			"helper-main.js",
			"helper.js",
			"ops.js",
			"protocol.js",
			"search.js",
			"tree.js",
			"unzip.js",
			"walk.js",
			"zip.js",
		]);
		// plain JavaScript: no type syntax left
		expect(payload.modules["ops.js"]).not.toMatch(/: FsErrorCode|interface /);
		expect(prelude.length).toBeLessThan(200_000);
	});

	test("is built once", async () => {
		expect(await vmHelperPrelude()).toBe(await vmHelperPrelude());
	});
});

describe("the compiled server (what runs in production)", () => {
	const compiled = new URL("../../dist/files/vm-helper.js", import.meta.url);
	const built = existsSync(fileURLToPath(compiled));

	test.skipIf(!built)(
		"sends its own JavaScript files, not the TypeScript, and the machine's node runs them",
		async () => {
			const mod = (await import(
				compiled.href
			)) as typeof import("./vm-helper.js");
			const prelude = await mod.vmHelperPrelude();
			const payload = JSON.parse(
				prelude.subarray(prelude.indexOf(10) + 1).toString(),
			) as { modules: Record<string, string> };
			// the compiled files have no source map comment, and the same nine modules
			expect(Object.keys(payload.modules).sort()).toEqual([
				"helper-main.js",
				"helper.js",
				"ops.js",
				"protocol.js",
				"search.js",
				"tree.js",
				"unzip.js",
				"walk.js",
				"zip.js",
			]);
			expect(payload.modules["ops.js"]).not.toContain("sourceMappingURL");
			const answer = await new Promise<string>((resolve, reject) => {
				const child = spawn(process.execPath, ["-e", mod.BOOTSTRAP], {
					stdio: ["pipe", "pipe", "pipe"],
				});
				let out = "";
				child.stdout.on("data", (c: Buffer) => {
					out += c.toString();
				});
				child.once("error", reject);
				child.once("close", () => resolve(out));
				child.stdin.end(
					Buffer.concat([prelude, Buffer.from('{"op":"home"}\n')]),
				);
			});
			expect(answer.startsWith('NEOFILES1 {"ok":true,"result":{"home":')).toBe(
				true,
			);
		},
	);
});
