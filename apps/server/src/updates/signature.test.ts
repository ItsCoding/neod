import { spawnSync } from "node:child_process";
import { createHash, verify } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NEO_RELEASE, releaseComment } from "@neo/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	makeReleaseTestKey,
	minisign2Available,
	type ReleaseTestKey,
} from "../../../../tests/support/release-test-key.js";
import {
	checkComment,
	checkScope,
	loadReleaseKeys,
	parsePublicKey,
	parseSignature,
	SIGNATURE_ERROR_MESSAGES,
	SIGNATURE_LIMITS,
	SignatureError,
	type SignatureReason,
	verifySigned,
} from "./signature.js";

const FIX = new URL("./fixtures/minisign2/", import.meta.url).pathname;
const read = (name: string): Buffer => readFileSync(join(FIX, name));
const text = (name: string): string => readFileSync(join(FIX, name), "utf8");

const BUILDS = [
	["release", "9.9.9"],
	["beta", "9.9.10-rc.1"],
	["nightly", "9.9.11-nightly.202612200300.gabc1234"],
	["local", "9.9.11-local.20261220120000.gabc1234"],
] as const;
const manifestFile = (v: string): string =>
	`neo-${v}-linux-amd64.manifest.json`;
const sigFile = (v: string): string => `${manifestFile(v)}.minisig2`;

const vec1 = parsePublicKey(text("vec-1.pub"), "vec-1", "any");
const RELEASE_MANIFEST = read(manifestFile("9.9.9"));
const RELEASE_SIG = text(sigFile("9.9.9"));

function reason(fn: () => unknown): SignatureReason | "no error" {
	try {
		fn();
	} catch (error) {
		if (error instanceof SignatureError) return error.reason;
		throw error;
	}
	return "no error";
}

/** The signature text with its second line (the base64 of `SL || key id || signature`) edited as bytes. */
function editRaw(sig: string, edit: (raw: Buffer) => void): string {
	const lines = sig.split("\n");
	const raw = Buffer.from(lines[1] ?? "", "base64");
	edit(raw);
	lines[1] = raw.toString("base64");
	return lines.join("\n");
}
const withLine = (sig: string, index: number, value: string): string => {
	const lines = sig.split("\n");
	lines[index] = value;
	return lines.join("\n");
};

describe("constants", () => {
	test("the limits equal the shared contract's", () => {
		expect(SIGNATURE_LIMITS.keyBytes).toBe(NEO_RELEASE.KEY_MAX_BYTES);
		expect(SIGNATURE_LIMITS.signatureBytes).toBe(
			NEO_RELEASE.SIGNATURE_MAX_BYTES,
		);
		expect(SIGNATURE_LIMITS.commentBytes).toBe(NEO_RELEASE.COMMENT_MAX_BYTES);
	});
});

describe("the vectors made by minisign 2.0.1", () => {
	test.each(BUILDS)(
		"%s: verifies and carries the exact trusted comment",
		(channel, version) => {
			const { key, trustedComment } = verifySigned(
				read(manifestFile(version)),
				text(sigFile(version)),
				[vec1],
			);
			expect(key.id).toBe(vec1.id);
			expect(trustedComment).toBe(
				releaseComment({
					channel,
					version,
					arch: "amd64",
					file: `neo-${version}-linux-amd64.tar.gz`,
				}),
			);
		},
	);

	test("the key id is shown as minisign shows it", () => {
		const header = text("vec-1.pub").split("\n")[0] ?? "";
		expect(header.endsWith(vec1.id)).toBe(true);
		expect(vec1.id).toMatch(/^[0-9A-F]{16}$/);
		expect(vec1.name).toBe("vec-1");
		expect(vec1.scope).toBe("any");
	});

	test("the default trusted comment of minisign and the comment of another arch fail the comment check", () => {
		// The default comment has tabs: it is not printable ASCII, so it is refused at once, with the comment reason.
		expect(
			reason(() =>
				verifySigned(
					read("variant-default-comment.manifest.json"),
					text("variant-default-comment.manifest.json.minisig2"),
					[vec1],
				),
			),
		).toBe("comment");
		// The comment of another arch is well formed and signed, so it verifies; the comparison with the manifest refuses it.
		const { trustedComment } = verifySigned(
			read("variant-other-arch.manifest.json"),
			text("variant-other-arch.manifest.json.minisig2"),
			[vec1],
		);
		const expected = releaseComment({
			channel: "release",
			version: "9.9.9",
			arch: "amd64",
			file: "neo-9.9.9-linux-amd64.tar.gz",
		});
		expect(reason(() => checkComment(trustedComment, expected))).toBe(
			"comment",
		);
		expect(reason(() => checkComment(expected, expected))).toBe("no error");
		expect(reason(() => checkComment(`${expected} `, expected))).toBe(
			"comment",
		);
	});
});

