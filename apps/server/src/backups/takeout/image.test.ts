import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockDocker } from "@neo/host";
import { TAKEOUT_LIMITS } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { ICLOUD_CONTEXT } from "../icloud/image.js";
import { ensureTakeoutImage, TAKEOUT_CONTEXT } from "./image.js";

const read = (name: string) =>
	readFileSync(join(TAKEOUT_CONTEXT, name), "utf8");

describe("the Takeout worker image", () => {
	it("has a tag that changes with its content, so an update never runs an old worker", () => {
		const hash = createHash("sha256");
		for (const name of readdirSync(TAKEOUT_CONTEXT)
			.filter(
				(n) =>
					n === "Dockerfile" ||
					n === "requirements.txt" ||
					n === "schema.json" ||
					n.endsWith(".py"),
			)
			.sort())
			hash.update(`${name}\0${read(name)}\0`);
		// after a change in apps/server/takeout, put this value into its IMAGE_TAG
		expect(read("IMAGE_TAG").trim()).toBe(hash.digest("hex").slice(0, 12));
	});

	it("is built from the pinned base of the iCloud worker, with hashed dependencies, run isolated", () => {
		const base = /^FROM \S+@sha256:[0-9a-f]{64}$/m;
		expect(read("Dockerfile")).toMatch(base);
		const icloud = readFileSync(join(ICLOUD_CONTEXT, "Dockerfile"), "utf8");
		expect(read("Dockerfile").match(base)?.[0]).toBe(icloud.match(base)?.[0]);
		expect(read("Dockerfile")).toContain("--require-hashes");
		// -I: the interpreter looks neither at the folder it starts in nor at PYTHON* variables
		expect(read("Dockerfile")).toContain('"python", "-u", "-I"');
		expect(read("Dockerfile")).toContain("PYTHONDONTWRITEBYTECODE=1");
		const lines = read("requirements.txt")
			.split("\n")
			.filter((l) => /^[a-z]/i.test(l));
		expect(lines.length).toBeGreaterThanOrEqual(3);
		for (const line of lines) expect(line).toMatch(/^[\w.-]+==[\w.]+ \\$/);
		for (const name of ["exifread", "defusedxml", "requests"])
			expect(read("requirements.txt")).toContain(`${name}==`);
	});

	it("runs Python 3.13 or later, which refuses overlapping zip entries and has the tarfile header fixes (A9)", () => {
		expect(read("Dockerfile")).toMatch(/python:3\.(1[3-9]|[2-9]\d)-slim/);
	});

	it("ships the schema the server compares the index with, and no test", () => {
		const schema = JSON.parse(read("schema.json")) as {
			version: number;
			objects: [string, string][];
		};
		expect(schema.version).toBeGreaterThanOrEqual(1);
		expect(new Set(schema.objects.map(([type]) => type))).toEqual(
			new Set(["table", "index"]),
		);
		expect(readdirSync(TAKEOUT_CONTEXT).filter((n) => /test/.test(n))).toEqual(
			[],
		);
	});

	it("holds the same limits as the shared contract", () => {
		const safe = read("safe.py");
		const number = (name: string) => {
			const match = new RegExp(`^${name} = ([0-9_ *]+)(?:#.*)?$`, "m").exec(
				safe,
			);
			if (!match?.[1]) throw new Error(`${name} is not in safe.py`);
			return Function(`return ${match[1].replaceAll("_", "")}`)() as number;
		};
		expect(number("TOP_LEVEL_ENTRIES")).toBe(TAKEOUT_LIMITS.topLevelEntries);
		expect(number("NAME_BYTES")).toBe(TAKEOUT_LIMITS.nameBytes);
		expect(number("COMPONENT_BYTES")).toBe(TAKEOUT_LIMITS.componentBytes);
		expect(number("DEPTH")).toBe(TAKEOUT_LIMITS.depth);
		expect(number("JSON_BYTES")).toBe(TAKEOUT_LIMITS.jsonBytes);
		expect(number("MEDIA_BYTES")).toBe(TAKEOUT_LIMITS.mediaBytes);
		expect(number("ENTRIES_PER_PART")).toBe(TAKEOUT_LIMITS.entriesPerPart);
		expect(number("ENTRIES_PER_IMPORT")).toBe(TAKEOUT_LIMITS.entriesPerImport);
		expect(number("CENTRAL_DIRECTORY_BYTES")).toBe(
			TAKEOUT_LIMITS.centralDirectoryBytes,
		);
		expect(number("RATIO")).toBe(TAKEOUT_LIMITS.ratio);
		expect(number("RATIO_FROM_BYTES")).toBe(TAKEOUT_LIMITS.ratioFromBytes);
		expect(number("WATCHDOG_SECONDS")).toBe(TAKEOUT_LIMITS.watchdogSeconds);
	});
});

describe("which image runs", () => {
	it("is built once with the Takeout label and name, recorded, and run by its ID", async () => {
		const docker = createMockDocker();
		const dir = mkdtempSync(join(tmpdir(), "neo-takeout-image-"));
		for (const name of ["Dockerfile", "IMAGE_TAG", "worker.py"])
			writeFileSync(
				join(dir, name),
				name === "IMAGE_TAG" ? "abc123def456" : name,
			);
		let trusted: { tag: string; id: string } | null = null;
		const trust = {
			get: () => trusted,
			set: (v: { tag: string; id: string }) => {
				trusted = v;
			},
		};
		const id = await ensureTakeoutImage(docker, trust, { context: dir });
		const built = (await docker.images()).find((i) => i.id === id);
		expect(built?.repoTags).toEqual(["local/neo-takeout:abc123def456"]);
		expect(built?.labels).toEqual({ "neo.takeout.tag": "abc123def456" });
		expect(trusted).toEqual({ tag: "abc123def456", id });
		expect(await ensureTakeoutImage(docker, trust, { context: dir })).toBe(id);
	});
});
