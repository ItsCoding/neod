// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are Compose variables
import { describe, expect, test } from "vitest";
import { convertCoolify } from "./coolify.js";
import { askPlaceholderDefaults, referencesOf } from "./variables.js";

const names = (text: string) => referencesOf(text).map((r) => r.name);
const nested = (depth: number) =>
	`${"${A:-".repeat(depth)}x${"}".repeat(depth)}`;
const template = (value: string) =>
	`# port: 80\nservices:\n  web:\n    image: nginx\n    environment:\n      X: '${value}'\n`;

/** How long `run` takes, in milliseconds. */
function timed(run: () => void): number {
	const start = performance.now();
	run();
	return performance.now() - start;
}

describe("referencesOf on hostile text", () => {
	// about 250 KB, no closing brace: the old scan walked to the end from every `${`
	const unclosed = "${A:-".repeat(50_000);

	test("is linear when a brace is never closed", () => {
		let found: string[] = ["?"];
		expect(timed(() => (found = names(unclosed)))).toBeLessThan(200);
		expect(found).toEqual([]);
	});

	test("converts such a template at once", () => {
		expect(
			timed(() => convertCoolify({ file: "a.yaml", text: template(unclosed) })),
		).toBeLessThan(2000);
	});

	test("stops at the brace that is never closed, and keeps what stood before", () => {
		expect(names("${A} $B ${C ${D}")).toEqual(["A", "B"]);
	});

	test("reads nesting up to 8 levels and refuses more", () => {
		expect(names(nested(8))).toHaveLength(8);
		expect(() => referencesOf(nested(9))).toThrow(/nested too deeply/);
		expect(
			convertCoolify({ file: "a.yaml", text: template(nested(30_000)) }),
		).toEqual({ skip: "its variables are nested too deeply" });
	});

	test("takes up to 5000 references and refuses more", () => {
		expect(names("$A ".repeat(5000))).toHaveLength(5000);
		expect(
			convertCoolify({ file: "a.yaml", text: template("$A ".repeat(5001)) }),
		).toEqual({ skip: "it has too many variables" });
	});

	test("a volume source full of slashes is refused at once", () => {
		const text = `services:\n  web:\n    image: nginx\n    volumes:\n      - "a${"/".repeat(200_000)}b:/data"\n`;
		let result: unknown;
		expect(
			timed(() => (result = convertCoolify({ file: "a.yaml", text }))),
		).toBeLessThan(2000);
		expect(result).toEqual({ skip: "a volume name is not valid" });
	});
});

describe("askPlaceholderDefaults", () => {
	test("takes a placeholder default out and keeps every other text", () => {
		expect(
			askPlaceholderDefaults("${A:-changeme} ${B:-1} $${C:-changeme} $D"),
		).toBe("${A:?needed} ${B:-1} $${C:-changeme} $D");
		expect(askPlaceholderDefaults({ x: ["${A-<token>}"], n: 1 })).toEqual({
			x: ["${A:?needed}"],
			n: 1,
		});
	});

	test("reads defaults inside defaults", () => {
		expect(askPlaceholderDefaults("${A:-${B:-changeme}}")).toBe(
			"${A:-${B:?needed}}",
		);
	});

	const hostile = (size: number) => [
		"${A:-".repeat(size / 5),
		"${A:-x}".repeat(size / 7),
		"$".repeat(size),
		"${A:-" + "$".repeat(size),
		`\${A:-${"${".repeat(size / 2)}`,
	];
	/** The fastest of five runs: a pause of a busy machine does not count. */
	const best = (text: string) => {
		let fastest = Infinity;
		for (let i = 0; i < 5; i++) {
			const start = performance.now();
			askPlaceholderDefaults(text);
			fastest = Math.min(fastest, performance.now() - start);
		}
		return fastest;
	};

	// Not a time limit (which fails when the machine is busy) but the growth: 64 times the text may take about 64 times as
	// long, a quadratic reading would take about 4,096 times as long.
	test("hostile text is read in linear time", () => {
		const small = hostile(64 * 1024);
		const large = hostile(4 * 1024 * 1024);
		for (const [i, text] of small.entries()) {
			best(text); // warm-up
			const ratio = best(large[i] as string) / Math.max(best(text), 1);
			expect(ratio).toBeLessThan(64 * 8);
		}
	});
});
