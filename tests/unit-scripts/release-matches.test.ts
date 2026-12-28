import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

// neo_release_matches (install/lib.sh): stage 40 reuses an installed release folder only when its VERSION, app and web are the
// files of the release being installed. And stage 40 itself calls it before it trusts a folder of the same version.

const install = join(import.meta.dirname, "..", "..", "install");
let dir = "";
const p = (name: string) => join(dir, name);

/** A release tree (what the tarball holds below neo/): VERSION, app/ and web/. */
function tree(name: string, files: Record<string, string> = {}) {
	const base: Record<string, string> = {
		VERSION: "1.2.3\n",
		"app/main.js": "console.log(1)\n",
		"app/drizzle/0001.sql": "select 1;\n",
		"web/index.html": "<html></html>\n",
	};
	for (const [file, text] of Object.entries({ ...base, ...files })) {
		mkdirSync(join(p(name), file, ".."), { recursive: true });
		writeFileSync(join(p(name), file), text);
	}
}

const matches = (installed: string, src: string) =>
	spawnSync(
		"bash",
		[
			"-c",
			`. '${join(install, "lib.sh")}'; neo_release_matches "$1" "$2"`,
			"x",
			installed,
			src,
		],
		{ encoding: "utf8" },
	).status;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-release-matches-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("neo_release_matches", () => {
	test("the same files match, with the Node link and a worker's IMAGE_ID the installed folder has on top", () => {
		tree("src", { "app/icloud-worker/Dockerfile": "FROM scratch\n" });
		tree("installed", {
			"app/icloud-worker/Dockerfile": "FROM scratch\n",
			"app/icloud-worker/IMAGE_ID": `sha256:${"a".repeat(64)}\n`,
		});
		writeFileSync(join(p("installed"), "node"), "link stands here");
		expect(matches(p("installed"), p("src"))).toBe(0);
	});

	test("the neod command's files count too, and a release without them matches one without them", () => {
		tree("src", { "cli/dist/neod-linux-amd64": "one" });
		tree("installed", { "cli/dist/neod-linux-amd64": "one" });
		expect(matches(p("installed"), p("src"))).toBe(0);
		tree("installed", { "cli/dist/neod-linux-amd64": "two" });
		expect(matches(p("installed"), p("src"))).not.toBe(0);
		rmSync(join(p("installed"), "cli"), { recursive: true });
		expect(matches(p("installed"), p("src"))).not.toBe(0);
	});

	test.each([
		["a changed file in app", { "app/main.js": "evil()\n" }],
		["a file added to app", { "app/extra.js": "x\n" }],
		["a changed file in web", { "web/index.html": "<html>other</html>\n" }],
		["another VERSION", { VERSION: "1.2.4\n" }],
	])("%s is a difference", (_, change) => {
		tree("src");
		tree("installed", change);
		expect(matches(p("installed"), p("src"))).not.toBe(0);
	});

	test("a file missing from the installed folder, a missing folder and a missing web are differences", () => {
		tree("src");
		tree("installed");
		rmSync(join(p("installed"), "app", "drizzle"), { recursive: true });
		expect(matches(p("installed"), p("src"))).not.toBe(0);
		expect(matches(p("nothing"), p("src"))).not.toBe(0);
		tree("partial");
		rmSync(join(p("partial"), "web"), { recursive: true });
		expect(matches(p("partial"), p("src"))).not.toBe(0);
	});
});

describe("stage 40 uses it", () => {
	const stage = readFileSync(join(install, "stages", "40-app.sh"), "utf8");

	test("the neod command's files are installed beside app and web, where the server looks for them", () => {
		expect(stage).toContain(
			'cp -a --no-preserve=ownership "$RELEASE_SRC/cli" "$staging/"',
		);
	});

	test("a same-version folder with other content is replaced, and refused while it is the running release", () => {
		expect(stage).toContain('neo_release_matches "$release" "$RELEASE_SRC"');
		const check = stage.indexOf("neo_release_matches");
		const reuse = stage.indexOf("is already installed");
		expect(check).toBeGreaterThan(0);
		expect(check).toBeLessThan(reuse);
		expect(stage).toContain('rm -rf "$release"');
		expect(stage).toMatch(
			/die "release \$VERSION is installed and running with other content/,
		);
	});
});
