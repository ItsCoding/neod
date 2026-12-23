import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, test } from "vitest";
import {
	check,
	formatHit,
	GENERIC,
	globToRegExp,
	loadExceptions,
	loadPatterns,
	parseExceptions,
	parseList,
	parsePersonalPatterns,
	scanForLeaks,
	selectFiles,
} from "../../scripts/publish-export.mjs";

/** The generic patterns alone, for tests that need no personal file. */
const GENERIC_RES = GENERIC.map((p: { re: RegExp }) => p.re);

// The export script against a throwaway git repository: it carries the real script and the real deny/allow lists, so the
// test sees what the real export does. Leaks are built from pieces so that this file does not match its own scan.
const repoRoot = join(import.meta.dirname, "..", "..");
const made: string[] = [];
afterEach(() => {
	for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "neo-export-"));
	made.push(d);
	return d;
}

const gitEnv = {
	...process.env,
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.com",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.com",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_SYSTEM: "/dev/null",
};

function run(cmd: string, args: string[], cwd: string) {
	return spawnSync(cmd, args, { cwd, env: gitEnv, encoding: "utf8" });
}

function put(repo: string, rel: string, text: string, mode = 0o644) {
	const file = join(repo, rel);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
	chmodSync(file, mode);
}

/** Paths of the deny list (one concrete file per glob) and kept paths. */
const DENIED = [
	"docs/superpowers/plans/a.md",
	"docs/design/mocks/b.html",
	`docs/${"private"}/runbook.md`,
	".superpowers/sdd/c.md",
	".claude/settings.json",
	".codegraph/db.sqlite",
	".vscode/settings.json",
	"CLAUDE.local.md",
	"AGENTS.local.md",
	"install/dev-target/local.env",
	"publish/personal-patterns.local.txt",
	".DS_Store",
	"apps/web/.DS_Store",
];
const KEPT = [
	"README.md",
	"apps/server/index.ts",
	"docs/guide.md",
	"CLAUDE.md",
	"install/run.sh",
];

/** A committed fixture repo with the real script and lists; `extra` files are committed too. */
function fixture(extra: Record<string, string> = {}): string {
	const repo = tmp();
	run("git", ["init", "-q", "-b", "main"], repo);
	mkdirSync(join(repo, "scripts"));
	mkdirSync(join(repo, "publish"));
	copyFileSync(
		join(repoRoot, "scripts/publish-export.mjs"),
		join(repo, "scripts/publish-export.mjs"),
	);
	for (const f of ["deny.txt", "allow.txt", "scan-exceptions.txt"]) {
		copyFileSync(join(repoRoot, "publish", f), join(repo, "publish", f));
	}
	put(repo, ".gitignore", "publish/personal-patterns.local.txt\n");
	for (const p of [...DENIED, ...KEPT]) put(repo, p, `content of ${p}\n`);
	// the export requires a personal pattern file; this one matches nothing in the fixture
	put(repo, "publish/personal-patterns.local.txt", "zz-no-such-value\n");
	put(repo, "install/run.sh", "#!/bin/sh\necho hi\n", 0o755);
	for (const [p, t] of Object.entries(extra)) put(repo, p, t);
	run("git", ["add", "-f", "."], repo);
	run("git", ["commit", "-q", "-m", "fixture"], repo);
	return repo;
}

/** In the real repository the local pattern file is ignored and untracked; the fixture tracks it to test the deny list. */
function untrackLocalPatterns(repo: string) {
	run(
		"git",
		["rm", "-q", "--cached", "publish/personal-patterns.local.txt"],
		repo,
	);
	run("git", ["commit", "-q", "-m", "untrack"], repo);
}

function exportTo(repo: string, target: string) {
	return run("node", [join(repo, "scripts/publish-export.mjs"), target], repo);
}

function listing(dir: string): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const e of readdirSync(d, { withFileTypes: true })) {
			const abs = join(d, e.name);
			if (e.isDirectory()) walk(abs);
			else out.push(abs.slice(dir.length + 1));
		}
	};
	walk(dir);
	return out.sort();
}

