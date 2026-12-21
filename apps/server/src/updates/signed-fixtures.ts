import { createHash } from "node:crypto";
import {
	channelOf,
	releaseArchOf,
	releaseComment,
	tarballName,
} from "@neo/shared";
import { releaseTarGz } from "./fixtures.js";
import { type KeyScope, parsePublicKey, type ReleaseKey } from "./signature.js";

/** Signed release builds for tests: a tarball, its manifest and its signature. Not used by production code. */

/** What a test key offers (tests/support/release-test-key.ts makes them; src does not import from tests). */
export interface TestKey {
	pubText: string;
	sign(file: Uint8Array, trustedComment: string): string;
}

export interface SignedBuildOptions {
	version?: string;
	channel?: string;
	arch?: "amd64" | "arm64";
	migrations?: number;
	minFrom?: string;
	security?: boolean;
	notes?: string;
	published?: string;
	/** What is inside the tarball when it should differ from the manifest. */
	tar?: { version?: string; migrations?: number };
	/** Overrides of manifest fields. */
	manifest?: Record<string, unknown>;
	/** The trusted comment, when it should not be the one the manifest asks for. */
	comment?: string;
}

export interface SignedBuild {
	tarball: Buffer;
	manifest: string;
	signature: string;
	version: string;
	channel: string;
	fileName: string;
	sha256: string;
}

export const sha256 = (b: Buffer): string =>
	createHash("sha256").update(b).digest("hex");

export function signedBuild(
	key: TestKey,
	options: SignedBuildOptions = {},
): SignedBuild {
	const version = options.version ?? "1.1.0";
	const arch = options.arch ?? "amd64";
	const channel = options.channel ?? channelOf(version) ?? "release";
	const migrations = options.migrations ?? 30;
	const tarball = releaseTarGz({
		version: options.tar?.version ?? version,
		arch,
		migrations: options.tar?.migrations ?? migrations,
	});
	const fileName = tarballName(version, arch);
	const manifest = `${JSON.stringify(
		{
			format: "neo-release",
			v: 1,
			channel,
			version,
			arch,
			file: fileName,
			sha256: sha256(tarball),
			size: tarball.length,
			unpackedBytes: 5_000_000,
			published: options.published ?? "2027-01-12T10:04:11Z",
			commit: "a".repeat(40),
			security: options.security ?? false,
			minFrom: options.minFrom ?? "0.0.0",
			migrations,
			notes: options.notes ?? "",
			...options.manifest,
		},
		null,
		2,
	)}\n`;
	const signature = key.sign(
		Buffer.from(manifest),
		options.comment ??
			releaseComment({
				channel: channel as "release",
				version,
				arch,
				file: fileName,
			}),
	);
	return {
		tarball,
		manifest,
		signature,
		version,
		channel,
		fileName,
		sha256: sha256(tarball),
	};
}

/** The key as the server's check holds it. */
export const asReleaseKey = (
	key: TestKey,
	scope: KeyScope = "any",
	name = "test",
): ReleaseKey => parsePublicKey(key.pubText, name, scope);

export const hostArch = releaseArchOf(process.arch);
