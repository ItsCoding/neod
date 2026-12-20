import { describe, expect, it } from "vitest";
import {
	diffLines,
	diffStat,
	firstServiceName,
	formatCompose,
	hunks,
	outlineOf,
	serviceChanges,
	syntaxIssues,
} from "./yaml-tools";

const FILE = `services:
  web:
    image: nginx:1.27
    ports:
      - "8080:80"
  db:
    image: postgres:16
volumes:
  data: {}
`;

describe("outlineOf", () => {
	it("lists services and volumes with their lines", () => {
		const outline = outlineOf(FILE);
		expect(outline.services.map((s) => [s.name, s.line, s.image])).toEqual([
			["web", 2, "nginx:1.27"],
			["db", 6, "postgres:16"],
		]);
		expect(outline.volumes.map((v) => v.name)).toEqual(["data"]);
		expect(outline.top.volumes).toBe(8);
	});

	it("is empty for an empty text and for text that is not a map", () => {
		expect(outlineOf("").services).toEqual([]);
		expect(outlineOf("- a\n- b\n").services).toEqual([]);
	});

	it("names the first service for the wizard", () => {
		expect(firstServiceName(FILE)).toBe("web");
		expect(firstServiceName("")).toBeNull();
	});
});

describe("syntaxIssues", () => {
	it("is silent for a valid file and for an empty one", () => {
		expect(syntaxIssues(FILE)).toEqual([]);
		expect(syntaxIssues("  \n")).toEqual([]);
	});

	it("reports a broken file with a line", () => {
		const issues = syntaxIssues("services:\n  web:\n   image: a\n  db: [\n");
		expect(issues.length).toBeGreaterThan(0);
		expect(issues[0]?.level).toBe("error");
		expect(issues[0]?.line).toBeGreaterThan(0);
	});
});

describe("formatCompose", () => {
	it("re-indents to two spaces and keeps comments", () => {
		const out = formatCompose("services:\n    web:\n        image: a # keep\n");
		expect(out).toBe("services:\n  web:\n    image: a # keep\n");
	});

	it("returns invalid text unchanged", () => {
		const broken = "services: [\n";
		expect(formatCompose(broken)).toBe(broken);
	});
});

describe("diffLines", () => {
	it("marks changed lines and numbers both sides", () => {
		const ops = diffLines("a\nb\nc", "a\nB\nc");
		expect(ops.map((o) => `${o.t}${o.text}`)).toEqual(["=a", "-b", "+B", "=c"]);
		expect(ops[1]).toMatchObject({ a: 2 });
		expect(ops[2]).toMatchObject({ b: 2 });
		expect(ops[3]).toMatchObject({ a: 3, b: 3 });
		expect(diffStat(ops)).toEqual({ add: 1, del: 1 });
	});

	it("handles an empty side", () => {
		expect(diffStat(diffLines("", "x\ny"))).toEqual({ add: 2, del: 0 });
		expect(diffStat(diffLines("x\ny", ""))).toEqual({ add: 0, del: 2 });
		expect(diffLines("same", "same").every((o) => o.t === "=")).toBe(true);
	});

	it("groups changes into hunks with context", () => {
		const before = Array.from({ length: 30 }, (_, i) => `l${i}`).join("\n");
		const after = before.replace("l15", "changed");
		const groups = hunks(diffLines(before, after), 2);
		expect(groups).toHaveLength(1);
		expect(groups[0]?.lines).toHaveLength(6);
		expect(groups[0]?.header).toMatch(/^@@ -14,5 \+14,5 @@$/);
	});
});

describe("serviceChanges", () => {
	it("tells changed, added, removed and the images to pull", () => {
		const after = `services:
  web:
    image: nginx:1.28
  cache:
    image: redis:7
volumes:
  data: {}
`;
		const out = serviceChanges(FILE, after);
		expect(out.changed).toEqual(["web"]);
		expect(out.added).toEqual(["cache"]);
		expect(out.removed).toEqual(["db"]);
		expect(out.pulls.sort()).toEqual(["nginx:1.28", "redis:7"]);
		expect(out.topChanged).toBe(false);
	});

	it("sees a changed top-level volume", () => {
		const after = FILE.replace("data: {}", "data: {}\n  more: {}");
		expect(serviceChanges(FILE, after).topChanged).toBe(true);
	});
});
