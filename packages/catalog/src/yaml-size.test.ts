import { describe, expect, test } from "vitest";
import { convertCoolify } from "./coolify.js";
import { renderApp } from "./render.js";

// The YAML library's own check of duplicate keys compares every key of a map with every other: 16 000 keys in one legal
// file took seconds, in one piece, on the panel's only thread.

const KEYS = 16_000;
const map = Array.from({ length: KEYS }, (_, i) => `      K${i}: v`).join("\n");
const text = `# port: 80\nservices:\n  web:\n    image: nginx\n    environment:\n${map}\n`;

/** How long `run` takes, in milliseconds. */
function timed(run: () => void): number {
	const start = performance.now();
	run();
	return performance.now() - start;
}

describe("a large legal map", () => {
	test("is converted and rendered in linear time", { timeout: 60_000 }, () => {
		expect(text.length).toBeGreaterThan(200_000);
		let app: ReturnType<typeof convertCoolify> | undefined;
		expect(
			timed(() => (app = convertCoolify({ file: "a.yaml", text }))),
		).toBeLessThan(2500);
		if (!app || "skip" in app) throw new Error("not converted");
		const converted = app;
		expect(
			timed(() =>
				renderApp(
					converted,
					{
						values: {},
						folders: [],
						address: { primaryUrl: "http://web", primaryHost: "web" },
					},
					(bytes) => new Uint8Array(bytes),
				),
			),
		).toBeLessThan(2500);
	});

	test.each([
		["a block map", "    environment:\n      A: 1\n      A: 2\n"],
		["a flow map", "    environment: {A: 1, A: 2}\n"],
		["the file's own top", "services: {}\n"],
	])("still refuses a key that appears twice in %s", (_, more) => {
		const result = convertCoolify({
			file: "a.yaml",
			text: `services:\n  web:\n    image: nginx\n${more}`,
		});
		expect(result).toEqual({ skip: "invalid YAML: a key appears twice" });
	});

	test("lets two merge keys be", () => {
		const result = convertCoolify({
			file: "a.yaml",
			text: "x-a: &a {A: 1}\nx-b: &b {B: 2}\nservices:\n  web:\n    image: nginx\n    environment:\n      <<: *a\n      <<: *b\n",
		});
		expect(result).not.toHaveProperty("skip");
	});
});

describe("what the caller refuses", () => {
	const file = "a.yaml";
	const small = "services:\n  web:\n    image: nginx\n";

	test("is asked on the services as converted, and makes the app manual", () => {
		const seen: unknown[] = [];
		const app = convertCoolify({ file, text: small }, (services) => {
			seen.push(Object.keys(services));
			return "it mounts something";
		});
		expect(seen).toEqual([["web"]]);
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "it mounts something",
		});
	});

	test("skips only this template when the question fails", () => {
		expect(
			convertCoolify({ file, text: small }, () => {
				throw new Error("boom");
			}),
		).toEqual({ skip: "could not be converted" });
	});
});
