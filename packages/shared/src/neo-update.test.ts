import { describe, expect, test } from "vitest";
import { HELPER_OPS } from "./helper.js";
import {
	dbCopyName,
	NeoUpdateApplyArgs,
	NeoUpdateKeptArgs,
	NeoUpdateKeptResult,
	NeoUpdateRollbackArgs,
	NeoUpdateStageArgs,
	NeoUploadBeginInput,
	parseSha256Sums,
	ReleaseVersion,
	releaseArchOf,
} from "./neo-update.js";

const H1 = "a".repeat(64);
const H2 = "b".repeat(64);
const NAME = "neo-0.0.0-abc1234-linux-amd64.tar.gz";

describe("parseSha256Sums", () => {
	test("the line `sha256sum` writes, with two spaces", () => {
		expect(parseSha256Sums(`${H1}  ${NAME}\n`, NAME)).toBe(H1);
	});
	test("binary mode marker, one space, a ./ prefix and CRLF", () => {
		expect(parseSha256Sums(`${H1} *${NAME}\r\n`, NAME)).toBe(H1);
		expect(parseSha256Sums(`${H1} ./${NAME}`, NAME)).toBe(H1);
		expect(parseSha256Sums(`${H1}\t${NAME}`, NAME)).toBe(H1);
	});
	test("a bare hash is accepted, upper case is folded", () => {
		expect(parseSha256Sums(` ${H1.toUpperCase()} \n`, NAME)).toBe(H1);
	});
	test("picks the line of this file out of several", () => {
		const text = `${H2}  other.tar.gz\n${H1}  ${NAME}\n`;
		expect(parseSha256Sums(text, NAME)).toBe(H1);
	});
	test("no line for the file, or two different hashes for it, is no answer", () => {
		expect(parseSha256Sums(`${H1}  other.tar.gz\n`, NAME)).toBeNull();
		expect(
			parseSha256Sums(`${H1}  ${NAME}\n${H2}  ${NAME}\n`, NAME),
		).toBeNull();
		// the same hash twice is still one answer
		expect(parseSha256Sums(`${H1}  ${NAME}\n${H1}  ${NAME}\n`, NAME)).toBe(H1);
	});
	test("two bare hashes, a short hash, text and an empty string are no answer", () => {
		expect(parseSha256Sums(`${H1}\n${H2}\n`, NAME)).toBeNull();
		expect(parseSha256Sums("abc123", NAME)).toBeNull();
		expect(parseSha256Sums("hello world", NAME)).toBeNull();
		expect(parseSha256Sums("", NAME)).toBeNull();
		expect(parseSha256Sums("\n\n", NAME)).toBeNull();
	});
	test("a name that only contains the file name does not match", () => {
		expect(parseSha256Sums(`${H1}  x${NAME}\n`, NAME)).toBeNull();
		expect(parseSha256Sums(`${H1}  ../${NAME}\n`, NAME)).toBeNull();
	});
	test("a very long text is refused before it is looked at", () => {
		expect(
			parseSha256Sums(`${H1}  ${NAME}\n${"x".repeat(20_000)}`, NAME),
		).toBeNull();
	});
});

describe("versions and architectures", () => {
	test.each([
		"0.0.0-1a2b3c4",
		"0.0.0-1a2b3c4-dirty",
		"1.2.3-abcdef0-upgrade",
		"9",
	])("%s is a release version", (v) =>
		expect(ReleaseVersion.safeParse(v).success).toBe(true),
	);
	test.each([
		"",
		"-x",
		".x",
		"a/b",
		"a b",
		"a\nb",
		"../x",
		"a".repeat(81),
		"x;y",
		"x$(y)",
	])("%j is not", (v) =>
		expect(ReleaseVersion.safeParse(v).success).toBe(false),
	);
	test("Node's names map to the release's", () => {
		expect(releaseArchOf("x64")).toBe("amd64");
		expect(releaseArchOf("arm64")).toBe("arm64");
		expect(releaseArchOf("ia32")).toBeNull();
	});
	test("the database copy name is derived from the version", () => {
		expect(dbCopyName("0.0.0-abc1234")).toBe("pre-update-0.0.0-abc1234.db");
	});
});

describe("upload input", () => {
	test("a plain file name and a size within the cap", () => {
		expect(
			NeoUploadBeginInput.safeParse({ fileName: NAME, sizeBytes: 5 }).success,
		).toBe(true);
		for (const fileName of [
			"",
			".hidden",
			"a/b.tar.gz",
			"..",
			"a b.tar.gz",
			"x\n.tar.gz",
		])
			expect(
				NeoUploadBeginInput.safeParse({ fileName, sizeBytes: 5 }).success,
				fileName,
			).toBe(false);
		expect(
			NeoUploadBeginInput.safeParse({ fileName: NAME, sizeBytes: 0 }).success,
		).toBe(false);
		expect(
			NeoUploadBeginInput.safeParse({ fileName: NAME, sizeBytes: 2 ** 31 })
				.success,
		).toBe(false);
	});
});

describe("the helper operations", () => {
	test("stage and kept take nothing (the old { sha256 } shape is refused); apply takes nothing", () => {
		expect(NeoUpdateStageArgs.safeParse({}).success).toBe(true);
		expect(NeoUpdateStageArgs.safeParse({ sha256: H1 }).success).toBe(false);
		expect(NeoUpdateStageArgs.safeParse({ path: "/x" }).success).toBe(false);
		expect(NeoUpdateKeptArgs.safeParse({}).success).toBe(true);
		expect(NeoUpdateKeptArgs.safeParse({ version: "1.0.0" }).success).toBe(
			false,
		);
		expect(NeoUpdateApplyArgs.safeParse({}).success).toBe(true);
		expect(NeoUpdateApplyArgs.safeParse({ dir: "/tmp" }).success).toBe(false);
	});
	test("rollback names a release version and a boolean, never a path", () => {
		expect(
			NeoUpdateRollbackArgs.safeParse({
				release: "0.0.0-abc1234",
				restoreDatabase: false,
			}).success,
		).toBe(true);
		for (const release of ["../x", "/opt/neo/releases/x", "a b", ""])
			expect(
				NeoUpdateRollbackArgs.safeParse({ release, restoreDatabase: false })
					.success,
				release,
			).toBe(false);
		expect(
			NeoUpdateRollbackArgs.safeParse({ release: "x", restoreDatabase: "yes" })
				.success,
		).toBe(false);
	});
	test("the kept list answers builds with file names, never paths", () => {
		const ok = {
			version: "1.0.0",
			files: {
				tarball: "neo-1.0.0-linux-amd64.tar.gz",
				manifest: "neo-1.0.0-linux-amd64.manifest.json",
				signature: "neo-1.0.0-linux-amd64.manifest.json.minisig2",
			},
			sizes: { tarball: 10, manifest: 2, signature: 3 },
		};
		expect(NeoUpdateKeptResult.safeParse([ok]).success).toBe(true);
		expect(
			NeoUpdateKeptResult.safeParse([
				{ ...ok, files: { ...ok.files, tarball: "../x" } },
			]).success,
		).toBe(false);
	});
	test("the four operations are in the allow-list, with a kill timer", () => {
		for (const op of [
			"neo.update.stage",
			"neo.update.apply",
			"neo.update.rollback",
			"neo.update.kept",
		] as const)
			expect(HELPER_OPS[op].timeoutMs).toBeGreaterThan(0);
	});
});