describe("refused, each with its reason", () => {
	const keys = [vec1];
	const check = (manifest: Buffer, sig: string): SignatureReason | "no error" =>
		reason(() => verifySigned(manifest, sig, keys));

	test("a changed byte, an added byte, an empty manifest", () => {
		const changed = Buffer.from(RELEASE_MANIFEST);
		changed[10] = (changed[10] ?? 0) ^ 1;
		expect(check(changed, RELEASE_SIG)).toBe("invalid");
		expect(
			check(Buffer.concat([RELEASE_MANIFEST, Buffer.from(" ")]), RELEASE_SIG),
		).toBe("invalid");
		expect(check(Buffer.alloc(0), RELEASE_SIG)).toBe("invalid");
		expect(check(RELEASE_MANIFEST, RELEASE_SIG)).toBe("no error");
	});

	test("a changed trusted comment, also by a trailing space", () => {
		const lines = RELEASE_SIG.split("\n");
		const comment = lines[2] ?? "";
		expect(
			check(RELEASE_MANIFEST, withLine(RELEASE_SIG, 2, `${comment} `)),
		).toBe("invalid");
		expect(
			check(
				RELEASE_MANIFEST,
				withLine(RELEASE_SIG, 2, comment.replace("9.9.9", "9.9.8")),
			),
		).toBe("invalid");
		expect(
			check(RELEASE_MANIFEST, withLine(RELEASE_SIG, 2, "trusted comment: ")),
		).toBe("invalid");
	});

	test("a flipped bit in the signature is invalid, in the key id an unknown key, in the algorithm bytes malformed", () => {
		expect(
			check(
				RELEASE_MANIFEST,
				editRaw(RELEASE_SIG, (raw) => {
					raw[100] = (raw[100] ?? 0) ^ 0x08;
				}),
			),
		).toBe("invalid");
		expect(
			check(
				RELEASE_MANIFEST,
				editRaw(RELEASE_SIG, (raw) => {
					raw[5] = (raw[5] ?? 0) ^ 0x01;
				}),
			),
		).toBe("unknown-key");
		expect(
			check(
				RELEASE_MANIFEST,
				editRaw(RELEASE_SIG, (raw) => {
					raw[0] = 0x45; // "E"
				}),
			),
		).toBe("malformed");
		expect(
			check(
				RELEASE_MANIFEST,
				editRaw(RELEASE_SIG, (raw) => {
					raw[1] = 0x44; // "SD"
				}),
			),
		).toBe("malformed");
	});

	test("a signature line that is cut short or not canonical base64", () => {
		const lines = RELEASE_SIG.split("\n");
		const sigLine = lines[1] ?? "";
		expect(
			check(RELEASE_MANIFEST, withLine(RELEASE_SIG, 1, sigLine.slice(0, 5000))),
		).toBe("malformed");
		expect(
			check(RELEASE_MANIFEST, withLine(RELEASE_SIG, 1, sigLine.slice(0, -4))),
		).toBe("malformed");
		// 7866 bytes need no padding, so any padding is not the text the decoder writes back
		expect(sigLine.endsWith("=")).toBe(false);
		expect(
			check(RELEASE_MANIFEST, withLine(RELEASE_SIG, 1, `${sigLine}==`)),
		).toBe("malformed");
		expect(
			check(RELEASE_MANIFEST, withLine(RELEASE_SIG, 1, `${sigLine}=`)),
		).toBe("malformed");
		expect(
			check(
				RELEASE_MANIFEST,
				withLine(
					RELEASE_SIG,
					1,
					`${sigLine.slice(0, 100)}!${sigLine.slice(101)}`,
				),
			),
		).toBe("malformed");
	});

	test("a fourth line, a file cut after line 2, an empty file, missing prefixes", () => {
		expect(
			check(RELEASE_MANIFEST, `${RELEASE_SIG}global signature line\n`),
		).toBe("malformed");
		expect(check(RELEASE_MANIFEST, `${RELEASE_SIG}\n`)).toBe("malformed");
		const lines = RELEASE_SIG.split("\n");
		expect(check(RELEASE_MANIFEST, `${lines[0]}\n${lines[1]}\n`)).toBe(
			"malformed",
		);
		expect(
			check(RELEASE_MANIFEST, `${lines[0]}\n${lines[1]}\ntrusted: x\n`),
		).toBe("malformed");
		expect(check(RELEASE_MANIFEST, `comment\n${lines[1]}\n${lines[2]}\n`)).toBe(
			"malformed",
		);
		expect(check(RELEASE_MANIFEST, "")).toBe("malformed");
		expect(check(RELEASE_MANIFEST, "\n\n\n")).toBe("malformed");
	});

	test("a stray carriage return, a trusted comment with unprintable or non-ASCII characters or over the cap", () => {
		const lines = RELEASE_SIG.split("\n");
		expect(
			check(RELEASE_MANIFEST, `${lines[0]}\n${lines[1]}\r\r\n${lines[2]}\n`),
		).toBe("malformed");
		for (const bad of ["a\tb", "a\u0001b", "caf\u00e9", "a\u007fb", "\u2603"]) {
			expect(
				check(
					RELEASE_MANIFEST,
					withLine(RELEASE_SIG, 2, `trusted comment: ${bad}`),
				),
			).toBe("comment");
		}
		expect(
			check(
				RELEASE_MANIFEST,
				withLine(RELEASE_SIG, 2, `trusted comment: ${"a".repeat(193)}`),
			),
		).toBe("comment");
	});

	test("an Ed25519 public key and an Ed25519 signature", () => {
		expect(reason(() => parsePublicKey(text("ed.pub"), "ed", "any"))).toBe(
			"malformed",
		);
		expect(
			reason(() =>
				parseSignature(text("variant-ed25519.manifest.json.minisig")),
			),
		).toBe("malformed");
		expect(
			check(
				read("variant-ed25519.manifest.json"),
				text("variant-ed25519.manifest.json.minisig"),
			),
		).toBe("malformed");
	});

	test("a signature by another key is an unknown key, not invalid", () => {
		expect(
			check(
				read("variant-other-key.manifest.json"),
				text("variant-other-key.manifest.json.minisig2"),
			),
		).toBe("unknown-key");
		const other = parsePublicKey(text("other.pub"), "other", "any");
		expect(
			reason(() =>
				verifySigned(
					read("variant-other-key.manifest.json"),
					text("variant-other-key.manifest.json.minisig2"),
					[vec1, other],
				),
			),
		).toBe("no error");
		// signed by `other`, but the key list holds a key with that id that is not it: invalid is not reachable; the id decides.
		expect(reason(() => verifySigned(RELEASE_MANIFEST, RELEASE_SIG, []))).toBe(
			"unknown-key",
		);
	});

	test("size caps", () => {
		const big = `${RELEASE_SIG}${" ".repeat(SIGNATURE_LIMITS.signatureBytes)}`;
		expect(check(RELEASE_MANIFEST, big)).toBe("malformed");
		const pub = text("vec-1.pub");
		expect(
			reason(() => parsePublicKey(`${pub}${" ".repeat(1024)}`, "k", "any")),
		).toBe("malformed");
		// a long untrusted comment
		const lines = RELEASE_SIG.split("\n");
		expect(
			check(
				RELEASE_MANIFEST,
				withLine(RELEASE_SIG, 0, `${lines[0]}${"x".repeat(1100)}`),
			),
		).toBe("malformed");
	});

	test("public keys: line structure", () => {
		const pub = text("vec-1.pub");
		const [header, body] = pub.split("\n");
		expect(reason(() => parsePublicKey(`${header}\n`, "k", "any"))).toBe(
			"malformed",
		);
		expect(reason(() => parsePublicKey(`${body}\n`, "k", "any"))).toBe(
			"malformed",
		);
		expect(reason(() => parsePublicKey(`bad\n${body}\n`, "k", "any"))).toBe(
			"malformed",
		);
		expect(reason(() => parsePublicKey(`${pub}third\n`, "k", "any"))).toBe(
			"malformed",
		);
		expect(
			reason(() =>
				parsePublicKey(`${header}\n${body?.slice(0, -4)}\n`, "k", "any"),
			),
		).toBe("malformed");
		expect(
			reason(() => parsePublicKey(`${header}\n${body}AAAA\n`, "k", "any")),
		).toBe("malformed");
		expect(reason(() => parsePublicKey("", "k", "any"))).toBe("malformed");
		const raw = Buffer.from(body ?? "", "base64");
		raw[0] = 0x45;
		expect(
			reason(() =>
				parsePublicKey(`${header}\n${raw.toString("base64")}\n`, "k", "any"),
			),
		).toBe("malformed");
	});
});

