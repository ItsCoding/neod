import { describe, expect, test } from "vitest";
import {
	candidateVerdict,
	channelOf,
	channelTakes,
	compareRelease,
	highestAfter,
	localVersion,
	manifestName,
	NEO_RELEASE,
	NEO_UPDATE,
	NeoReleaseManifest,
	NeoRunStatusFile,
	NeoUpdateCheck,
	NeoUpdateStageArgs,
	NeoUploadFinishInput,
	nightlyVersion,
	releaseComment,
	signatureName,
	tarballName,
} from "./neo-update.js";

const SHA40 = "0123456789abcdef0123456789abcdef01234567";

/** The manifest example of the design (spec 3.7). */
const EXAMPLE = {
	format: "neo-release",
	v: 1,
	channel: "beta",
	version: "1.4.0-rc.1",
	arch: "amd64" as const,
	file: "neo-1.4.0-rc.1-linux-amd64.tar.gz",
	sha256: "a".repeat(64),
	size: 251_658_240,
	unpackedBytes: 812_646_400,
	published: "2027-01-12T10:04:11Z",
	commit: SHA40,
	security: false,
	minFrom: "1.0.0",
	migrations: 84,
	notes: "## What is new\n\n- a thing\n",
};

describe("names and caps", () => {
	test("the asset names", () => {
		expect(tarballName("1.4.0", "amd64")).toBe("neo-1.4.0-linux-amd64.tar.gz");
		expect(manifestName("1.4.0", "arm64")).toBe(
			"neo-1.4.0-linux-arm64.manifest.json",
		);
		expect(signatureName("1.4.0", "amd64")).toBe(
			"neo-1.4.0-linux-amd64.manifest.json.minisig2",
		);
	});
	test("the caps", () => {
		expect(NEO_RELEASE).toEqual({
			MANIFEST_MAX_BYTES: 65_536,
			SIGNATURE_MAX_BYTES: 16_384,
			KEY_MAX_BYTES: 1_024,
			NOTES_MAX_BYTES: 16_384,
			COMMENT_MAX_BYTES: 192,
			FEED_LIST_MAX_BYTES: 1_048_576,
			SKIPPED_MAX_VERSIONS: 20,
			SKIPPED_MAX_NIGHTLIES: 3,
			SKIPPED_NOTE_MAX_BYTES: 8_192,
			SKIPPED_NOTES_MAX_BYTES: 49_152,
		});
	});
});

describe("channelOf", () => {
	test.each([
		["1.2.3", "release"],
		["0.1.0", "release"],
		["10.20.30", "release"],
		["1.2.3-alpha.1", "beta"],
		["1.2.3-beta.12", "beta"],
		["1.2.3-rc.0", "beta"],
		["1.2.4-nightly.202612200300.gabc1234", "nightly"],
		[
			"1.2.4-nightly.202612200300.g0123456789abcdef0123456789abcdef01234567",
			"nightly",
		],
		["1.2.4-local.20261220120000.gabc1234", "local"],
	])("%s is %s", (version, channel) => {
		expect(channelOf(version)).toBe(channel);
	});

	test.each([
		"1.2.4-nightly.0130.gabc1234", // too few digits
		"1.2.4-nightly.202612200300.gabc123", // 6 hex
		"1.2.4-nightly.202612200300.g0123456789abcdef0123456789abcdef012345678", // 41 hex
		"1.2.4-nightly.202612200300.gABC1234", // upper case
		"1.2.4-nightly.202612200300.abc1234", // no g
		"1.2.4-nightly.012612200300.gabc1234", // leading zero
		"1.2.4-local.2026122012000.gabc1234", // 13 digits
		"1.2.4-local.20261220120000.gabc1234.dirty", // a dirty build is no channel
		"1.2.3-rc",
		"1.2.3-beta.01",
		"1.2.3-beta",
		"1.2.3-gamma.1",
		"1.2.3+build.5",
		"1.2.3-beta.1+build",
		"01.2.3",
		"1.2",
		"1.2.3.4",
		"v1.2.3",
		" 1.2.3",
		"1.2.3\n",
		"",
		"0.0.0-abc1234", // an old build
		"0.0.0-abc1234-dirty",
		`1.2.3-nightly.202612200300.g${"a".repeat(80)}`,
	])("%j has no channel", (version) => {
		expect(channelOf(version)).toBeNull();
	});
});