// Pieces of things that must never be public, joined only at run time.
const PEM = `${"-".repeat(5)}BEGIN OPENSSH ${"PRIVATE"} KEY${"-".repeat(5)}`;
const ANTHROPIC = `sk-${"ant"}-api03-${"A".repeat(30)}`;
const MAC_HOME = ["", "Users", "somebody", "notes"].join("/");
const LINUX_HOME = ["", "home", "somebody", "notes"].join("/");
const LAN = ["10", "99", "88", "77"].join(".");
const TAILNET = ["box", "tail1234", "ts", "net"].join(".");

describe("publish export", () => {
	test("exports tracked files, leaves out every denied path, keeps the executable bit, writes the manifest next to the target, not into it", () => {
		const repo = fixture();
		const target = join(tmp(), "out");
		const r = exportTo(repo, target);
		expect(r.status, r.stderr).toBe(0);
		const files = listing(target);
		expect(files).toEqual(
			[
				...KEPT,
				".gitignore",
				"publish/allow.txt",
				"publish/deny.txt",
				"publish/scan-exceptions.txt",
				"scripts/publish-export.mjs",
			].sort(),
		);
		for (const p of DENIED) expect(existsSync(join(target, p)), p).toBe(false);
		expect(statSync(join(target, "install/run.sh")).mode & 0o777).toBe(0o755);
		expect(statSync(join(target, "README.md")).mode & 0o777).toBe(0o644);
		// the manifest names a private commit: it lies next to the target, never in it
		expect(existsSync(join(target, "EXPORT-MANIFEST.txt"))).toBe(false);
		const manifest = readFileSync(`${target}-EXPORT-MANIFEST.txt`, "utf8");
		const head = run("git", ["rev-parse", "HEAD"], repo).stdout.trim();
		expect(manifest).toContain(`source-commit: ${head}`);
		expect(manifest).toContain(`denied: ${DENIED.length}`);
		expect(manifest).toContain("files: 10");
	});

	test("the export never changes the repository (no git write)", () => {
		const repo = fixture();
		const before = run(
			"git",
			["status", "--porcelain", "--ignored"],
			repo,
		).stdout;
		exportTo(repo, join(tmp(), "out"));
		expect(
			run("git", ["status", "--porcelain", "--ignored"], repo).stdout,
		).toBe(before);
		expect(existsSync(join(repo, ".git/index.lock"))).toBe(false);
	});

	test("refuses a dirty working tree and writes nothing", () => {
		for (const dirty of [
			(repo: string) => put(repo, "README.md", "changed\n"),
			(repo: string) => put(repo, "new-file.txt", "untracked\n"),
		]) {
			const repo = fixture();
			dirty(repo);
			const target = join(tmp(), "out");
			const r = exportTo(repo, target);
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("working tree is dirty");
			expect(existsSync(target)).toBe(false);
		}
	});

	test("refuses a target that is not empty and leaves it alone", () => {
		const repo = fixture();
		const target = tmp();
		put(target, "keep.txt", "mine\n");
		const r = exportTo(repo, target);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("target is not empty");
		expect(listing(target)).toEqual(["keep.txt"]);
	});

	test("accepts an existing empty target directory", () => {
		const repo = fixture();
		const target = tmp();
		expect(exportTo(repo, target).status).toBe(0);
		expect(existsSync(join(target, "README.md"))).toBe(true);
	});

	test("refuses a target that contains the repository", () => {
		const repo = fixture();
		const r = exportTo(repo, dirname(repo));
		expect(r.status).toBe(1);
	});

	test.each([
		["a private key header", PEM],
		["an Anthropic key", ANTHROPIC],
		["a macOS home directory", MAC_HOME],
		["a tailnet name", TAILNET],
		[
			"a reference into the private docs",
			`see docs/${"private"}/nuc-runbook.md`,
		],
	])("fails closed on %s: masked message, target emptied", (_name, leak) => {
		const repo = fixture({
			"apps/server/leaky.ts": `// ok\nconst x = "${leak}";\n`,
		});
		const target = join(tmp(), "out");
		const r = exportTo(repo, target);
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/apps\/server\/leaky\.ts:2 <hit: pattern \d+>/);
		expect(r.stderr).not.toContain(leak);
		expect(r.stdout).not.toContain(leak);
		expect(existsSync(target)).toBe(false);
	});

	test("a hit in an existing empty target empties it again", () => {
		const repo = fixture({ "leak.txt": `${PEM}\n` });
		const target = tmp();
		expect(exportTo(repo, target).status).toBe(1);
		expect(readdirSync(target)).toEqual([]);
	});

	test("neutral values and the neutral login user pass", () => {
		const repo = fixture({
			"ok.txt": [
				["192", "168", "1", "10"].join("."),
				["192", "168", "50", "7"].join("."),
				"/home/user/.ssh",
				"/Users/user/Desktop",
				"neo.example-tailnet.ts.net",
				"sk-ant- is the prefix a validator checks",
			].join("\n"),
		});
		const r = exportTo(repo, join(tmp(), "out"));
		expect(r.status, r.stderr).toBe(0);
	});

	test("generic private addresses and other Linux home folders are examples, not leaks", () => {
		const repo = fixture({
			"examples.txt": [LAN, LINUX_HOME, "/home/somebody"].join("\n"),
			"features/home/page.ts": "export {};\n",
		});
		const r = exportTo(repo, join(tmp(), "out"));
		expect(r.status, r.stderr).toBe(0);
	});

	test.each([
		["is missing", undefined],
		["has only comments and blank lines", "# nothing here\n\n"],
	])(
		"the export and --check fail when the personal pattern file %s",
		(_name, content) => {
			const repo = fixture();
			untrackLocalPatterns(repo);
			if (content === undefined) {
				rmSync(join(repo, "publish/personal-patterns.local.txt"));
			} else {
				put(repo, "publish/personal-patterns.local.txt", content);
			}
			const target = join(tmp(), "out");
			const r = exportTo(repo, target);
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("personal-patterns.local.txt is missing");
			expect(existsSync(target)).toBe(false);
			const c = run(
				"node",
				[join(repo, "scripts/publish-export.mjs"), "--check"],
				repo,
			);
			expect(c.status).toBe(1);
			expect(c.stderr).toContain("missing or has no patterns");
			expect(c.stdout).not.toContain("leak hit");
		},
	);

	test("fails on a secret-looking file name", () => {
		const repo = fixture({ "config/server.key": "x\n" });
		const r = exportTo(repo, join(tmp(), "out"));
		expect(r.status).toBe(1);
		expect(r.stderr).toContain(
			"config/server.key <hit: secret-looking file name>",
		);
	});

	test("reads publish/personal-patterns.local.txt when present, masked, and keeps the file out", () => {
		const repo = fixture({ "docs/notes.md": "written by zorbla-the-owner\n" });
		const target = join(tmp(), "out");
		expect(exportTo(repo, target).status).toBe(0);
		rmSync(target, { recursive: true });
		untrackLocalPatterns(repo);
		put(
			repo,
			"publish/personal-patterns.local.txt",
			"# mine\n\nzorbla-the-OWNER\n",
		);
		expect(run("git", ["status", "--porcelain"], repo).stdout).toBe("");
		const r = exportTo(repo, target);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain(
			`docs/notes.md:1 <hit: pattern ${GENERIC.length + 1}>`,
		);
		expect(r.stderr).not.toContain("zorbla");
		expect(existsSync(target)).toBe(false);
	});

	test("a personal pattern also catches a path", () => {
		const repo = fixture({ "docs/zorbla-runbook.md": "plain\n" });
		untrackLocalPatterns(repo);
		put(repo, "publish/personal-patterns.local.txt", "zorbla\n");
		const r = exportTo(repo, join(tmp(), "out"));
		expect(r.status).toBe(1);
		expect(r.stderr).toContain(
			"docs/zorbla-runbook.md <hit: path matches pattern",
		);
	});

	test("--check writes nothing and reports counts", () => {
		const repo = fixture();
		const r = run(
			"node",
			[join(repo, "scripts/publish-export.mjs"), "--check"],
			repo,
		);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("10 files would be exported");
		expect(r.stdout).toContain(`${DENIED.length} left out`);
	});

	test("no target and bad flags print the usage", () => {
		const repo = fixture();
		const r = run("node", [join(repo, "scripts/publish-export.mjs")], repo);
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("usage:");
	});

	test("a missing allow list fails closed", () => {
		const repo = fixture();
		rmSync(join(repo, "publish/allow.txt"));
		run("git", ["commit", "-qam", "drop allow"], repo);
		const r = exportTo(repo, join(tmp(), "out"));
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("publish/allow.txt is missing");
	});
});

