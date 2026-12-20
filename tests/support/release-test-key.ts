import { spawnSync } from "node:child_process";
import {
	createHash,
	sign as cryptoSign,
	generateKeyPairSync,
	randomBytes,
} from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A throwaway signing key for tests, the mock host and the dev target (spec 3.6 "Test keys are generated, never committed").
 *
 * The key is made when this is called, in a temp folder, and `dispose()` deletes the secret. Two ways to make it, with the
 * same result in the exact minisign 2 layout (`.superpowers/sdd/oss/minisign-probe/` and signature.ts agree on it):
 * - `minisign`: the real minisign 2.0.x on PATH (`minisign -G -W`), every call with explicit `-p`/`-s`/`-x` paths in the temp
 *   folder, so a key under `~/.minisign` is never read;
 * - `node`: `node:crypto` (SLH-DSA-SHA2-128s, context "minisign"), for machines without minisign 2.
 * SLH-DSA-128s signing is slow (about 0.2 s here, more on a loaded host): sign once per test file (`beforeAll`).
 */
export interface ReleaseTestKey {
	/** The public key file, as minisign writes it. */
	pubText: string;
	/** 16 upper-case hex characters, as minisign shows it. */
	keyId: string;
	/** Which implementation made the key. */
	via: "minisign" | "node";
	/** The text of `<file>.minisig2` for `file`, with this trusted comment. */
	sign(file: Uint8Array, trustedComment: string): string;
	/** Deletes the secret key. Safe to call twice. */
	dispose(): void;
}

const SPKI_PREFIX_BYTES = 18;
const MINISIGN_CONTEXT = Buffer.from("minisign");

/** True when `minisign -v` on PATH answers 2.x (older ones cannot read SLH-DSA keys). */
export function minisign2Available(): boolean {
	const r = spawnSync("minisign", ["-v"], { encoding: "utf8" });
	return r.status === 0 && /^minisign 2\./.test(r.stdout);
}

function keyIdOfPublicKeyText(pubText: string): string {
	const line = pubText.split("\n")[1] ?? "";
	const raw = Buffer.from(line, "base64");
	return Buffer.from(raw.subarray(2, 10))
		.reverse()
		.toString("hex")
		.toUpperCase();
}

function viaNode(): ReleaseTestKey {
	const { publicKey, privateKey } = generateKeyPairSync("slh-dsa-sha2-128s");
	const spki = publicKey.export({ format: "der", type: "spki" });
	const pk = spki.subarray(SPKI_PREFIX_BYTES);
	const id = randomBytes(8);
	const keyId = Buffer.from(id).reverse().toString("hex").toUpperCase();
	const pubText = `untrusted comment: minisign2 public key ${keyId}\n${Buffer.concat([Buffer.from("SL"), id, pk]).toString("base64")}\n`;
	return {
		pubText,
		keyId,
		via: "node",
		sign(file, trustedComment) {
			const m = Buffer.concat([
				createHash("sha256").update(file).digest(),
				Buffer.from(trustedComment),
			]);
			const sig = cryptoSign(null, m, {
				key: privateKey,
				context: MINISIGN_CONTEXT,
			});
			const body = Buffer.concat([Buffer.from("SL"), id, sig]).toString(
				"base64",
			);
			return `untrusted comment: signature from minisign secret key\n${body}\ntrusted comment: ${trustedComment}\n`;
		},
		dispose() {},
	};
}

function viaMinisign(): ReleaseTestKey {
	const dir = mkdtempSync(join(tmpdir(), "neo-test-key-"));
	const pub = join(dir, "k.pub");
	const sec = join(dir, "k.key");
	const gen = spawnSync("minisign", ["-G", "-W", "-f", "-p", pub, "-s", sec], {
		encoding: "utf8",
	});
	if (gen.status !== 0) {
		rmSync(dir, { recursive: true, force: true });
		throw new Error("minisign could not make a test key");
	}
	const pubText = readFileSync(pub, "utf8");
	let counter = 0;
	return {
		pubText,
		keyId: keyIdOfPublicKeyText(pubText),
		via: "minisign",
		sign(file, trustedComment) {
			const base = join(dir, `f${counter++}`);
			mkdirSync(dir, { recursive: true });
			writeFileSync(base, file);
			const r = spawnSync(
				"minisign",
				[
					"-S",
					"-s",
					sec,
					"-m",
					base,
					"-x",
					`${base}.minisig2`,
					"-t",
					trustedComment,
				],
				{ encoding: "utf8" },
			);
			if (r.status !== 0) throw new Error("minisign could not sign");
			return readFileSync(`${base}.minisig2`, "utf8");
		},
		dispose() {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/**
 * Makes a throwaway key. `via` defaults to minisign 2.0.x when it is on PATH, else `node:crypto`; pass it to force one.
 */
export function makeReleaseTestKey(via?: "minisign" | "node"): ReleaseTestKey {
	const use = via ?? (minisign2Available() ? "minisign" : "node");
	return use === "minisign" ? viaMinisign() : viaNode();
}