describe("accepted", () => {
	test("CRLF line ends, no final newline, any untrusted comment", () => {
		const keys = [vec1];
		const crlf = RELEASE_SIG.split("\n").join("\r\n");
		expect(reason(() => verifySigned(RELEASE_MANIFEST, crlf, keys))).toBe(
			"no error",
		);
		expect(
			reason(() => verifySigned(RELEASE_MANIFEST, RELEASE_SIG.trimEnd(), keys)),
		).toBe("no error");
		expect(
			reason(() => verifySigned(RELEASE_MANIFEST, crlf.trimEnd(), keys)),
		).toBe("no error");
		expect(
			reason(() =>
				verifySigned(
					RELEASE_MANIFEST,
					withLine(RELEASE_SIG, 0, "untrusted comment: anything at all \u2603"),
					keys,
				),
			),
		).toBe("no error");
		const pub = text("vec-1.pub");
		expect(
			reason(() => parsePublicKey(pub.split("\n").join("\r\n"), "k", "any")),
		).toBe("no error");
		expect(reason(() => parsePublicKey(pub.trimEnd(), "k", "any"))).toBe(
			"no error",
		);
		// the Buffer form of a signature file works too
		expect(
			reason(() =>
				verifySigned(RELEASE_MANIFEST, Buffer.from(RELEASE_SIG), keys),
			),
		).toBe("no error");
	});
});

