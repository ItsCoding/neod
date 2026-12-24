import { describe, expect, test } from "vitest";
import { withoutSecretOutputs } from "./memory-outputs.js";

// Made-up files and values only. The values have no known shape and no telling name: only where they stand gives them away.

const MARK = "[secret removed: secret file]";

/** Every line with VALUE goes, every line with KEEP stays. */
function cut(text: string) {
	const out = withoutSecretOutputs(text);
	expect(out).not.toContain("VALUE");
	for (const kept of text.match(/KEEP\w*/g) ?? []) expect(out).toContain(kept);
	expect(out).toContain(MARK);
	// the server walks over what the computer has cut
	expect(withoutSecretOutputs(out)).toBe(out);
	return out;
}
const same = (text: string) => expect(withoutSecretOutputs(text)).toBe(text);

describe("diffs of secret files", () => {
	test("git diff: the hunks of .env go, the next file stays", () => {
		const out = cut(
			[
				"diff --git a/.env b/.env",
				"index 83db48f..bf269f4 100644",
				"--- a/.env",
				"+++ b/.env",
				"@@ -1,3 +1,3 @@ INTERNAL_HOST=VALUE-0",
				" INTERNAL_HOST=VALUE-1",
				"-ENCRYPTION_SALT=VALUE-2",
				"+ENCRYPTION_SALT=VALUE-3",
				" SMTP_HOST=VALUE-4",
				"@@ -20 +20 @@",
				"-SIGNING=VALUE-5",
				"+SIGNING=VALUE-6",
				"diff --git a/src/app.ts b/src/app.ts",
				"--- a/src/app.ts",
				"+++ b/src/app.ts",
				"@@ -1 +1 @@",
				"-KEEP_OLD",
				"+KEEP_NEW",
			].join("\n"),
		);
		expect(out).toContain("diff --git a/.env b/.env");
	});

	test("context lines a tool stripped, and what follows the hunk", () => {
		cut(
			"diff --git a/app/.env.local b/app/.env.local\n@@ -1,3 +1,3 @@\n A=VALUE-1\n\n-B=VALUE-2\n+B=VALUE-3\nKEEP: the tests passed",
		);
	});

	test("git log -p and git show: up to the next commit", () => {
		cut(
			"commit 3f2a9c1\n    KEEP_MESSAGE\n\ndiff --git a/prod.env b/prod.env\nnew file mode 100644\n@@ -0,0 +1,2 @@\n+A=VALUE-1\n+B=VALUE-2\ncommit 1a2b3c4d\nAuthor: KEEP_AUTHOR\n",
		);
	});

	test("renamed from a secret file, and to one", () => {
		cut(
			"diff --git a/.env b/config/settings.txt\nsimilarity index 90%\nrename from .env\nrename to config/settings.txt\n@@ -1 +1 @@\n-A=VALUE-1\n+A=VALUE-2",
		);
		cut(
			"diff --git a/settings.txt b/server.pem\nrename from settings.txt\nrename to server.pem\n@@ -1 +1 @@\n-VALUE-1\n+VALUE-2",
		);
	});

	test("combined diffs of a merge", () => {
		cut(
			"diff --cc .env\nindex 1,2..3\n--- a/.env\n+++ b/.env\n@@@ -1,1 -1,1 +1,2 @@@\n- A=VALUE-1\n -A=VALUE-2\n++A=VALUE-3\n",
		);
	});

	test("diff -r and plain unified and context diffs", () => {
		cut("diff -r a/.env b/.env\n1c1\n< A=VALUE-1\n---\n> A=VALUE-2");
		cut(
			"--- old/.env\t2026-01-01\n+++ new/.env\t2026-01-02\n@@ -1 +1 @@\n-A=VALUE-1\n+A=VALUE-2",
		);
		cut(
			"*** old/.env\n--- new/.env\n***************\n*** 1 ****\n! A=VALUE-1\n--- 1 ----\n! A=VALUE-2",
		);
	});

	test("with colours, without prefixes, in a graph, indented in an answer", () => {
		cut(
			"\x1b[1mdiff --git a/.env b/.env\x1b[m\n\x1b[36m@@ -1 +1 @@\x1b[m\n\x1b[31m-A=VALUE-1\x1b[m\n\x1b[32m+A=VALUE-2\x1b[m",
		);
		cut("diff --git .env .env\n@@ -1 +1 @@\n-A=VALUE-1\n+A=VALUE-2");
		cut(
			"* commit 3f2a9c1\n| diff --git a/.env b/.env\n| @@ -1 +1 @@\n| -A=VALUE-1\n| +A=VALUE-2",
		);
		cut(
			"Here it is:\n\n    diff --git a/.env b/.env\n    @@ -1 +1 @@\n    -A=VALUE-1\n    +A=VALUE-2\n\nKEEP_PROSE",
		);
	});

	test("a hunk cut short by the tool goes to the end of the file's part", () => {
		cut(
			"diff --git a/.env b/.env\n@@ -1,900 +1,900 @@\n A=VALUE-1\n... [500 lines truncated] ...\n B=VALUE-2\n",
		);
	});

	test("other files' diffs stay as they are", () => {
		same(
			"diff --git a/src/env.ts b/src/env.ts\n--- a/src/env.ts\n+++ b/src/env.ts\n@@ -1 +1 @@\n-const a = 1\n+const a = 2",
		);
		same("--- before\nconst a = 1\n+++ after\nconst a = 2");
		same("diff --stat\n .env | 2 +-");
	});
});

