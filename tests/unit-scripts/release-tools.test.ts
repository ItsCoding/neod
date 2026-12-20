import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// scripts/release-tools.mts: what the release and nightly workflows decide with it.
const SCRIPT = join(
	import.meta.dirname,
	"..",
	"..",
	"scripts",
	"release-tools.mts",
);

let work = "";
beforeAll(() => {
	work = mkdtempSync(join(tmpdir(), "neo-release-tools-"));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

interface Entry {
	tagName: string;
	isDraft?: boolean;
	isPrerelease?: boolean;
}
let counter = 0;
function releasesFile(entries: Entry[]): string {
	const file = join(work, `releases-${counter++}.json`);
	writeFileSync(
		file,
		JSON.stringify(
			entries.map((e) => ({ isDraft: false, isPrerelease: false, ...e })),
		),
	);
	return file;
}
function packageFile(version: string): string {
	const file = join(work, `package-${counter++}.json`);
	writeFileSync(file, JSON.stringify({ name: "x", version }));
	return file;
}
function tools(args: string[]): {
	status: number | null;
	out: string;
	err: string;
} {
	const r = spawnSync(process.execPath, [SCRIPT, ...args], {
		encoding: "utf8",
	});
	return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

const NIGHTLY = (day: string) => `1.2.4-nightly.2026121${day}0300.gabc1234`;

describe("tag-check", () => {
	const check = (tag: string, pkg: string, entries: Entry[] = []) =>
		tools([
			"tag-check",
			"--tag",
			tag,
			"--package-json",
			packageFile(pkg),
			"--releases",
			releasesFile(entries),
		]);

	test("a release tag that equals package.json", () => {
		const r = check("v1.2.3", "1.2.3");
		expect(r.status, r.err).toBe(0);
		expect(r.out).toBe("version=1.2.3\nchannel=release");
	});
	test("a beta tag of the package.json version", () => {
		for (const tag of ["v0.1.0-beta.1", "v0.1.0-rc.2", "v0.1.0-alpha.1"]) {
			const r = check(tag, "0.1.0");
			expect(r.status, tag).toBe(0);
			expect(r.out).toBe(`version=${tag.slice(1)}\nchannel=beta`);
		}
	});
	test("refused: other forms, no v, a nightly or local version, another package version", () => {
		for (const tag of [
			"1.2.3",
			"v1.2",
			"v1.2.3-beta",
			"v1.2.4-nightly.202612200300.gabc1234",
			"v1.2.4-local.20261220120000.gabc1234",
			"vv1.2.3",
			"v1.2.3 ",
		]) {
			expect(check(tag, "1.2.3").status, tag).toBe(1);
		}
		expect(check("v1.2.4", "1.2.3").status).toBe(1);
		expect(check("v1.3.0-beta.1", "1.2.3").status).toBe(1);
	});
	test("must be greater than every published release and beta", () => {
		const published: Entry[] = [
			{ tagName: "v0.1.0-beta.1", isPrerelease: true },
			{ tagName: "v0.1.0-beta.2", isPrerelease: true },
		];
		expect(check("v0.1.0-beta.3", "0.1.0", published).status).toBe(0);
		expect(check("v0.1.0-beta.2", "0.1.0", published).status).toBe(1);
		expect(check("v0.1.0-beta.1", "0.1.0", published).status).toBe(1);
		expect(check("v0.1.0-rc.1", "0.1.0", published).status).toBe(0); // rc sorts above beta
		expect(check("v0.1.0", "0.1.0", published).status).toBe(0);
		const withRelease = [...published, { tagName: "v0.1.0" }];
		expect(check("v0.1.0-rc.1", "0.1.0", withRelease).status).toBe(1);
		expect(check("v0.1.0", "0.1.0", withRelease).status).toBe(1);
	});
	test("drafts, nightlies and tags that are not versions do not count", () => {
		const published: Entry[] = [
			{ tagName: "v9.0.0", isDraft: true },
			{ tagName: NIGHTLY("5").replace(/^/, "v"), isPrerelease: true },
			{ tagName: "latest" },
			{ tagName: "v1.0" },
		];
		expect(check("v1.2.3", "1.2.3", published).status).toBe(0);
	});
});

describe("newest-release", () => {
	const newest = (pkg: string, entries: Entry[]) =>
		tools([
			"newest-release",
			"--package-json",
			packageFile(pkg),
			"--releases",
			releasesFile(entries),
		]);
	test("the newest release, by version and not by order in the list", () => {
		expect(
			newest("0.1.0", [
				{ tagName: "v1.9.0" },
				{ tagName: "v1.10.0" },
				{ tagName: "v1.2.0" },
				{ tagName: "v2.0.0-rc.1", isPrerelease: true },
				{ tagName: "v3.0.0", isDraft: true },
				{ tagName: NIGHTLY("5").replace(/^/, "v"), isPrerelease: true },
			]).out,
		).toBe("1.10.0");
	});
	test("no release yet: the package.json version", () => {
		expect(
			newest("0.1.0", [{ tagName: "v0.1.0-beta.1", isPrerelease: true }]).out,
		).toBe("0.1.0");
		expect(newest("0.1.0", []).out).toBe("0.1.0");
	});
});

describe("newest-nightly, nightly-version, nightly-cleanup", () => {
	const nightlies = (days: string[]): Entry[] =>
		days.map((d) => ({ tagName: `v${NIGHTLY(d)}`, isPrerelease: true }));

	test("newest-nightly", () => {
		const file = releasesFile([
			...nightlies(["3", "5", "4"]),
			{ tagName: "v1.2.3" },
		]);
		expect(tools(["newest-nightly", "--releases", file]).out).toBe(
			NIGHTLY("5"),
		);
		expect(
			tools([
				"newest-nightly",
				"--releases",
				releasesFile([{ tagName: "v1.2.3" }]),
			]).out,
		).toBe("");
	});

	test("nightly-version: one patch above the base, UTC, short sha", () => {
		const r = tools([
			"nightly-version",
			"--base",
			"1.2.3",
			"--sha",
			"0123456789abcdef0123456789abcdef01234567",
			"--at",
			"2026-12-20T03:00:41Z",
		]);
		expect(r.out).toBe("1.2.4-nightly.202612200300.g0123456");
		expect(
			tools(["nightly-version", "--base", "1.2.3-rc.1", "--sha", "0123456"])
				.status,
		).toBe(1);
		expect(
			tools(["nightly-version", "--base", "1.2.3", "--sha", "nothex1"]).status,
		).toBe(1);
		// without --at it uses the clock
		expect(
			tools(["nightly-version", "--base", "1.2.3", "--sha", "0123456"]).out,
		).toMatch(/^1\.2\.4-nightly\.[1-9][0-9]{11}\.g0123456$/);
	});

	test("nightly-cleanup lists the nightlies older than the newest N, and nothing else", () => {
		const entries: Entry[] = [
			...nightlies(["1", "2", "3", "4", "5", "6", "7", "8", "9"]),
			{ tagName: "v1.2.3" },
			{ tagName: "v1.2.4-rc.1", isPrerelease: true },
			{ tagName: "v0.1.0-beta.1", isPrerelease: true },
			// pre-releases that only look like nightlies
			{ tagName: "v1.2.4-nightly.0130.gabc1234", isPrerelease: true },
			{ tagName: "v1.2.4-nightly.202612200300.gABC1234", isPrerelease: true },
			{ tagName: "x1.2.4-nightly.202612200300.gabc1234", isPrerelease: true },
			// a nightly that is no pre-release is not touched either
			{ tagName: "v1.2.4-nightly.202612300300.gabc1234" },
		];
		const r = tools([
			"nightly-cleanup",
			"--keep",
			"7",
			"--releases",
			releasesFile(entries),
		]);
		expect(r.status, r.err).toBe(0);
		expect(r.out.split("\n")).toEqual([`v${NIGHTLY("2")}`, `v${NIGHTLY("1")}`]);
	});

	test("nightly-cleanup with fewer than N nightlies lists nothing; a bad --keep is refused", () => {
		const file = releasesFile(nightlies(["1", "2"]));
		expect(
			tools(["nightly-cleanup", "--keep", "7", "--releases", file]).out,
		).toBe("");
		for (const keep of ["0", "-1", "x", "1.5", ""]) {
			expect(
				tools(["nightly-cleanup", "--keep", keep, "--releases", file]).status,
				keep,
			).toBe(1);
		}
	});

	test("nightlies of different bases are ordered by version", () => {
		const entries: Entry[] = [
			{ tagName: "v1.2.4-nightly.202612300300.gabc1234", isPrerelease: true },
			{ tagName: "v1.2.5-nightly.202701010300.gabc1234", isPrerelease: true },
			{ tagName: "v1.2.5-nightly.202701020300.gabc1234", isPrerelease: true },
		];
		const r = tools([
			"nightly-cleanup",
			"--keep",
			"2",
			"--releases",
			releasesFile(entries),
		]);
		expect(r.out).toBe("v1.2.4-nightly.202612300300.gabc1234");
	});
});

describe("comment and field", () => {
	const manifestFile = (extra: Record<string, unknown> = {}): string => {
		const file = join(work, `manifest-${counter++}.json`);
		writeFileSync(
			file,
			JSON.stringify({
				channel: "beta",
				version: "1.4.0-rc.1",
				arch: "amd64",
				file: "neo-1.4.0-rc.1-linux-amd64.tar.gz",
				sha256: "a".repeat(64),
				size: 1234,
				notes: "## Notes\n\nline\n",
				...extra,
			}),
		);
		return file;
	};

	test("comment is the text the verifiers compare with", () => {
		const r = tools(["comment", "--manifest", manifestFile()]);
		expect(r.status, r.err).toBe(0);
		expect(r.out).toBe(
			"neo-release format=1 channel=beta version=1.4.0-rc.1 arch=amd64 file=neo-1.4.0-rc.1-linux-amd64.tar.gz",
		);
	});

	test("field prints one field; notes without an added line end", () => {
		const file = manifestFile();
		expect(tools(["field", "--manifest", file, "--field", "version"]).out).toBe(
			"1.4.0-rc.1",
		);
		expect(tools(["field", "--manifest", file, "--field", "size"]).out).toBe(
			"1234",
		);
		const notes = spawnSync(
			process.execPath,
			[SCRIPT, "field", "--manifest", file, "--field", "notes"],
			{
				encoding: "utf8",
			},
		);
		expect(notes.stdout).toBe("## Notes\n\nline\n");
		expect(
			tools(["field", "--manifest", file, "--field", "commit"]).status,
		).toBe(1);
		expect(
			tools(["field", "--manifest", file, "--field", "unpackedBytes"]).status,
		).toBe(1);
	});

	test("a manifest whose channel, version, arch and file disagree gives neither", () => {
		for (const bad of [
			{ channel: "release" },
			{ arch: "arm64" },
			{ file: "neo-1.4.0-rc.2-linux-amd64.tar.gz" },
			{ version: "1.4" },
		]) {
			expect(tools(["comment", "--manifest", manifestFile(bad)]).status).toBe(
				1,
			);
			expect(
				tools(["field", "--manifest", manifestFile(bad), "--field", "version"])
					.status,
			).toBe(1);
		}
		expect(
			tools(["comment", "--manifest", join(work, "none.json")]).status,
		).toBe(1);
	});
});

describe("calls", () => {
	test("an unknown command, a missing option and a bad file fail", () => {
		expect(tools(["frobnicate"]).status).toBe(1);
		expect(tools(["newest-nightly"]).status).toBe(1);
		expect(
			tools(["newest-nightly", "--releases", join(work, "nope.json")]).status,
		).toBe(1);
		const bad = join(work, "bad.json");
		writeFileSync(bad, "{ not json");
		expect(tools(["newest-nightly", "--releases", bad]).status).toBe(1);
	});
});