describe("key scope", () => {
	const nightlyKey = parsePublicKey(text("vec-1.pub"), "vec-1", "nightly");
	test("a key from the nightly folder is good for nightly only", () => {
		for (const [channel, version] of BUILDS) {
			const { key } = verifySigned(
				read(manifestFile(version)),
				text(sigFile(version)),
				[nightlyKey],
			);
			expect(reason(() => checkScope(key, channel))).toBe(
				channel === "nightly" ? "no error" : "scope",
			);
		}
	});
	test("a key from the main folder is good for every channel", () => {
		for (const [channel] of BUILDS) {
			expect(reason(() => checkScope(vec1, channel))).toBe("no error");
		}
	});
});

describe("the test-key helper", () => {
	let node: ReleaseTestKey;
	beforeAll(() => {
		node = makeReleaseTestKey("node");
	});
	afterAll(() => node.dispose());

	test("a signature made with node:crypto verifies, and a different file does not", () => {
		const key = parsePublicKey(node.pubText, "t", "any");
		expect(key.id).toBe(node.keyId);
		const file = Buffer.from("hello manifest");
		const sig = node.sign(file, "neo-release format=1 test");
		expect(verifySigned(file, sig, [key]).trustedComment).toBe(
			"neo-release format=1 test",
		);
		expect(
			reason(() => verifySigned(Buffer.from("hello manifesT"), sig, [key])),
		).toBe("invalid");
	});

	test("the context is really passed: without it a valid signature fails", () => {
		const key = parsePublicKey(node.pubText, "t", "any");
		const file = Buffer.from("context check");
		const text = node.sign(file, "c");
		expect(verifySigned(file, text, [key]).trustedComment).toBe("c");
		// crypto.verify alone, the same message, no context
		const message = Buffer.concat([
			createHash("sha256").update(file).digest(),
			Buffer.from("c"),
		]);
		expect(verify(null, message, key.key, parseSignature(text).signature)).toBe(
			false,
		);
	});

	test.skipIf(!minisign2Available())(
		"the real minisign makes keys and signatures that verify here, and accepts ours",
		() => {
			const real = makeReleaseTestKey("minisign");
			try {
				const key = parsePublicKey(real.pubText, "t", "any");
				expect(key.id).toBe(real.keyId);
				const file = Buffer.from("made by the real minisign");
				const comment = "neo-release format=1 channel=release";
				expect(
					verifySigned(file, real.sign(file, comment), [key]).trustedComment,
				).toBe(comment);

				// and `minisign -V` accepts a signature that the node path made
				const dir = mkdtempSync(join(tmpdir(), "neo-sig-test-"));
				try {
					writeFileSync(join(dir, "k.pub"), node.pubText);
					writeFileSync(join(dir, "f"), file);
					writeFileSync(join(dir, "f.minisig2"), node.sign(file, comment));
					const r = spawnSync(
						"minisign",
						[
							"-V",
							"-p",
							join(dir, "k.pub"),
							"-m",
							join(dir, "f"),
							"-x",
							join(dir, "f.minisig2"),
						],
						{ encoding: "utf8" },
					);
					expect(r.status).toBe(0);
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			} finally {
				real.dispose();
			}
		},
	);
});

describe("errors never contain input", () => {
	test("every reason has one fixed sentence, and that is the message", () => {
		const secret = "SECRET-TEXT-12345";
		const attempts: (() => unknown)[] = [
			() =>
				parsePublicKey(
					`untrusted comment: ${secret}\n${secret}\n`,
					secret,
					"any",
				),
			() =>
				parseSignature(
					`untrusted comment: ${secret}\n${secret}\ntrusted comment: ${secret}\n`,
				),
			() =>
				verifySigned(
					Buffer.from(secret),
					withLine(RELEASE_SIG, 2, `trusted comment: ${secret}`),
					[vec1],
				),
			() => verifySigned(Buffer.from(secret), RELEASE_SIG, [vec1]),
			() => checkComment(secret, "expected"),
			() => verifySigned(Buffer.from(secret), RELEASE_SIG, []),
			() => checkScope({ ...vec1, scope: "nightly", name: secret }, "release"),
		];
		const seen = new Set<string>();
		for (const attempt of attempts) {
			try {
				attempt();
				throw new Error("expected a refusal");
			} catch (error) {
				expect(error).toBeInstanceOf(SignatureError);
				const e = error as SignatureError;
				expect(e.message).toBe(SIGNATURE_ERROR_MESSAGES[e.reason]);
				expect(e.message).not.toContain(secret);
				expect(e.message).not.toContain(vec1.id);
				seen.add(e.reason);
			}
		}
		expect([...seen].sort()).toEqual([
			"comment",
			"invalid",
			"malformed",
			"scope",
			"unknown-key",
		]);
	});
});

describe("loadReleaseKeys", () => {
	let root: string;
	const uid = process.getuid?.() ?? 0;
	const pub = text("vec-1.pub");
	const otherPub = text("other.pub");

	function folder(name: string): string {
		const dir = join(root, name);
		mkdirSync(dir, { recursive: true });
		chmodSync(dir, 0o755);
		return dir;
	}
	function put(
		dir: string,
		name: string,
		content: string,
		mode = 0o644,
	): string {
		const file = join(dir, name);
		writeFileSync(file, content);
		chmodSync(file, mode);
		return file;
	}

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "neo-keys-test-"));
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	test("reads *.pub files directly in each folder, with the scope of the folder", async () => {
		const top = folder("a-top");
		const nightly = folder("a-nightly");
		put(top, "vec-1.pub", pub);
		put(nightly, "other.pub", otherPub);
		put(top, "notes.txt", "not a key");
		const deeper = join(top, "deeper");
		mkdirSync(deeper);
		put(deeper, "x.pub", otherPub);
		const keys = await loadReleaseKeys(
			[
				{ dir: top, scope: "any" },
				{ dir: nightly, scope: "nightly" },
			],
			null,
		);
		expect(keys.map((k) => [k.name, k.scope])).toEqual([
			["vec-1", "any"],
			["other", "nightly"],
		]);
	});

	test("a missing folder is empty", async () => {
		expect(
			await loadReleaseKeys([{ dir: join(root, "nope"), scope: "any" }], {
				rootUid: uid,
			}),
		).toEqual([]);
	});

	test("with rules: a group-writable file, a symlink, a foreign owner and a loose folder are skipped", async () => {
		const dir = folder("b");
		put(dir, "good.pub", pub);
		put(dir, "loose.pub", otherPub, 0o664);
		const target = put(folder("b-target"), "t.pub", otherPub);
		symlinkSync(target, join(dir, "link.pub"));
		const keys = await loadReleaseKeys([{ dir, scope: "any" }], {
			rootUid: uid,
		});
		expect(keys.map((k) => k.name)).toEqual(["good"]);
		// a different uid is "root" here: nothing is owned by it
		expect(
			await loadReleaseKeys([{ dir, scope: "any" }], { rootUid: uid + 1 }),
		).toEqual([]);
		// a group-writable folder is skipped whole
		const loose = folder("b-loose");
		put(loose, "good.pub", pub);
		chmodSync(loose, 0o775);
		expect(
			await loadReleaseKeys([{ dir: loose, scope: "any" }], { rootUid: uid }),
		).toEqual([]);
		// without rules everything readable counts, except what is not a key file
		const free = await loadReleaseKeys([{ dir: loose, scope: "any" }], null);
		expect(free.map((k) => k.name)).toEqual(["good"]);
	});

	test("a file over 1 KiB and a file that is not a key are skipped", async () => {
		const dir = folder("c");
		put(dir, "good.pub", pub);
		put(dir, "big.pub", `${pub}${" ".repeat(2000)}`);
		put(dir, "junk.pub", "junk\njunk\n");
		const keys = await loadReleaseKeys([{ dir, scope: "any" }], {
			rootUid: uid,
		});
		expect(keys.map((k) => k.name)).toEqual(["good"]);
	});

	test("the same key id in two files, also across the two folders, is refused", async () => {
		const one = folder("d-one");
		const two = folder("d-two");
		put(one, "a.pub", pub);
		put(two, "b.pub", pub);
		await expect(
			loadReleaseKeys(
				[
					{ dir: one, scope: "any" },
					{ dir: two, scope: "nightly" },
				],
				null,
			),
		).rejects.toBeInstanceOf(SignatureError);
		put(one, "c.pub", pub);
		await expect(
			loadReleaseKeys([{ dir: one, scope: "any" }], null),
		).rejects.toBeInstanceOf(SignatureError);
	});
});
