// Counts the tests per area (spec 14.3) with the runners' own listings, and compares two counts.
//   node scripts/test-counts.mjs --out <file>                     write the counts
//   node scripts/test-counts.mjs --out <file> --compare <before>  also exit 1 when an area went down
//   add --run to also run the web tests once and count them: `vitest list` does not see the tests
//   that are generated while the files run, the run total does (compared when both sides have it)
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	areaOfE2eSpec,
	areaOfWebTest,
	countByArea,
	regressions,
} from "./test-count-areas.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const BIG = 512 * 1024 * 1024;

/** @returns {string[]} the file of every web test, one entry per test */
function webTestFiles() {
	const dir = mkdtempSync(join(tmpdir(), "neo-test-counts-"));
	const out = join(dir, "web.json");
	try {
		execFileSync(
			"pnpm",
			["--filter", "@neo/web", "exec", "vitest", "list", `--json=${out}`],
			{ cwd: root, stdio: ["ignore", "ignore", "inherit"], maxBuffer: BIG },
		);
		return JSON.parse(readFileSync(out, "utf8")).map((t) => t.file);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** @returns {{ desktop: string[]; phone: string[] }} the spec file of every e2e test, per project */
function e2eSpecFiles() {
	const text = execFileSync(
		"pnpm",
		[
			"exec",
			"playwright",
			"test",
			"-c",
			"e2e/playwright.config.ts",
			"--list",
			"--reporter=json",
		],
		{
			cwd: root,
			encoding: "utf8",
			maxBuffer: BIG,
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	const report = JSON.parse(text.slice(text.indexOf("{")));
	const files = { desktop: [], phone: [] };
	const walk = (suite) => {
		for (const spec of suite.specs ?? []) {
			for (const test of spec.tests ?? []) {
				files[test.projectName]?.push(spec.file);
			}
		}
		for (const child of suite.suites ?? []) walk(child);
	};
	for (const suite of report.suites ?? []) walk(suite);
	return files;
}

/** @returns {number} how many web tests a real run sees, with the ones generated while the files run */
function webRunTotal() {
	const dir = mkdtempSync(join(tmpdir(), "neo-test-counts-"));
	const out = join(dir, "run.json");
	try {
		try {
			execFileSync(
				"pnpm",
				[
					"--filter",
					"@neo/web",
					"exec",
					"vitest",
					"run",
					"--reporter=json",
					`--outputFile=${out}`,
				],
				{ cwd: root, stdio: ["ignore", "ignore", "inherit"], maxBuffer: BIG },
			);
		} catch {
			// failing tests still count; the json is written either way
		}
		return JSON.parse(readFileSync(out, "utf8")).numTotalTests;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function currentCounts() {
	const e2e = e2eSpecFiles();
	return {
		...(process.argv.includes("--run") ? { run: { web: webRunTotal() } } : {}),
		web: countByArea(webTestFiles(), areaOfWebTest),
		e2e: {
			desktop: countByArea(e2e.desktop, areaOfE2eSpec),
			phone: countByArea(e2e.phone, areaOfE2eSpec),
		},
	};
}

function flag(name) {
	const at = process.argv.indexOf(name);
	return at >= 0 ? process.argv[at + 1] : undefined;
}

const outFile = flag("--out");
const compareFile = flag("--compare");
if (!outFile && !compareFile) {
	console.error(
		"usage: test-counts.mjs --out <file> [--compare <before.json>]",
	);
	process.exit(2);
}

const counts = currentCounts();
if (outFile) writeFileSync(outFile, `${JSON.stringify(counts, null, "\t")}\n`);
const total = (c) => Object.values(c).reduce((a, b) => a + b, 0);
console.log(
	`web ${total(counts.web)}${counts.run ? ` (run total ${counts.run.web})` : ""}, e2e desktop ${total(counts.e2e.desktop)}, e2e phone ${total(counts.e2e.phone)}`,
);

if (compareFile) {
	const drops = regressions(
		JSON.parse(readFileSync(compareFile, "utf8")),
		counts,
	);
	if (drops.length > 0) {
		console.log("Areas that went down:");
		console.log("scope\tarea\tbefore\tafter");
		for (const d of drops)
			console.log(`${d.scope}\t${d.area}\t${d.before}\t${d.after}`);
		process.exit(1);
	}
	console.log("No area went down.");
}
