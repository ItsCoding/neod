import { createHash } from "node:crypto";
import { releaseComment, tarballName } from "@neo/shared";
import { beforeAll, describe, expect, test } from "vitest";
import {
	makeReleaseTestKey,
	type ReleaseTestKey,
} from "../../../../tests/support/release-test-key.js";
import {
	ManifestError,
	releaseCheckMessage,
	verifyRelease,
} from "./release-check.js";
import { parsePublicKey, SignatureError } from "./signature.js";

let key: ReleaseTestKey;
let nightlyKey: ReleaseTestKey;

beforeAll(() => {
	key = makeReleaseTestKey("node");
	nightlyKey = makeReleaseTestKey("node");
});

const manifestOf = (version: string, channel: string, extra = {}) => ({
	format: "neo-release",
	v: 1,
	channel,
	version,
	arch: "amd64",
	file: tarballName(version, "amd64"),
	sha256: createHash("sha256").update(version).digest("hex"),
	size: 100,
	unpackedBytes: 200,
	published: "2027-01-12T10:04:11Z",
	commit: "b".repeat(40),
	security: false,
	minFrom: "0.0.0",
	migrations: 3,
	notes: "",
	...extra,
});

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const commentOf = (m: ReturnType<typeof manifestOf>) =>
	releaseComment({
		channel: m.channel as "release",
		version: m.version,
		arch: "amd64",
		file: m.file,
	});

const keyOf = (k: ReleaseTestKey, scope: "any" | "nightly") =>
	parsePublicKey(k.pubText, "k", scope);

function reason(fn: () => unknown): string {
	try {
		fn();
	} catch (error) {
		if (error instanceof SignatureError) return error.reason;
		if (error instanceof ManifestError) return "manifest";
		throw error;
	}
	return "none";
}

describe("verifyRelease", () => {
	test("a good build gives the manifest and the key", () => {
		const m = manifestOf("1.2.0", "release");
		const body = bytes(m);
		const got = verifyRelease(body, key.sign(body, commentOf(m)), [
			keyOf(key, "any"),
		]);
		expect(got.manifest.version).toBe("1.2.0");
		expect(got.key.id).toBe(key.keyId);
	});

	test("a key of the nightly scope is accepted for a nightly build only", () => {
		const keys = [keyOf(nightlyKey, "nightly")];
		for (const [version, channel, expected] of [
			["1.2.0", "release", "scope"],
			["1.2.0-beta.1", "beta", "scope"],
			["1.1.1-local.20270112100411.gabc1234", "local", "scope"],
			["1.2.1-nightly.202701150300.g1a2b3c4", "nightly", "none"],
		] as const) {
			const m = manifestOf(version, channel);
			const body = bytes(m);
			expect(
				reason(() =>
					verifyRelease(body, nightlyKey.sign(body, commentOf(m)), keys),
				),
				channel,
			).toBe(expected);
		}
	});

	test("the nightly key cannot sign a build that is labelled nightly but has a release-shaped version (the channel is bound to the version form, not to the key scope)", () => {
		const keys = [keyOf(nightlyKey, "nightly")];
		for (const version of [
			"1.2.0",
			"1.2.0-beta.1",
			"1.2.0-rc.1",
			"1.1.1-local.20270112100411.gabc1234",
		]) {
			// manifest and comment agree with each other: channel "nightly" over this version, signed with the nightly-scope key
			const m = manifestOf(version, "nightly");
			const body = bytes(m);
			expect(
				reason(() =>
					verifyRelease(body, nightlyKey.sign(body, commentOf(m)), keys),
				),
				version,
			).toBe("manifest");
		}
	});

	test("the signed comment must name this manifest's version, channel, arch and file", () => {
		const m = manifestOf("1.2.0", "release");
		const body = bytes(m);
		const keys = [keyOf(key, "any")];
		const other = manifestOf("1.2.1", "release");
		expect(
			reason(() => verifyRelease(body, key.sign(body, commentOf(other)), keys)),
		).toBe("comment");
		expect(
			reason(() =>
				verifyRelease(
					body,
					key.sign(body, commentOf({ ...m, channel: "beta" })),
					keys,
				),
			),
		).toBe("comment");
	});

	test("a signed manifest that is not a manifest, or has an unknown field, is refused", () => {
		const keys = [keyOf(key, "any")];
		for (const body of [
			Buffer.from("not json"),
			Buffer.from([0xff, 0xfe, 0x7b, 0x7d]),
			bytes({ ...manifestOf("1.2.0", "release"), extra: true }),
			bytes({ ...manifestOf("1.2.0", "release"), channel: "beta" }),
		])
			expect(
				reason(() =>
					verifyRelease(
						body,
						key.sign(body, commentOf(manifestOf("1.2.0", "release"))),
						keys,
					),
				),
			).toBe("manifest");
	});

	test("an unknown key, a changed manifest and an oversized one are refused", () => {
		const m = manifestOf("1.2.0", "release");
		const body = bytes(m);
		expect(
			reason(() =>
				verifyRelease(body, key.sign(body, commentOf(m)), [
					keyOf(nightlyKey, "any"),
				]),
			),
		).toBe("unknown-key");
		expect(
			reason(() =>
				verifyRelease(
					bytes({ ...m, security: true }),
					key.sign(body, commentOf(m)),
					[keyOf(key, "any")],
				),
			),
		).toBe("invalid");
		expect(
			reason(() =>
				verifyRelease(Buffer.alloc(70_000, 0x20), "x", [keyOf(key, "any")]),
			),
		).toBe("manifest");
	});

	test("the message of a refusal is a fixed sentence, and nothing else gets one", () => {
		expect(releaseCheckMessage(new ManifestError())).toContain("manifest");
		expect(releaseCheckMessage(new SignatureError("scope"))).toContain(
			"may not sign",
		);
		expect(releaseCheckMessage(new Error("secret"))).toBeNull();
	});
});