describe("channelTakes", () => {
	const hosts = ["release", "beta", "nightly"] as const;
	const builds = ["release", "beta", "nightly", "local"] as const;
	const table: Record<string, Record<string, boolean>> = {
		release: { release: true, beta: false, nightly: false, local: false },
		beta: { release: true, beta: true, nightly: false, local: false },
		nightly: { release: true, beta: true, nightly: true, local: false },
	};
	for (const host of hosts) {
		for (const build of builds) {
			test(`host ${host} takes ${build}: ${table[host]?.[build]}`, () => {
				expect(channelTakes(host, build)).toBe(table[host]?.[build]);
			});
		}
	}
});

describe("compareRelease", () => {
	const ascending = [
		"1.2.0",
		"1.2.1-alpha.1",
		"1.2.1-beta.2",
		"1.2.1-beta.10",
		"1.2.1-local.20261220120000.gabc1234",
		"1.2.1-nightly.202612200300.gabc1234",
		"1.2.1-nightly.202612210300.g0123456",
		"1.2.1-rc.1",
		"1.2.1",
	];
	test("the plan's chain is strictly ascending, in both directions", () => {
		for (let i = 0; i < ascending.length; i++) {
			for (let j = 0; j < ascending.length; j++) {
				const a = ascending[i] as string;
				const b = ascending[j] as string;
				expect(compareRelease(a, b), `${a} vs ${b}`).toBe(
					i < j ? -1 : i > j ? 1 : 0,
				);
			}
		}
	});
	test("numeric parts compare as numbers", () => {
		expect(compareRelease("1.10.0", "1.9.0")).toBe(1);
		expect(compareRelease("1.9.0", "1.10.0")).toBe(-1);
		expect(compareRelease("2.0.0", "1.99.99")).toBe(1);
		expect(compareRelease("1.0.10", "1.0.9")).toBe(1);
		expect(
			compareRelease("123456789012345678901.0.0", "99999999999999999999.0.0"),
		).toBe(1);
	});
	test("a pre-release has more identifiers than its prefix: it is higher", () => {
		expect(compareRelease("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
		expect(compareRelease("1.0.0-alpha.1", "1.0.0-alpha.beta")).toBe(-1);
		expect(compareRelease("1.0.0-alpha.beta", "1.0.0-beta")).toBe(-1);
		expect(compareRelease("1.0.0-beta.2", "1.0.0-beta.11")).toBe(-1);
	});
	test("old builds count as the lowest pre-release of their X.Y.Z", () => {
		expect(
			compareRelease(
				"0.0.0-abc1234-dirty",
				"0.0.1-nightly.202612200300.gabc1234",
			),
		).toBe(-1);
		expect(compareRelease("0.0.0-abc1234", "0.0.0-alpha.1")).toBe(-1);
		// a sha that would sort above "beta" as plain text
		expect(compareRelease("0.0.0-ca12345", "0.0.0-beta.1")).toBe(-1);
		expect(compareRelease("0.0.0-abc1234", "0.0.0")).toBe(-1);
		expect(compareRelease("0.0.0-abc1234", "0.0.0-abc1234-dirty")).toBe(0);
		expect(compareRelease("0.0.1-abc1234", "0.0.0")).toBe(1);
		// not valid semver (leading zero) but it starts with X.Y.Z
		expect(compareRelease("1.2.3-01", "1.2.3-alpha.1")).toBe(-1);
		expect(compareRelease("1.2.3+meta", "1.2.3")).toBe(-1);
	});
	test("garbage throws", () => {
		for (const bad of [
			"",
			"abc",
			"v1.2.3",
			"1.2",
			"1.2.x",
			"1.2.3.4",
			"01.2.3",
			"-1.2.3",
			"1.2.3 ",
		]) {
			expect(() => compareRelease(bad, "1.0.0"), bad).toThrow();
			expect(() => compareRelease("1.0.0", bad), bad).toThrow();
		}
	});
});

describe("nightlyVersion and localVersion", () => {
	test("patch + 1, UTC, short sha", () => {
		const at = new Date("2026-12-20T03:00:41Z");
		expect(nightlyVersion("1.2.3", at, SHA40)).toBe(
			"1.2.4-nightly.202612200300.g0123456",
		);
		expect(localVersion("1.2.3", at, SHA40)).toBe(
			"1.2.4-local.20261220030041.g0123456",
		);
	});
	test("the clock is read in UTC", () => {
		const at = new Date("2026-12-31T23:59:59-05:00"); // 2027-01-01T04:59:59Z
		expect(nightlyVersion("0.9.9", at, SHA40)).toBe(
			"0.9.10-nightly.202701010459.g0123456",
		);
		expect(localVersion("0.9.9", at, SHA40)).toBe(
			"0.9.10-local.20270101045959.g0123456",
		);
	});
	test("results have the form of their channel", () => {
		const at = new Date("2026-12-20T03:00:00Z");
		expect(channelOf(nightlyVersion("1.0.0", at, SHA40))).toBe("nightly");
		expect(channelOf(localVersion("1.0.0", at, SHA40))).toBe("local");
	});
	test("a base that is not X.Y.Z, or a sha that is not hex, is refused", () => {
		const at = new Date("2026-12-20T03:00:00Z");
		expect(() => nightlyVersion("1.2.3-rc.1", at, SHA40)).toThrow();
		expect(() => nightlyVersion("1.2", at, SHA40)).toThrow();
		expect(() => nightlyVersion("1.2.3", at, "xyz1234")).toThrow();
		expect(() => nightlyVersion("1.2.3", at, "abc12")).toThrow();
		expect(() => localVersion("1.2.3-rc.1", at, SHA40)).toThrow();
		expect(() => localVersion("1.2.3", new Date(Number.NaN), SHA40)).toThrow();
	});
	test("a nightly sorts above the release it is made after and below the next one", () => {
		const at = new Date("2026-12-20T03:00:00Z");
		const n = nightlyVersion("1.2.3", at, SHA40);
		expect(compareRelease(n, "1.2.3")).toBe(1);
		expect(compareRelease(n, "1.2.4")).toBe(-1);
	});
});

describe("releaseComment", () => {
	test("the exact string", () => {
		expect(
			releaseComment({
				channel: "beta",
				version: "1.4.0-rc.1",
				arch: "amd64",
				file: "neo-1.4.0-rc.1-linux-amd64.tar.gz",
			}),
		).toBe(
			"neo-release format=1 channel=beta version=1.4.0-rc.1 arch=amd64 file=neo-1.4.0-rc.1-linux-amd64.tar.gz",
		);
	});
});

describe("NeoReleaseManifest", () => {
	test("the design's example parses", () => {
		expect(NeoReleaseManifest.parse(EXAMPLE)).toEqual(EXAMPLE);
	});
	test("each channel's own form parses", () => {
		for (const [channel, version] of [
			["release", "9.9.9"],
			["beta", "9.9.10-rc.1"],
			["nightly", "9.9.11-nightly.202612200300.gabc1234"],
			["local", "9.9.11-local.20261220120000.gabc1234"],
		] as const) {
			const m = {
				...EXAMPLE,
				channel,
				version,
				file: tarballName(version, "amd64"),
			};
			expect(NeoReleaseManifest.safeParse(m).success, version).toBe(true);
		}
	});
	test("refused: an extra key, a missing key, a wrong format or v", () => {
		expect(NeoReleaseManifest.safeParse({ ...EXAMPLE, extra: 1 }).success).toBe(
			false,
		);
		const { notes: _n, ...noNotes } = EXAMPLE;
		expect(NeoReleaseManifest.safeParse(noNotes).success).toBe(false);
		expect(
			NeoReleaseManifest.safeParse({ ...EXAMPLE, format: "other" }).success,
		).toBe(false);
		expect(NeoReleaseManifest.safeParse({ ...EXAMPLE, v: 2 }).success).toBe(
			false,
		);
	});
	test("refused: a version of another channel's form", () => {
		expect(
			NeoReleaseManifest.safeParse({ ...EXAMPLE, channel: "release" }).success,
		).toBe(false);
		const nightly = "1.4.1-nightly.202612200300.gabc1234";
		expect(
			NeoReleaseManifest.safeParse({
				...EXAMPLE,
				channel: "beta",
				version: nightly,
				file: tarballName(nightly, "amd64"),
			}).success,
		).toBe(false);
	});
	test("refused: a release-shaped version labelled nightly (this binding is what bounds the nightly key)", () => {
		for (const version of ["1.2.0", "1.2.0-beta.1", "1.2.0-rc.1"]) {
			expect(
				NeoReleaseManifest.safeParse({
					...EXAMPLE,
					channel: "nightly",
					version,
					file: tarballName(version, "amd64"),
				}).success,
				version,
			).toBe(false);
		}
	});
	test("refused: file does not match version and arch", () => {
		expect(
			NeoReleaseManifest.safeParse({ ...EXAMPLE, arch: "arm64" }).success,
		).toBe(false);
		expect(
			NeoReleaseManifest.safeParse({
				...EXAMPLE,
				file: "neo-1.4.0-rc.2-linux-amd64.tar.gz",
			}).success,
		).toBe(false);
		expect(
			NeoReleaseManifest.safeParse({
				...EXAMPLE,
				file: "../neo-1.4.0-rc.1-linux-amd64.tar.gz",
			}).success,
		).toBe(false);
	});
	test("refused: notes over 16 KiB (bytes, not characters), size over the cap", () => {
		expect(
			NeoReleaseManifest.safeParse({
				...EXAMPLE,
				notes: "a".repeat(NEO_RELEASE.NOTES_MAX_BYTES),
			}).success,
		).toBe(true);
		expect(
			NeoReleaseManifest.safeParse({
				...EXAMPLE,
				notes: "a".repeat(NEO_RELEASE.NOTES_MAX_BYTES + 1),
			}).success,
		).toBe(false);
		// 8193 two-byte characters
		expect(
			NeoReleaseManifest.safeParse({ ...EXAMPLE, notes: "é".repeat(8193) })
				.success,
		).toBe(false);
		expect(
			NeoReleaseManifest.safeParse({ ...EXAMPLE, size: NEO_UPDATE.MAX_BYTES })
				.success,
		).toBe(true);
		expect(
			NeoReleaseManifest.safeParse({
				...EXAMPLE,
				size: NEO_UPDATE.MAX_BYTES + 1,
			}).success,
		).toBe(false);
		expect(
			NeoReleaseManifest.safeParse({
				...EXAMPLE,
				unpackedBytes: NEO_UPDATE.MAX_UNPACKED_BYTES + 1,
			}).success,
		).toBe(false);
	});
	test("refused: minFrom that is not a plain X.Y.Z, a bad hash, commit or time", () => {
		for (const minFrom of ["1.0", "1.0.0-rc.1", "v1.0.0", "01.0.0", ""]) {
			expect(
				NeoReleaseManifest.safeParse({ ...EXAMPLE, minFrom }).success,
				minFrom,
			).toBe(false);
		}
		expect(
			NeoReleaseManifest.safeParse({ ...EXAMPLE, sha256: "A".repeat(64) })
				.success,
		).toBe(false);
		expect(
			NeoReleaseManifest.safeParse({ ...EXAMPLE, commit: "abc1234" }).success,
		).toBe(false);
		expect(
			NeoReleaseManifest.safeParse({ ...EXAMPLE, published: "2027-01-12" })
				.success,
		).toBe(false);
		expect(
			NeoReleaseManifest.safeParse({
				...EXAMPLE,
				published: "2027-13-40T10:04:11Z",
			}).success,
		).toBe(false);
	});
	test("refused: a trusted comment that would pass the cap", () => {
		const version = `100.100.100-nightly.202612200300.g${"a".repeat(40)}`;
		const m = {
			...EXAMPLE,
			channel: "nightly" as const,
			version,
			file: tarballName(version, "amd64"),
		};
		expect(releaseComment(m).length).toBeGreaterThan(
			NEO_RELEASE.COMMENT_MAX_BYTES,
		);
		expect(NeoReleaseManifest.safeParse(m).success).toBe(false);
	});
});

describe("candidateVerdict (the table of spec 3.7)", () => {
	const base = { runningMigrations: 80, migrations: 80, minFrom: "0.0.0" };
	const cases: [string, Parameters<typeof candidateVerdict>[0], string][] = [
		[
			"1.3.0 takes 1.4.0-beta.1",
			{
				...base,
				running: "1.3.0",
				highest: "1.3.0",
				candidate: "1.4.0-beta.1",
			},
			"ok",
		],
		[
			"1.4.0-beta.1 takes 1.4.0-rc.1",
			{
				...base,
				running: "1.4.0-beta.1",
				highest: "1.4.0-beta.1",
				candidate: "1.4.0-rc.1",
			},
			"ok",
		],
		[
			"1.4.0-rc.1 takes 1.4.0",
			{
				...base,
				running: "1.4.0-rc.1",
				highest: "1.4.0-rc.1",
				candidate: "1.4.0",
			},
			"ok",
		],
		[
			"nightly of 1.4.1 refuses 1.4.0 (lower)",
			{
				...base,
				running: "1.4.1-nightly.202701150300.g1a2b3c4",
				highest: "1.4.1-nightly.202701150300.g1a2b3c4",
				candidate: "1.4.0",
			},
			"lower",
		],
		[
			"nightly of 1.4.1 takes 1.4.1",
			{
				...base,
				running: "1.4.1-nightly.202701150300.g1a2b3c4",
				highest: "1.4.1-nightly.202701150300.g1a2b3c4",
				candidate: "1.4.1",
			},
			"ok",
		],
		[
			"re-install of the highest after a rollback",
			{
				...base,
				running: "1.4.0",
				highest: "1.4.1-rc.1",
				candidate: "1.4.1-rc.1",
			},
			"ok",
		],
		[
			"below highest",
			{
				...base,
				running: "1.4.0",
				highest: "1.4.1-rc.1",
				candidate: "1.4.1-beta.3",
			},
			"below-highest",
		],
		[
			"1.3.0-beta.2 is below minFrom 1.3.0",
			{
				...base,
				running: "1.3.0-beta.2",
				highest: "1.3.0-beta.2",
				candidate: "1.4.0",
				minFrom: "1.3.0",
			},
			"min-from",
		],
		[
			"nightly of 1.3.1 meets minFrom 1.3.0",
			{
				...base,
				running: "1.3.1-nightly.202701010300.gabc1234",
				highest: "1.3.1-nightly.202701010300.gabc1234",
				candidate: "1.4.0",
				minFrom: "1.3.0",
			},
			"ok",
		],
		[
			"migrations never go back",
			{
				running: "1.4.1-nightly.202701150300.g1a2b3c4",
				highest: "1.4.1-nightly.202701150300.g1a2b3c4",
				candidate: "1.4.1-rc.1",
				runningMigrations: 90,
				migrations: 88,
				minFrom: "0.0.0",
			},
			"migrations",
		],
		[
			"equal to running is lower",
			{ ...base, running: "1.4.0", highest: "1.4.0", candidate: "1.4.0" },
			"lower",
		],
		[
			"no highest yet",
			{
				...base,
				running: "0.0.0-abc1234-dirty",
				highest: null,
				candidate: "0.1.0-beta.1",
			},
			"ok",
		],
		[
			"equal migrations are fine",
			{
				...base,
				running: "1.0.0",
				highest: null,
				candidate: "1.0.1",
				migrations: 80,
			},
			"ok",
		],
		[
			"lower is reported before migrations",
			{
				...base,
				running: "1.0.1",
				highest: "1.0.1",
				candidate: "1.0.0",
				migrations: 1,
			},
			"lower",
		],
	];
	test.each(cases)("%s", (_name, input, verdict) => {
		expect(candidateVerdict(input)).toBe(verdict);
	});
});

describe("highestAfter", () => {
	test("the greater of the two by compareRelease", () => {
		expect(highestAfter("1.4.0", "1.4.1-rc.1")).toBe("1.4.1-rc.1");
		expect(highestAfter("1.4.1-rc.1", "1.4.0")).toBe("1.4.1-rc.1");
		expect(highestAfter("1.4.1-rc.1", "1.4.1")).toBe("1.4.1");
		expect(highestAfter("1.4.1", "1.4.1-rc.1")).toBe("1.4.1");
		expect(highestAfter("1.4.1", "1.4.1")).toBe("1.4.1");
	});
	test("no highest yet: the version", () => {
		expect(highestAfter(null, "1.4.0-beta.1")).toBe("1.4.0-beta.1");
	});
});

describe("helper args and files", () => {
	test("the new stage args take nothing: `{ sha256 }` and any key are refused", () => {
		expect(NeoUpdateStageArgs.safeParse({}).success).toBe(true);
		expect(
			NeoUpdateStageArgs.safeParse({ sha256: "a".repeat(64) }).success,
		).toBe(false);
		expect(NeoUpdateStageArgs.safeParse({ unsigned: true }).success).toBe(
			false,
		);
	});
	test("the finish input needs both texts, within the caps", () => {
		const id = "a".repeat(32);
		const ok = { uploadId: id, manifest: "{}", signature: "x" };
		expect(NeoUploadFinishInput.safeParse(ok).success).toBe(true);
		expect(
			NeoUploadFinishInput.safeParse({ uploadId: id, manifest: "{}" }).success,
		).toBe(false);
		expect(
			NeoUploadFinishInput.safeParse({ uploadId: id, sums: "a".repeat(64) })
				.success,
		).toBe(false);
		expect(
			NeoUploadFinishInput.safeParse({
				...ok,
				manifest: "a".repeat(NEO_RELEASE.MANIFEST_MAX_BYTES + 1),
			}).success,
		).toBe(false);
		expect(
			NeoUploadFinishInput.safeParse({
				...ok,
				signature: "a".repeat(NEO_RELEASE.SIGNATURE_MAX_BYTES + 1),
			}).success,
		).toBe(false);
	});
	test("an old status.json still parses, a new one with the new fields too", () => {
		const old = {
			runId: "0123456789abcdef",
			kind: "update",
			state: "running",
			exitCode: null,
			version: "1.0.0",
			message: null,
			at: 1,
		};
		expect(NeoRunStatusFile.safeParse(old).success).toBe(true);
		expect(
			NeoRunStatusFile.safeParse({
				...old,
				state: "rolled-back",
				from: "0.9.0",
				fromMigrations: 80,
				toMigrations: 82,
				channel: "beta",
				keyId: "1EA499032C73CC22",
				reason: "health",
			}).success,
		).toBe(true);
		expect(
			NeoRunStatusFile.safeParse({ ...old, state: "unknown" }).success,
		).toBe(false);
	});
	test("NeoUpdateCheck: a blocked candidate and a behind note", () => {
		const check = {
			checkedAt: 1,
			ok: true,
			channel: "release",
			latestSeen: {
				version: "1.4.0",
				channel: "release",
				published: "2027-01-12T10:04:11Z",
			},
			blocked: "two-steps",
			behind: { channel: "release", newest: "1.4.0" },
		};
		expect(NeoUpdateCheck.safeParse(check).success).toBe(true);
		expect(
			NeoUpdateCheck.safeParse({ ...check, blocked: "other" }).success,
		).toBe(false);
	});
});