describe("scanForLeaks and loadPatterns", () => {
	test("hits carry file, line and pattern number, never the text", () => {
		const root = tmp();
		put(root, "a/b.txt", `fine\n${ANTHROPIC}\n`);
		put(root, "bin.dat", `\0${PEM}`);
		const hits = scanForLeaks(root, GENERIC_RES);
		expect(hits).toEqual([
			{ file: "a/b.txt", line: 2, pattern: 2, kind: "content" },
			{ file: "bin.dat", line: 2, pattern: 1, kind: "binary" },
		]);
		expect(JSON.stringify(hits)).not.toContain("AAAA");
		expect(formatHit(hits[0] as (typeof hits)[number])).toBe(
			"a/b.txt:2 <hit: pattern 2>",
		);
	});

	test("a binary file is scanned as bytes, for the personal patterns too, once per pattern", () => {
		const root = tmp();
		const zorbla = Buffer.from("\0\x01zorbla\nzorbla\0\xff\xfe", "latin1");
		writeFileSync(join(root, "icon.bin"), zorbla);
		put(root, "clean.bin", "\0\0no match here\0");
		const hits = scanForLeaks(root, [
			...GENERIC_RES,
			...parsePersonalPatterns("zorbla\n"),
		]);
		expect(hits).toEqual([
			{
				file: "icon.bin",
				line: 2,
				pattern: GENERIC.length + 1,
				kind: "binary",
			},
		]);
		expect(formatHit(hits[0] as (typeof hits)[number])).toBe(
			`icon.bin <hit: pattern ${GENERIC.length + 1} in the bytes of a binary file>`,
		);
	});

	test("a binary file is also read as UTF-16 (both alignments); compressed content is a documented limit", () => {
		const patterns = [...GENERIC_RES, ...parsePersonalPatterns("zorbla\n")];
		const root = tmp();
		const wide = Buffer.from("zorbla", "utf16le");
		writeFileSync(
			join(root, "even.bin"),
			Buffer.concat([Buffer.from([0, 1]), wide]),
		);
		writeFileSync(
			join(root, "odd.bin"),
			Buffer.concat([Buffer.from([0, 1, 2]), wide]),
		);
		writeFileSync(
			join(root, "zipped.bin"),
			Buffer.concat([Buffer.from([0]), gzipSync("zorbla")]),
		);
		writeFileSync(join(root, "clean.bin"), Buffer.from("no match", "utf16le"));
		const hits = scanForLeaks(root, patterns);
		expect(hits.map((h) => h.file).sort()).toEqual(["even.bin", "odd.bin"]);
		expect(new Set(hits.map((h) => h.kind))).toEqual(new Set(["binary"]));
	});

	describe("the public IPv4 rule (pattern 7)", () => {
		const rule = GENERIC_RES[6] as {
			test(text: string, file?: string): boolean;
		};
		const ip = (...o: string[]) => o.join(".");

		test("is the seventh generic pattern", () => {
			expect(rule.test(`host ${ip("93", "184", "216", "1")}`)).toBe(true);
		});

		test("flags a public address in any spelling of the line", () => {
			for (const o of [
				["93", "184", "216", "1"],
				["45", "67", "89", "12"],
				["12", "34", "56", "78"],
				["200", "1", "1", "1"],
			]) {
				const a = ip(...o);
				expect(rule.test(a), a).toBe(true);
				expect(rule.test(`"publicIp": "${a}",`), a).toBe(true);
				expect(rule.test(`curl http://${a}/x`), a).toBe(true);
				expect(rule.test(`${a}:8080`), a).toBe(true);
			}
		});

		test("lets documentation, private, shared, loopback, link-local and reserved addresses pass", () => {
			for (const a of [
				ip("192", "0", "2", "1"),
				ip("198", "51", "100", "7"),
				ip("203", "0", "113", "42"),
				ip("10", "1", "2", "3"),
				ip("172", "16", "0", "1"),
				ip("172", "31", "255", "255"),
				ip("192", "168", "1", "1"),
				ip("100", "64", "0", "7"),
				ip("100", "127", "255", "255"),
				ip("127", "0", "0", "1"),
				ip("169", "254", "1", "1"),
				ip("0", "0", "0", "0"),
				ip("224", "0", "0", "1"),
				ip("255", "255", "255", "0"),
				ip("198", "18", "0", "1"),
			]) {
				expect(rule.test(a), a).toBe(false);
			}
		});

		test("lets the reviewed allowlist through, and only those exact ranges", () => {
			expect(rule.test("dns 8.8.8.8 and 1.1.1.1 and 9.9.9.9")).toBe(false);
			expect(rule.test(ip("8", "8", "4", "4"))).toBe(false);
			expect(rule.test(ip("140", "82", "121", "4"))).toBe(false);
			// single addresses only: the neighbours of an allowed address are not allowed, a provider's range is not either
			expect(rule.test(ip("8", "8", "8", "9"))).toBe(true);
			expect(rule.test(ip("140", "82", "121", "7"))).toBe(true);
			expect(rule.test(ip("78", "46", "99", "1"))).toBe(true);
			expect(rule.test(ip("104", "18", "2", "2"))).toBe(true);
			expect(rule.test(ip("9", "9", "9", "10"))).toBe(true);
			expect(rule.test(ip("1", "1", "1", "2"))).toBe(true);
		});

		test("tells version numbers, user agents and impossible octets from addresses", () => {
			for (const text of [
				"Chrome/130.0.0.0 Safari/537.36",
				"Edg/130.0.0.0",
				"version 12.34.56.78",
				"Version: 12.34.56.78",
				"v12.34.56.78",
				"^12.34.56.78",
				"~12.34.56.78",
				">=12.34.56.78",
				"<= 12.34.56.78",
				"==12.34.56.78",
				"12.34.56.78.9",
				"12.34.56.789",
				"12.34.056.78",
				"x12.34.56.78",
			]) {
				expect(rule.test(text), text).toBe(false);
			}
		});

		test("a package name and a version is a version only in a package file", () => {
			const pkg = `left-pad@${ip("12", "34", "56", "78")}`;
			expect(rule.test(pkg, "pnpm-lock.yaml")).toBe(false);
			expect(rule.test(pkg, "apps/web/package.json")).toBe(false);
			expect(rule.test(pkg, "docs/notes.md")).toBe(true);
			expect(rule.test(pkg)).toBe(true);
		});

		// What a capture, a log or a config of a real host holds: each of these is an address, none is a version number.
		test("finds the planted shapes of a capture, a log and a config", () => {
			const a = ip("93", "184", "216", "1");
			const dashed = ["93", "184", "216", "1"].join("-");
			for (const text of [
				`ip=${a}`,
				`PUBLIC_IP=${a}`,
				`src=${ip("10", "0", "0", "5")} dst=${a} sport=1234`,
				`  - ${a}`,
				`- ${a}`,
				`gateway -> ${a}`,
				`<td>${a}</td>`,
				`root@${a}`,
				`postgres://user:pass@${a}:5432/db`,
				`remote:${a}`,
				`"${a}_old"`,
				`host_${a}`,
				`ptr ${dashed}.dyn.example.net`,
				`peer: [${["93", "184", "216", "1"].join(", ")}]`,
				`ip = [${["93", "184", "216", "1"].join(", ")}]`,
			]) {
				expect(rule.test(text), text.replace(/\d/g, "9")).toBe(true);
			}
		});

		test("test data that only looks like an address is not one", () => {
			for (const text of [
				"for (const v of [2, 4, 6, 8]) {",
				"decodePng(header(4, 4, 16, 2))",
				"iputils(37, [3, 20, 36, 37])",
				"2026-12-20-07-30",
				"10-20-30-40 is private",
				"300-1-1-1",
			]) {
				expect(rule.test(text), text).toBe(false);
			}
		});

		test("a hit names file and line, never the address", () => {
			const root = tmp();
			put(root, "a.txt", `ok\nserver ${ip("93", "184", "216", "1")}\n`);
			const hits = scanForLeaks(root, GENERIC_RES);
			expect(hits).toEqual([
				{ file: "a.txt", line: 2, pattern: 7, kind: "content" },
			]);
			expect(JSON.stringify(hits)).not.toContain("184");
		});

		test("binary files do not trigger it (packets and fonts hold numbers, not addresses)", () => {
			const root = tmp();
			put(root, "cap.bin", `\0${ip("93", "184", "216", "1")}\0`);
			expect(scanForLeaks(root, GENERIC_RES)).toEqual([]);
		});
	});

	describe("the public IPv6 rule (pattern 8)", () => {
		const rule = GENERIC_RES[7] as {
			test(text: string, file?: string): boolean;
		};
		const v6 = (...g: string[]) => g.join(":");

		test("flags a global unicast address, short or long, inside a line", () => {
			for (const a of [
				v6("2a02", "1234", "1", "2", "", "7"),
				v6("2003", "de", "1", "", "1"),
				v6("2a02", "1234", "1", "2", "aaaa", "bbbb", "cccc", "1"),
				v6("3fff", "", "1"),
			]) {
				expect(rule.test(a), a).toBe(true);
				expect(rule.test(`"ip": "${a}/64",`), a).toBe(true);
				expect(rule.test(`[${a}]:443`), a).toBe(true);
			}
		});

		test("finds an address after a colon, before a full stop and next to words made of hex letters", () => {
			const a = v6("2a02", "1234", "1", "2", "", "7");
			for (const text of [
				`addr:${a}`,
				`Address:${a}.`,
				`${a}.`,
				`id:${a}`,
				`dead beef ${a}, next`,
				`ip6=${a}`,
				`<td>${a}</td>`,
			]) {
				expect(rule.test(text), text.replace(/[0-9a-f]/g, "x")).toBe(true);
			}
		});

		test("lets documentation, loopback, link-local, unique-local, mapped and the reviewed ones pass", () => {
			for (const a of [
				v6("2001", "db8", "1", "2", "", "7"),
				v6("2001", "0db8", "0001", "0002", "aaaa", "bbbb", "cccc", "dddd"),
				"::1",
				"fe80::1",
				"fd12:3456::7",
				"ff02::1",
				"64:ff9b::1",
				v6("2606", "4700", "", "1"),
				v6("2001", "4860", "4860", "", "8888"),
				v6("2002", "7f00", "1", ""),
			]) {
				expect(rule.test(a), a).toBe(false);
			}
		});

		test("does not read times, dates, MAC addresses or port pairs as addresses", () => {
			for (const t of [
				"12:30:45",
				"2019:05:10 12:00:00",
				"3c:22:fb:00:00:13",
				"2026-12-20T03:04:05",
				"0000:00:14.0",
				"1:8080:80",
				"aa:bb:cc:dd:ee:ff:00:11",
			]) {
				expect(rule.test(t), t).toBe(false);
			}
		});
	});

	test("exceptions waive the secret-shaped patterns for exact paths only", () => {
		const root = tmp();
		put(root, "fixtures/k.pem", `${PEM}\nAAAA\n`);
		put(root, "other/k.pem", `${PEM}\nAAAA\n`);
		put(root, "fixtures/k.txt", `${MAC_HOME}\n`);
		const hits = scanForLeaks(root, GENERIC_RES, {
			exceptions: new Set(["fixtures/k.pem", "fixtures/k.txt"]),
		});
		const files = hits.map((h) => h.file).sort();
		expect(files).toContain("other/k.pem");
		expect(files).not.toContain("fixtures/k.pem");
		// pattern 3 (a home directory) is not waivable
		expect(
			hits.some((h) => h.file === "fixtures/k.txt" && h.pattern === 3),
		).toBe(true);
	});

	test("a personal pattern hit is waived only inside the named text of the named file", () => {
		const root = tmp();
		put(root, "data.txt", "maker zorbla-tech ltd\nwritten by zorbla\n");
		put(root, "other.txt", "maker zorbla-tech ltd\n");
		const personal = parsePersonalPatterns("zorbla\n");
		const patterns = [...GENERIC_RES, ...personal];
		const { exceptions, fragments } = parseExceptions([
			"data.txt :: zorbla-tech",
		]);
		const hits = scanForLeaks(root, patterns, { exceptions, fragments });
		expect(hits.map((h) => `${h.file}:${h.line}`).sort()).toEqual([
			"data.txt:2",
			"other.txt:1",
		]);
	});

	test("a fragment waiver does not cover a second match outside the text, nor a generic pattern", () => {
		const root = tmp();
		put(root, "data.txt", `zorbla-tech and zorbla\n${PEM}\n`);
		const patterns = [...GENERIC_RES, ...parsePersonalPatterns("zorbla\n")];
		const { exceptions, fragments } = parseExceptions([
			"data.txt :: zorbla-tech",
		]);
		const hits = scanForLeaks(root, patterns, { exceptions, fragments });
		expect(hits.map((h) => `${h.line}:${h.pattern}`).sort()).toEqual([
			`1:${GENERIC.length + 1}`,
			"2:1",
		]);
	});

	test("parseExceptions: plain paths and `path :: text` lines; a half line is refused", () => {
		const { exceptions, fragments } = parseExceptions([
			"a/b.ts",
			"c/d.ts :: one",
			"c/d.ts :: two",
		]);
		expect([...exceptions]).toEqual(["a/b.ts"]);
		expect(fragments.get("c/d.ts")).toEqual(["one", "two"]);
		expect(() => parseExceptions(["c/d.ts ::  "])).toThrow(/needs a path/);
		expect(() => parseExceptions([" :: text"])).toThrow(/needs a path/);
	});

	test("loadPatterns: the personal file is required; generic first, then each local line; invalid regex is literal; empty-matching refused", () => {
		const root = tmp();
		expect(() => loadPatterns(root)).toThrow(/missing or has no patterns/);
		put(root, "publish/personal-patterns.local.txt", "# only a comment\n\n");
		expect(() => loadPatterns(root)).toThrow(/missing or has no patterns/);
		put(root, "publish/personal-patterns.local.txt", "# c\nfoo(bar\n\nbaz+\n");
		const ps = loadPatterns(root);
		expect(ps).toHaveLength(GENERIC.length + 2);
		expect(ps[GENERIC.length]?.test("xx FOO(BAR xx")).toBe(true);
		expect(ps[GENERIC.length + 1]?.test("BAZZZ")).toBe(true);
		put(root, "publish/personal-patterns.local.txt", "a*\n");
		expect(() => loadPatterns(root)).toThrow(/empty string/);
	});

	test("loadPatterns and loadExceptions: a linked worktree uses the git-ignored files of the main checkout", () => {
		const main = realpathSync(tmp());
		expect(run("git", ["init", "-q", "-b", "main"], main).status).toBe(0);
		put(main, "a.txt", "x\n");
		run("git", ["add", "-A"], main);
		expect(run("git", ["commit", "-q", "-m", "c"], main).status).toBe(0);
		const wt = join(tmp(), "wt");
		expect(
			run("git", ["worktree", "add", "-q", "-b", "f", wt], main).status,
		).toBe(0);
		expect(() => loadPatterns(wt)).toThrow(/missing or has no patterns/);
		put(main, "publish/personal-patterns.local.txt", "baz+\n");
		put(main, "publish/scan-exceptions.local.txt", "a/b.ts\n");
		expect(loadPatterns(wt)).toHaveLength(GENERIC.length + 1);
		expect([...loadExceptions(wt).exceptions]).toContain("a/b.ts");
		// A file of the worktree itself wins.
		put(wt, "publish/personal-patterns.local.txt", "one\ntwo\n");
		expect(loadPatterns(wt)).toHaveLength(GENERIC.length + 2);
	});

	test("globToRegExp: ** crosses directories, * does not, **/ may match nothing", () => {
		expect(
			globToRegExp("docs/private/**").test(`docs/${"private"}/x/y.md`),
		).toBe(true);
		expect(globToRegExp("docs/*.md").test("docs/a/b.md")).toBe(false);
		expect(globToRegExp("**/.DS_Store").test(".DS_Store")).toBe(true);
		expect(globToRegExp("**/.DS_Store").test("a/b/.DS_Store")).toBe(true);
		expect(globToRegExp("CLAUDE.local.md").test("CLAUDEXlocal.md")).toBe(false);
	});
});