describe("lines of searches in secret files", () => {
	test.each([
		"./.env:SMTP_HOST=VALUE",
		".env:12:SMTP_HOST=VALUE",
		"config/prod.env-11-SMTP_HOST=VALUE",
		"deploy/.env.production: SMTP_HOST=VALUE",
		"HEAD:.env:3:SMTP_HOST=VALUE",
		"stash@{0}:app/.env:SMTP_HOST=VALUE",
		"C:\\work\\app\\.env:3:SMTP_HOST=VALUE",
		"\x1b[35m.env\x1b[m:\x1b[32m3\x1b[m:SMTP_HOST=VALUE",
		"> .env:3:SMTP_HOST=VALUE",
		"my project/.env:SMTP_HOST=VALUE",
		"certs/server.key:2:VALUE",
		"/run/secrets/db:VALUE",
	])("%j", (line) => {
		const out = cut(`src/a.ts:1:KEEP_A\n${line}\nsrc/b.ts:2:KEEP_B`);
		expect(out.split("\n")).toHaveLength(3);
	});

	test("ripgrep headings: the block under the name", () => {
		cut(".env\n3:SMTP_HOST=VALUE\n7:SIGNING=VALUE\n\nsrc/a.ts\n1:KEEP_CODE");
		cut(
			"src/a.ts\nKEEP_CODE\n\napp/.env\nSMTP_HOST=VALUE\n\nSIGNING=VALUE\n\nsrc/b.ts\nKEEP_MORE",
		);
		cut("== results\n.env\n3:SMTP_HOST=VALUE");
	});

	test("head and tail of several files", () => {
		cut(
			"==> a.txt <==\nKEEP_A\n\n==> .env <==\nSMTP_HOST=VALUE\n\nSIGNING=VALUE\n\n==> b.txt <==\nKEEP_B",
		);
	});

	test("listings, prose and code are left alone", () => {
		same(".env\n.env.example\nDockerfile\nREADME.md");
		same("./app/.env\n./web/.env\n./web/server.pem");
		same("cat: .env: No such file or directory");
		same("error: could not read .env: permission denied");
		same("Note about .env: never commit it.");
		same('src/a.ts:1: dotenv.config({ path: ".env" })');
		same("import.meta.env: the build's variables");
		same("src/secrets.ts:4: export const name = 1");
	});
});

test("a long text full of near matches is read in one pass", () => {
	for (const unit of [
		"a-1-",
		"a:",
		".env\n",
		"diff ",
		"--- a\n",
		"==> x <==\n",
		"@@ -1 +1 @@\n",
		".env\n\n",
	]) {
		const text = unit.repeat(Math.ceil(200_000 / unit.length));
		const before = performance.now();
		withoutSecretOutputs(text);
		expect(performance.now() - before).toBeLessThan(500);
	}
});

describe("ordinary text that only looks like a secret file's", () => {
	test.each([
		["a line about a key file", "server.key: KEEP unreadable, check the mode"],
		["a property in a log", "event.key: KEEP\ne.key: KEEP2\nitem.key: KEEP3"],
		[
			"a compiler's line about a file",
			"secrets.yaml:12: KEEP error: mapping values are not allowed",
		],
		[
			"a file's name alone on a line",
			"## Setup\n\n.env\nKEEP holds the settings.\nKEEP2 more lines.",
		],
		[
			"an example to copy, named alone",
			"Run:\n\n.env.example\nKEEP then edit it.",
		],
		["a command told in prose", "diff .env.example .env\n KEEP"],
		[
			"a list after such a line",
			"copy .env.example to .env, then:\n- KEEP one\n  KEEP2 two",
		],
		[
			"a build file in a folder of secrets",
			"diff --git a/src/secrets/go.mod b/src/secrets/go.mod\n@@ -1 +1 @@\n-KEEP\n+KEEP2",
		],
	])("stays: %s", (_name, text) => same(text));

	test.each([
		["a search's line", ".env:API_TOKEN_NAME=VALUE"],
		["a search's line with its number", "secrets.yaml:12:pass: VALUE"],
		["a search's line in a folder", "config/server.key: VALUE"],
		["a heading over assignments", ".env\nA_NAME=VALUE\nB=VALUE"],
		[
			"a diff typed with its option",
			"diff -r a/.env b/.env\n1c1\n< A=VALUE\n---\n> A=VALUE2",
		],
	])("still goes: %s", (_name, text) => {
		cut(text);
	});

	test("headings over long listings are read once", () => {
		for (const unit of [".env\n1-a\n", ".env\nA=1\n"]) {
			const text = unit.repeat(Math.ceil(64_000 / unit.length));
			const before = performance.now();
			withoutSecretOutputs(text);
			expect(performance.now() - before).toBeLessThan(300);
		}
	});
});
