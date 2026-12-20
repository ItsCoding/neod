import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	listFolder,
	listTemplateFiles,
	resolveTemplatesFolder,
	TEMPLATE_IDS,
	TEMPLATE_RULES,
	templateDir,
} from "./templates.js";

// The contract of the app templates (spec 1): every template keeps it, the Assistant is told it in the tool description.
// The npm side (npm ci, npm test, npm run build) is checked by tests/integration-real/app-templates.test.ts.

const read = (id: (typeof TEMPLATE_IDS)[number], file: string): string =>
	readFileSync(join(templateDir(id), file), "utf8");

describe("templates", () => {
	test("the four ids", () => {
		expect([...TEMPLATE_IDS]).toEqual(["static", "fullstack", "api", "blank"]);
	});

	for (const id of TEMPLATE_IDS) {
		describe(id, () => {
			test("package.json has the scripts dev, test and build, ESM and Node >= 24", () => {
				const pkg = JSON.parse(read(id, "package.json")) as {
					type?: string;
					scripts?: Record<string, string>;
					engines?: { node?: string };
				};
				expect(pkg.type).toBe("module");
				for (const script of ["dev", "test", "build"])
					expect(pkg.scripts?.[script], script).toBeTruthy();
				expect(pkg.engines?.node).toBe(">=24");
			});

			test("package-lock.json, README.md, .gitignore and .dockerignore are there", () => {
				for (const file of [
					"package-lock.json",
					"README.md",
					".gitignore",
					".dockerignore",
					"Dockerfile",
				])
					expect(existsSync(join(templateDir(id), file)), file).toBe(true);
			});

			test(".gitignore and .dockerignore exclude node_modules, dist and /data", () => {
				for (const file of [".gitignore", ".dockerignore"]) {
					const lines = read(id, file)
						.split("\n")
						.map((l) => l.trim());
					for (const entry of ["node_modules", "dist", "/data"])
						expect(lines, `${file}: ${entry}`).toContain(entry);
				}
			});

			test("the Dockerfile uses node:26-alpine, except where nginx serves", () => {
				expect(read(id, "Dockerfile")).toMatch(/^FROM node:26-alpine/m);
			});

			test("the README states the contract", () => {
				const readme = read(id, "README.md");
				for (const word of ["5173", "3000", "/health", "/data", "npm test"])
					expect(readme, word).toContain(word);
			});

			test("the files do not mention how a template was made (no node_modules or dist listed)", async () => {
				const files = await listTemplateFiles(id);
				expect(files.length).toBeGreaterThan(4);
				for (const f of files) {
					expect(f.path.split("/")).not.toContain("node_modules");
					expect(f.path.split("/")[0]).not.toBe("dist");
					expect(f.path.startsWith("/")).toBe(false);
				}
				expect(files.map((f) => f.path)).toContain("package.json");
			});
		});
	}

	for (const id of ["static", "fullstack", "api"] as const) {
		test(`${id}: the image listens on 3000 and answers /health`, () => {
			const docker = read(id, "Dockerfile");
			expect(docker).toMatch(/^EXPOSE 3000$/m);
			const health =
				id === "static"
					? read(id, "nginx.conf")
					: readFileSync(join(templateDir(id), "server/app.ts"), "utf8");
			expect(health).toContain("/health");
		});
	}

	test("blank has no EXPOSE (a skeleton the Assistant fills in)", () => {
		expect(read("blank", "Dockerfile")).not.toMatch(/^EXPOSE /m);
	});

	test("the dev server of every filled template listens on 0.0.0.0:5173", () => {
		expect(read("static", "vite.config.ts")).toContain("0.0.0.0");
		expect(read("static", "vite.config.ts")).toContain("5173");
		expect(read("fullstack", "vite.config.ts")).toContain("0.0.0.0");
		expect(read("fullstack", "vite.config.ts")).toContain("5173");
		expect(read("api", "package.json")).toContain("PORT=5173");
	});

	test("TEMPLATE_RULES names the contract", () => {
		for (const word of ["Node 26", "npm", "5173", "3000", "/health", "/data"])
			expect(TEMPLATE_RULES, word).toContain(word);
	});
});

describe("templateDir", () => {
	test("resolves apps/server/templates/<id> from src/apps and from dist/apps", () => {
		expect(
			resolveTemplatesFolder("file:///x/apps/server/src/apps/templates.ts"),
		).toBe("/x/apps/server/templates");
		expect(
			resolveTemplatesFolder("file:///x/apps/server/dist/apps/templates.js"),
		).toBe("/x/apps/server/templates");
		for (const id of TEMPLATE_IDS)
			expect(templateDir(id).endsWith(`/apps/server/templates/${id}`)).toBe(
				true,
			);
	});
});

describe("listFolder", () => {
	let dir = "";
	afterEach(async () => {
		if (dir) await rm(dir, { recursive: true, force: true });
	});

	test("lists relative paths with modes and skips node_modules, dist and data at the top", async () => {
		dir = await mkdtemp(join(tmpdir(), "neo-tpl-"));
		await mkdir(join(dir, "src"), { recursive: true });
		await mkdir(join(dir, "node_modules/x"), { recursive: true });
		await mkdir(join(dir, "dist"), { recursive: true });
		await mkdir(join(dir, "data"), { recursive: true });
		await mkdir(join(dir, "src/node_modules"), { recursive: true });
		await writeFile(join(dir, "package.json"), "{}");
		await writeFile(join(dir, "src/a.ts"), "a", { mode: 0o755 });
		await writeFile(join(dir, "node_modules/x/i.js"), "x");
		await writeFile(join(dir, "dist/o.js"), "x");
		await writeFile(join(dir, "data/app.db"), "x");
		await writeFile(join(dir, "src/node_modules/n.js"), "x");
		const files = await listFolder(dir);
		expect(files.map((f) => f.path)).toEqual(["package.json", "src/a.ts"]);
		expect(files[1]?.mode).toBe(0o755);
	});
});
