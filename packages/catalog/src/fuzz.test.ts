import { readFileSync } from "node:fs";
import {
	CatalogApp,
	type CatalogFormat,
	type CatalogSource,
} from "@neo/shared";
import { expect, test } from "vitest";
import { ADAPTERS, convertAny } from "./adapters.js";
import type { SourceFiles } from "./source.js";

const read = (path: string) =>
	readFileSync(new URL("../test-fixtures/" + path, import.meta.url), "utf8");

/** A fixed-seed generator (mulberry32): the same mutations on every run. */
function random(seed: number) {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const INSERTS = [
	"{",
	"[",
	":",
	"${",
	"$$cap_",
	"\u0000",
	"../",
	"[".repeat(100) + "]".repeat(100),
	"{a:".repeat(100) + "}".repeat(100),
	"x".repeat(300 * 1024),
];

function mutate(text: string, next: () => number) {
	const at = Math.floor(next() * (text.length + 1));
	const length = Math.floor(next() * 40);
	switch (Math.floor(next() * 3)) {
		case 0:
			return text.slice(0, at) + text.slice(at + length);
		case 1:
			return (
				text.slice(0, at + length) +
				text.slice(at, at + length) +
				text.slice(at + length)
			);
		default:
			return (
				text.slice(0, at) +
				INSERTS[Math.floor(next() * INSERTS.length)] +
				text.slice(at)
			);
	}
}

const umbrel = {
	id: "notes",
	config: "name: Notes\ncategory: files\nversion: '1'",
	compose: `
services:
  app_proxy:
    environment: {APP_HOST: notes_web_1, APP_PORT: 3000}
  web:
    image: acme/notes
    environment: {TOKEN: "$APP_SEED", PASS: "$APP_PASSWORD"}
    ports: ['9000:3000','4000:4000']
    volumes: ["$APP_DATA_DIR/data:/db"]
`,
};
const SAMPLES: Record<CatalogFormat, SourceFiles> = {
	casaos: {
		id: "notes",
		config: "",
		compose: read("casaos/Apps/Notes/docker-compose.yml"),
	},
	runtipi: {
		id: "notes",
		config: read("runtipi/apps/notes/config.json"),
		compose: read("runtipi/apps/notes/docker-compose.json"),
	},
	umbrel,
	caprover: {
		id: "notes",
		config: "",
		compose: read("caprover/public/v5/apps/notes.yml"),
	},
	dokploy: {
		id: "notes",
		config: read("dokploy/blueprints/notes/template.toml"),
		compose: read("dokploy/blueprints/notes/docker-compose.yml"),
		meta: read("dokploy/blueprints/notes/meta.json"),
	},
	compose: {
		id: "notes",
		config: read("compose/examples/notes/README.md"),
		compose: read("compose/examples/notes/docker-compose.yml"),
	},
	coolify: {
		id: "web-server",
		config: "",
		compose: read("coolify/web-server.yaml"),
	},
};
const SOURCE: Record<CatalogFormat, CatalogSource> = {
	casaos: "casaos",
	runtipi: "runtipi",
	umbrel: "umbrel",
	dokploy: "dokploy",
	caprover: "caprover",
	compose: "haxxnet",
	coolify: "coolify",
};
// A caller's refusal must hold the same way: a failure of it is the adapter's too.
const refused = (services: Record<string, unknown>) =>
	JSON.stringify(services).includes("/etc") ? "host path" : null;

function convert(format: CatalogFormat, input: SourceFiles) {
	return convertAny(
		format,
		format === "coolify"
			? { file: "web-server.yaml", text: input.compose }
			: { file: input.id, text: input.compose, input },
		refused,
		SOURCE[format],
	);
}

function check(format: CatalogFormat, input: SourceFiles) {
	const result = convert(format, input);
	if ("skip" in result) {
		expect(typeof result.skip).toBe("string");
		expect(result.skip).not.toBe("");
		return;
	}
	expect(CatalogApp.safeParse(result).success).toBe(true);
	expect(["guided", "basic", "manual"]).toContain(result.level);
	expect(result.level === "manual").toBe(Boolean(result.manualReason));
	expect(result.level === "manual" || result.manualReason === null).toBe(true);
}

test("the table has every format but Coolify", () => {
	expect(Object.keys(ADAPTERS).sort()).toEqual([
		"caprover",
		"casaos",
		"compose",
		"dokploy",
		"runtipi",
		"umbrel",
	]);
});

test.each(Object.keys(SAMPLES) as CatalogFormat[])(
	"%s: the sample converts, and 300 mutations of it never throw",
	{ timeout: 120000 },
	(format) => {
		const sample = SAMPLES[format];
		const original = convert(format, sample);
		expect("skip" in original).toBe(false);
		check(format, sample);
		const next = random(0x6e656f + format.length);
		for (let i = 0; i < 300; i++) {
			const field =
				format === "coolify" || next() < 0.6
					? "compose"
					: format === "dokploy" && next() < 0.3
						? "meta"
						: "config";
			const input = {
				...sample,
				[field]: mutate(sample[field] ?? "", next),
			};
			expect(
				() => check(format, input),
				`${format} mutation ${i}`,
			).not.toThrow();
		}
	},
);

test("a missing input is a skip, not a throw", () => {
	for (const format of Object.keys(SAMPLES) as CatalogFormat[])
		expect(convertAny(format, {}, undefined, SOURCE[format])).toEqual({
			skip: "missing source files",
		});
});
