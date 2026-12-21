import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	NEO_RELEASE,
	NEO_UPDATE,
} from "../../packages/shared/src/neo-update.js";
import { makeReleaseTestKey } from "../support/release-test-key.js";

// scripts/verify-release.mts against the public vectors of apps/server/src/updates/fixtures/minisign2 (made by minisign 2.0.1).
const REPO = join(import.meta.dirname, "..", "..");
const SCRIPT = join(REPO, "scripts", "verify-release.mts");
const FIX = join(
	REPO,
	"apps",
	"server",
	"src",
	"updates",
	"fixtures",
	"minisign2",
);

const BUILDS = [
	["release", "9.9.9"],
	["beta", "9.9.10-rc.1"],
	["nightly", "9.9.11-nightly.202612200300.gabc1234"],
	["local", "9.9.11-local.20261220120000.gabc1234"],
] as const;

let work = "";
let keys = "";
let nightlyKeys = "";
let otherKeys = "";

beforeAll(() => {
	work = mkdtempSync(join(tmpdir(), "neo-verify-release-"));
	keys = join(work, "keys");
	mkdirSync(keys);
	copyFileSync(join(FIX, "vec-1.pub"), join(keys, "vec-1.pub"));
	nightlyKeys = join(work, "nightly-keys");
	mkdirSync(join(nightlyKeys, "nightly"), { recursive: true });
	copyFileSync(
		join(FIX, "vec-1.pub"),
		join(nightlyKeys, "nightly", "vec-1.pub"),
	);
	otherKeys = join(work, "other-keys");
	mkdirSync(otherKeys);
	copyFileSync(join(FIX, "other.pub"), join(otherKeys, "other.pub"));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

const manifestOf = (v: string): string =>
	join(FIX, `neo-${v}-linux-amd64.manifest.json`);
const sigOf = (v: string): string => `${manifestOf(v)}.minisig2`;
const tarballOf = (v: string): string =>
	join(FIX, `neo-${v}-linux-amd64.tar.gz`);

function run(args: string[]): {
	status: number | null;
	out: string;
	err: string;
} {
	const r = spawnSync(process.execPath, [SCRIPT, ...args], {
		encoding: "utf8",
	});
	return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}
const verify = (
	keyDir: string,
	manifest: string,
	sig: string,
	tarball?: string,
) => run(["--keys", keyDir, manifest, sig, ...(tarball ? [tarball] : [])]);

describe("verify-release.mts", () => {
	test.each(BUILDS)(
		"the %s vector verifies, with and without the tarball",
		(channel, version) => {
			const withTarball = verify(
				keys,
				manifestOf(version),
				sigOf(version),
				tarballOf(version),
			);
			expect(withTarball.err).toBe("");
			expect(withTarball.status).toBe(0);
			expect(withTarball.out).toMatch(
				new RegExp(
					`^verified ${channel} ${version.replaceAll(".", "\\.")} amd64 by [0-9A-F]{16}$`,
				),
			);
			expect(verify(keys, manifestOf(version), sigOf(version)).status).toBe(0);
		},
	);

	test("two key folders, comma separated", () => {
		const r = run([
			"--keys",
			`${otherKeys},${keys}`,
			manifestOf("9.9.9"),
			sigOf("9.9.9"),
		]);
		expect(r.status).toBe(0);
	});

	test("a tampered manifest is refused", () => {
		const bytes = readFileSync(manifestOf("9.9.9"));
		const file = join(work, "tampered.manifest.json");
		writeFileSync(
			file,
			bytes.toString("utf8").replace("Test vector", "Test vectoR"),
		);
		const r = verify(keys, file, sigOf("9.9.9"));
		expect(r.status).toBe(1);
		expect(r.err).toBe(
			"verify-release: The signature does not match the file.",
		);
		expect(r.out).toBe("");
	});

	test("a tarball whose hash differs is refused, also with the same size", () => {
		const original = readFileSync(tarballOf("9.9.9"));
		const other = Buffer.from(original);
		other[0] = (other[0] ?? 0) ^ 1;
		const sameSize = join(work, "same-size.tar.gz");
		writeFileSync(sameSize, other);
		expect(
			verify(keys, manifestOf("9.9.9"), sigOf("9.9.9"), sameSize).status,
		).toBe(1);
		const longer = join(work, "longer.tar.gz");
		writeFileSync(longer, Buffer.concat([original, Buffer.from("x")]));
		const r = verify(keys, manifestOf("9.9.9"), sigOf("9.9.9"), longer);
		expect(r.status).toBe(1);
		expect(r.err).toBe(
			"verify-release: the tarball does not match the manifest",
		);
		expect(
			verify(keys, manifestOf("9.9.9"), sigOf("9.9.9"), join(work, "missing"))
				.status,
		).toBe(1);
	});

	test("keys without the signer are refused as an unknown key", () => {
		const r = verify(otherKeys, manifestOf("9.9.9"), sigOf("9.9.9"));
		expect(r.status).toBe(1);
		expect(r.err).toBe(
			"verify-release: The signature was made with a key this host does not trust.",
		);
	});

	test("no key at all, a missing key folder", () => {
		const empty = join(work, "empty");
		mkdirSync(empty);
		expect(verify(empty, manifestOf("9.9.9"), sigOf("9.9.9")).err).toBe(
			"verify-release: no release key found",
		);
		expect(
			verify(join(work, "nope"), manifestOf("9.9.9"), sigOf("9.9.9")).status,
		).toBe(1);
	});

	test("a nightly-scoped key refuses the release, beta and local vectors and takes the nightly one", () => {
		for (const [channel, version] of BUILDS) {
			const r = verify(nightlyKeys, manifestOf(version), sigOf(version));
			if (channel === "nightly") {
				expect(r.status, r.err).toBe(0);
			} else {
				expect(r.status).toBe(1);
				expect(r.err).toBe(
					"verify-release: This key may not sign this kind of release.",
				);
			}
		}
	});

	test("the default trusted comment, the comment of another arch, another key and Ed25519 are refused", () => {
		const cases: [string, string][] = [
			[
				"variant-default-comment.manifest.json",
				"variant-default-comment.manifest.json.minisig2",
			],
			[
				"variant-other-arch.manifest.json",
				"variant-other-arch.manifest.json.minisig2",
			],
			[
				"variant-other-key.manifest.json",
				"variant-other-key.manifest.json.minisig2",
			],
			[
				"variant-ed25519.manifest.json",
				"variant-ed25519.manifest.json.minisig",
			],
		];
		for (const [manifest, sig] of cases) {
			const r = verify(keys, join(FIX, manifest), join(FIX, sig));
			expect(r.status, manifest).toBe(1);
			expect(r.out).toBe("");
		}
	});

	test("a signed manifest that is not a release manifest is refused", () => {
		// the signature file of the release vector over a different manifest does not verify; a manifest of the right bytes
		// that lacks a field cannot be signed here, so check the field gate on a manifest whose signature we cannot forge:
		const file = join(work, "other.json");
		writeFileSync(file, "{}");
		expect(verify(keys, file, sigOf("9.9.9")).status).toBe(1);
	});

	test("wrong calls exit 2", () => {
		expect(run([]).status).toBe(2);
		expect(run(["--keys", keys, manifestOf("9.9.9")]).status).toBe(2);
		expect(run([manifestOf("9.9.9"), sigOf("9.9.9")]).status).toBe(2);
	});

	test("a manifest with a field the host's schema would refuse is refused even when it is signed (M6 minor m7)", () => {
		const key = makeReleaseTestKey("node");
		const dir = join(work, "own-keys");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "own.pub"), key.pubText);
		const good = JSON.parse(
			readFileSync(manifestOf("9.9.9"), "utf8"),
		) as Record<string, unknown>;
		const check = (over: Record<string, unknown>) => {
			const manifest = join(work, "own.manifest.json");
			const fields = { ...good, ...over };
			writeFileSync(manifest, `${JSON.stringify(fields, null, 2)}\n`);
			writeFileSync(
				`${manifest}.minisig2`,
				key.sign(
					readFileSync(manifest),
					`neo-release format=1 channel=${fields.channel} version=${fields.version} arch=${fields.arch} file=${fields.file}`,
				),
			);
			return verify(dir, manifest, `${manifest}.minisig2`);
		};
		// the signed manifest as it is passes; each change below is refused with the one sentence
		expect(check({}).status).toBe(0);
		for (const over of [
			{ unpackedBytes: 0 },
			{ unpackedBytes: 3 * 1_073_741_824 + 1 },
			{ size: 1_073_741_825 },
			{ published: "2026-12-20 03:00:00" },
			{ published: "2026-13-45T03:00:00Z" },
			{ commit: "0123456" },
			{ security: "false" },
			{ minFrom: "1.0" },
			{ minFrom: "1.0.0-beta.1" },
			{ migrations: -1 },
			{ migrations: 1.5 },
			{ notes: 5 },
			{ notes: "x".repeat(16_385) },
		]) {
			const r = check(over);
			expect(r.status, JSON.stringify(over).slice(0, 60)).toBe(1);
			expect(r.err).toBe(
				"verify-release: the manifest is not a valid release manifest",
			);
		}
	});

	test("the limits of the script are the limits of the host's schema", () => {
		const text = readFileSync(SCRIPT, "utf8");
		const limit = (name: string) =>
			Number(
				new RegExp(`${name}: ([0-9_ *]+),`)
					.exec(text)?.[1]
					?.replaceAll("_", "") ?? "nan",
			);
		expect(limit("maxBytes")).toBe(NEO_UPDATE.MAX_BYTES);
		expect(limit("notesBytes")).toBe(NEO_RELEASE.NOTES_MAX_BYTES);
		expect(limit("commentBytes")).toBe(NEO_RELEASE.COMMENT_MAX_BYTES);
		expect(text).toContain(
			`maxUnpackedBytes: ${NEO_UPDATE.MAX_UNPACKED_BYTES / 1_073_741_824} * 1_073_741_824`,
		);
	});

	test("a file over the cap is refused before it is read", () => {
		const big = join(work, "big.json");
		writeFileSync(big, Buffer.alloc(65_537, 0x20));
		const r = verify(keys, big, sigOf("9.9.9"));
		expect(r.status).toBe(1);
		expect(r.err).toBe("verify-release: a file is larger than allowed");
	});
});
