import { describe, expect, test } from "vitest";
import { iconLabelOf } from "../desktop/icon-label.js";
import { plannedBinds } from "../disk/owners.js";
import { composeRefs } from "./compose-refs.js";
import { composeTextBindSources } from "./files-set.js";

// An app of the catalog becomes the compose file of a stack, which neo reads in several places on its own. A large map
// in it must not hold the panel: the YAML library's duplicate-key check is quadratic (Compose refuses duplicates itself).

const map = Array.from({ length: 16_000 }, (_, i) => `      K${i}: v`);
const text = `services:\n  web:\n    image: a\n    volumes: ["/srv/x:/x"]\n    environment:\n${map.join("\n")}\n`;

/** The readers that look for one thing in a compose text, and what they answer for a file neod does not read. */
const readers = [
	["the desktop's icon", (t: string) => iconLabelOf(t, "web"), undefined],
	["the disk scan", (t: string) => plannedBinds(t, "/srv/stacks/a"), null],
	[
		"the backup's binds",
		(t: string) => composeTextBindSources(t, "/srv/stacks/a"),
		[],
	],
] as const;
const web = `services:\n  web:\n    labels: {neo.icon: /a.png}\n    volumes: ["/srv/x:/x"]\n`;

describe("a compose text with very many aliases is not followed", () => {
	const many = (n: number) => Array.from({ length: n }, (_, i) => i);
	const anchors = (n: number) =>
		`x-a: [${many(n)
			.map((i) => `&a${i} 1`)
			.join(", ")}]\nx-b: &b [${many(n)
			.map((i) => `*a${i}`)
			.join(", ")}]\nx-c: *b\n${web}`;

	test.each(readers)("%s", (_what, read, nothing) => {
		const text = anchors(25_000);
		expect(text.length).toBeGreaterThan(400 * 1024);
		expect(text.length).toBeLessThanOrEqual(512 * 1024);
		const start = performance.now();
		expect(read(text)).toEqual(nothing);
		expect(performance.now() - start).toBeLessThan(5000);
		// (larger than any compose file neod deploys)
		expect(read(`${web}# ${"x".repeat(512 * 1024)}\n`)).toEqual(nothing);
	});

	test("ordinary ones are, and so are merge keys and tags of Compose's own", () => {
		const t = `x-a: &a\n  labels: {neo.icon: /a.png}\n  volumes: &v ["/srv/x:/x"]\nservices:\n  web:\n    <<: *a\n    ports: !reset []\n  two:\n    volumes: *v\n`;
		expect(iconLabelOf(t, "web")).toBe("/a.png");
		expect(composeTextBindSources(t, "/srv/stacks/a")).toEqual([
			"/srv/x",
			"/srv/x",
		]);
		expect(plannedBinds(t, "/srv/stacks/a")).toHaveLength(2);
	});
});

describe("a compose file with a very large map", () => {
	test.each([
		["the desktop's icon", () => iconLabelOf(text, "web")],
		["the disk scan", () => plannedBinds(text, "/srv/stacks/a")],
		["the backup's binds", () => composeTextBindSources(text, "/srv/stacks/a")],
		[
			"the deploy's outside references",
			() =>
				composeRefs({
					composeFile: "/srv/stacks/a/compose.yaml",
					base: "/srv/stacks/a",
					projectDir: "/srv/stacks/a",
					read: () => text,
					refusal: () => null,
				}),
		],
	])("is read in linear time: %s", { timeout: 60_000 }, (_, read) => {
		const start = performance.now();
		read();
		expect(performance.now() - start).toBeLessThan(2500);
	});
});