describe.skipIf(!existsSync(join(repoRoot, ".git")))(
	"the selection on this repository",
	() => {
		const sel = selectFiles(repoRoot);
		const paths = sel.files.map((f) => f.path);

		test("leaves out every private tree and local-only file name", () => {
			for (const p of paths) {
				expect(p).not.toMatch(
					/^(docs\/(superpowers|design|private)\/|\.superpowers\/|\.claude\/|\.codegraph\/|\.vscode\/)/,
				);
				expect(p).not.toMatch(
					/(^|\/)(\.DS_Store|CLAUDE\.local\.md|AGENTS\.local\.md)$/,
				);
				expect(p).not.toBe("install/dev-target/local.env");
				expect(p).not.toBe("publish/personal-patterns.local.txt");
			}
		});

		test("keeps the public docs, the agent files and the dev target, with the executable bit", () => {
			for (const p of [
				"CLAUDE.md",
				"AGENTS.md",
				"docs/encrypted-state.md",
				"install/dev-target/Dockerfile",
				"publish/deny.txt",
				"scripts/publish-export.mjs",
			]) {
				expect(paths, p).toContain(p);
			}
			expect(sel.files.find((f) => f.path === "install/install.sh")?.mode).toBe(
				"100755",
			);
		});

		test("none of the moved runbooks is selected", () => {
			expect(
				paths.filter((p) =>
					/^docs\/(nuc-|disk-image|notes-storage|state-lock-visit)/.test(p),
				),
			).toEqual([]);
		});
	},
);

