// The one check of a signed release that every caller makes (the root helper, the feed, the manual upload): signature, then the
// manifest's strict shape, then the trusted comment against the manifest's own fields, then the key's scope. A caller cannot
// forget one of the steps, which is what `verifySigned` alone would allow (review of M6, minor 5).
import { NEO_RELEASE, NeoReleaseManifest, releaseComment } from "@neo/shared";
import {
	checkComment,
	checkScope,
	type ReleaseKey,
	SignatureError,
	verifySigned,
} from "./signature.js";

/** The signature held but the manifest it signs is not a manifest this version of neod accepts. Never echoes input. */
export class ManifestError extends Error {
	constructor() {
		super("The manifest is not in the expected form.");
		this.name = "ManifestError";
	}
}

export interface VerifiedRelease {
	manifest: NeoReleaseManifest;
	key: ReleaseKey;
}

/**
 * Throws `SignatureError` (reasons `malformed`, `unknown-key`, `invalid`, `comment`, `scope`) or `ManifestError`. Only after it
 * returns may the manifest's contents be used for anything. `keys` carry their scope from the folder they were loaded from; a
 * key of scope `nightly` is refused for every channel but `nightly`.
 */
export function verifyRelease(
	manifestBytes: Uint8Array,
	signatureText: string | Uint8Array,
	keys: readonly ReleaseKey[],
): VerifiedRelease {
	if (manifestBytes.length > NEO_RELEASE.MANIFEST_MAX_BYTES)
		throw new ManifestError();
	const { key, trustedComment } = verifySigned(
		manifestBytes,
		signatureText,
		keys,
	);
	let json: unknown;
	try {
		json = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes),
		);
	} catch {
		throw new ManifestError();
	}
	const parsed = NeoReleaseManifest.safeParse(json);
	if (!parsed.success) throw new ManifestError();
	// What the signature vouches for must be what the manifest says: channel, version, arch and file, byte for byte.
	checkComment(trustedComment, releaseComment(parsed.data));
	checkScope(key, parsed.data.channel);
	return { manifest: parsed.data, key };
}

/** A plain sentence for an error of `verifyRelease`; anything else is not ours and gets no text. */
export function releaseCheckMessage(error: unknown): string | null {
	if (error instanceof SignatureError || error instanceof ManifestError)
		return error.message;
	return null;
}
