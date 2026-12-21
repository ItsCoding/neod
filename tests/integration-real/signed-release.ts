import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseComment } from "../../packages/shared/src/release-version.js";
import {
	makeReleaseTestKey,
	type ReleaseTestKey,
} from "../support/release-test-key.js";
import { container, sh } from "./helpers.js";

// What the real-host update tests need to make a signed release (spec 3.6 "Test keys are generated, never committed"):
// a throwaway SLH-DSA key made when the test runs, in memory only (the secret half never touches a disk), its public half put
// into the folders of the dev target that the root helper reads, and the manifest and signature of a build. Nothing here is
// a key of the owner, and the public half is removed again when the test ends.

/** The dev target's own key folder (`NEO_UPDATE_PATHS.hostKeys`): root-owned, read by the helper, never made by an installer. */
export const HOST_KEY_DIR = "/etc/neo/update-keys.d";
/** The shipped folder of keys that only sign nightly builds; stage 78 makes it equal to the release's own on every update. */
export const NIGHTLY_KEY_DIR = "/usr/local/lib/neo/update/keys/nightly";

/** A fresh key. `node` makes it with `node:crypto`: no `minisign` binary is needed and no secret file exists. */
export const newTestKey = (): ReleaseTestKey => makeReleaseTestKey("node");

/** Puts the public key into `dir` of the dev target as `<name>.pub` (root-owned, 0644; the folder 0755). */
export function putPublicKey(
	key: ReleaseTestKey,
	dir: string,
	name: string,
): void {
	const tmp = mkdtempSync(join(tmpdir(), "neo-test-pub-"));
	try {
		writeFileSync(join(tmp, `${name}.pub`), key.pubText);
		execFileSync("docker", [
			"cp",
			join(tmp, `${name}.pub`),
			`${container}:/var/tmp/${name}.pub`,
		]);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
	sh(
		`install -d -m 0755 -o root -g root ${dir} && install -m 0644 -o root -g root /var/tmp/${name}.pub ${dir}/${name}.pub && rm -f /var/tmp/${name}.pub`,
	);
}

export const removePublicKey = (dir: string, name: string): void => {
	sh(`rm -f ${dir}/${name}.pub /var/tmp/${name}.pub`);
};

/**
 * The version of the n-th test build: a `local` version (what an owner's own build has, and what uploads may carry) far above
 * the one that runs, and above every earlier build of the run, so that the helper's rules (newer than running, not below the
 * highest ever installed) hold in the order the tests make them.
 */
export const testVersion = (n: number): string =>
	`90.0.${n}-local.${20270101000000 + n}.gab12c3${n}`;

export interface BuildFacts {
	version: string;
	/** What the dev target runs on: arm64 on an Apple silicon Docker VM. */
	arch: "arm64" | "amd64";
	sha256: string;
	size: number;
	unpackedBytes: number;
	migrations: number;
}

export interface SignOptions {
	key: ReleaseTestKey;
	/** The channel of the manifest; defaults to the one the version has (`local`). */
	channel?: "release" | "beta" | "nightly" | "local";
	/** A trusted comment other than the one the manifest asks for. */
	comment?: string;
	/** Overrides of manifest fields (a lie about the tarball, say). */
	manifest?: Record<string, unknown>;
}

/** The manifest text of a build and its signature, in the form the release workflow makes them. */
export function signManifest(
	build: BuildFacts,
	options: SignOptions,
): { manifest: string; signature: string; fileName: string } {
	const channel = options.channel ?? "local";
	const fileName = `neo-${build.version}-linux-${build.arch}.tar.gz`;
	const manifest = `${JSON.stringify(
		{
			format: "neo-release",
			v: 1,
			channel,
			version: build.version,
			arch: build.arch,
			file: fileName,
			sha256: build.sha256,
			size: build.size,
			unpackedBytes: build.unpackedBytes,
			published: "2027-01-12T10:04:11Z",
			commit: "a".repeat(40),
			security: false,
			minFrom: "0.0.0",
			migrations: build.migrations,
			notes: "A build made by a real-host test.",
			...options.manifest,
		},
		null,
		2,
	)}\n`;
	const signature = options.key.sign(
		Buffer.from(manifest),
		options.comment ??
			releaseComment({
				channel,
				version: build.version,
				arch: build.arch,
				file: fileName,
			}),
	);
	return { manifest, signature, fileName };
}