describe("the repository's own lists", () => {
	test("deny.txt names every private path of the spec", () => {
		const deny = readFileSync(join(repoRoot, "publish/deny.txt"), "utf8");
		for (const g of [
			"docs/superpowers/**",
			"docs/design/**",
			"docs/private/**",
			".superpowers/**",
			".claude/**",
			".codegraph/**",
			".vscode/**",
			"CLAUDE.local.md",
			"AGENTS.local.md",
			"install/dev-target/local.env",
			"publish/personal-patterns.local.txt",
			"**/.DS_Store",
		]) {
			expect(deny.split("\n"), g).toContain(g);
		}
	});

	test("the example patterns file is neutral and every line parses", () => {
		const text = readFileSync(
			join(repoRoot, "publish/personal-patterns.example.txt"),
			"utf8",
		);
		expect(parsePersonalPatterns(text).length).toBeGreaterThan(0);
		const root = tmp();
		put(root, "publish/personal-patterns.local.txt", text);
		expect(() => loadPatterns(root)).not.toThrow();
		// the example values are neutral: the generic patterns do not match the example file itself
		put(root, "example.txt", text);
		expect(scanForLeaks(root, GENERIC_RES, { files: ["example.txt"] })).toEqual(
			[],
		);
	});

	test("the tracked exception list holds no personal-pattern waiver (those live in the git-ignored local file)", () => {
		const lines = parseList(
			readFileSync(join(repoRoot, "publish/scan-exceptions.txt"), "utf8"),
		);
		expect(lines.filter((l) => l.includes(" :: "))).toEqual([]);
		expect(
			parseList(readFileSync(join(repoRoot, "publish/deny.txt"), "utf8")),
		).toContain("publish/scan-exceptions.local.txt");
		expect(
			readFileSync(join(repoRoot, ".gitignore"), "utf8").split("\n"),
		).toContain("publish/scan-exceptions.local.txt");
	});

	test("the local exception file is read next to the tracked one, and stays out of the export", () => {
		const root = tmp();
		put(root, "publish/personal-patterns.local.txt", "zorbla\n");
		put(root, "data.txt", "maker zorbla-tech ltd\n");
		const patterns = loadPatterns(root);
		const hit = () =>
			scanForLeaks(root, patterns, {
				files: ["data.txt"],
				...loadExceptions(root),
			}).map(formatHit);
		expect(hit()).toEqual([`data.txt:1 <hit: pattern ${GENERIC.length + 1}>`]);
		put(root, "publish/scan-exceptions.local.txt", "data.txt :: zorbla-tech\n");
		expect(hit()).toEqual([]);
	});

	test("every exception line names a file that exists", () => {
		const lines = parseList(
			readFileSync(join(repoRoot, "publish/scan-exceptions.txt"), "utf8"),
		);
		const { exceptions, fragments } = parseExceptions(lines);
		for (const p of [...exceptions, ...fragments.keys()]) {
			expect(existsSync(join(repoRoot, p)), p).toBe(true);
		}
	});
});

// The owner's own check: with the git-ignored personal pattern file present, the tracked tree the export would carry has no
// hit. A clone without that file (CI, a contributor) skips it; the export itself refuses to run without the file.
describe.skipIf(
	!existsSync(join(repoRoot, ".git")) ||
		!existsSync(join(repoRoot, "publish/personal-patterns.local.txt")),
)("the scan on this repository", () => {
	test("no hit with the generic and the personal patterns", () => {
		const { hits } = check(repoRoot);
		expect(hits.map(formatHit)).toEqual([]);
	});
});
