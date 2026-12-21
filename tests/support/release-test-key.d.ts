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
/** True when `minisign -v` on PATH answers 2.x (older ones cannot read SLH-DSA keys). */
export declare function minisign2Available(): boolean;
/**
 * Makes a throwaway key. `via` defaults to minisign 2.0.x when it is on PATH, else `node:crypto`; pass it to force one.
 */
export declare function makeReleaseTestKey(via?: "minisign" | "node"): ReleaseTestKey;
//# sourceMappingURL=release-test-key.d.ts.map