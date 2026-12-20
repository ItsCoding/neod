import type { AptPackage, VulnImageCheck } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { type FixContext, fixedVersions, fixState } from "./fix.js";

const pkg = (
	name: string,
	to: string,
	over: Partial<AptPackage> = {},
): AptPackage => ({
	name,
	from: "1.0",
	to,
	origin: "Debian-Security:13/stable-security",
	security: true,
	sizeBytes: 1,
	restarts: null,
	...over,
});
const finding = (over: Record<string, unknown> = {}) => ({
	pkg: "openssl",
	fixed: "3.0.2-1" as string | null,
	status: "fixed" as const,
	cve: "CVE-2026-0001",
	...over,
});
const ctx = (over: Partial<FixContext> = {}): FixContext => ({
	aptCandidates: null,
	imageUpdate: null,
	imageCheck: null,
	...over,
});

describe("host and VM (spec 6.5, rows 1 to 3)", () => {
	const host = { kind: "host" as const };

	test("the fixed version is at most the candidate: included in the waiting updates", () => {
		const waiting = [
			pkg("openssl", "3.0.2-1"),
			pkg("curl", "8.0"),
			pkg("bash", "5.3"),
		];
		expect(fixState(host, finding(), ctx({ aptCandidates: waiting }))).toEqual({
			kind: "apt-waiting",
			fixedIn: "3.0.2-1",
			candidate: "3.0.2-1",
			waiting: 3,
			restarts: null,
		});
	});

	test("a candidate newer than the fixed version counts too", () => {
		const s = fixState(
			host,
			finding({ fixed: "3.0.2-1" }),
			ctx({ aptCandidates: [pkg("openssl", "3.0.2-1+deb13u1")] }),
		);
		expect(s).toMatchObject({
			kind: "apt-waiting",
			candidate: "3.0.2-1+deb13u1",
		});
	});

	test("an epoch and the tilde are compared the Debian way", () => {
		expect(
			fixState(
				host,
				finding({ fixed: "1:2.0-1" }),
				ctx({ aptCandidates: [pkg("openssl", "2.0-1")] }),
			),
		).toMatchObject({ kind: "upstream-only" });
		expect(
			fixState(
				host,
				finding({ fixed: "2.0~rc1-1" }),
				ctx({ aptCandidates: [pkg("openssl", "2.0-1")] }),
			),
		).toMatchObject({ kind: "apt-waiting" });
		expect(
			fixState(
				host,
				finding({ fixed: "2.0-1" }),
				ctx({ aptCandidates: [pkg("openssl", "2.0~rc1-1")] }),
			),
		).toMatchObject({ kind: "upstream-only" });
	});

	test("the candidate is lower than the fixed version: fixed upstream, not yet in Debian", () => {
		expect(
			fixState(
				host,
				finding({ fixed: "3.0.5-1" }),
				ctx({ aptCandidates: [pkg("openssl", "3.0.2-1")] }),
			),
		).toEqual({ kind: "upstream-only", fixedIn: "3.0.5-1" });
	});

	test("no candidate for that package, or no waiting updates at all: not yet in Debian", () => {
		expect(
			fixState(host, finding(), ctx({ aptCandidates: [pkg("curl", "9")] })),
		).toEqual({
			kind: "upstream-only",
			fixedIn: "3.0.2-1",
		});
		expect(fixState(host, finding(), ctx({ aptCandidates: [] }))).toMatchObject(
			{ kind: "upstream-only" },
		);
		expect(
			fixState(host, finding(), ctx({ aptCandidates: null })),
		).toMatchObject({ kind: "upstream-only" });
	});

	test("several fixed versions: any branch the candidate has reached will do", () => {
		const f = finding({ fixed: "2.0.1, 3.0.2-1" });
		expect(
			fixState(host, f, ctx({ aptCandidates: [pkg("openssl", "3.0.2-1")] })),
		).toMatchObject({
			kind: "apt-waiting",
			fixedIn: "3.0.2-1",
		});
		expect(
			fixState(host, f, ctx({ aptCandidates: [pkg("openssl", "1.9")] })),
		).toEqual({
			kind: "upstream-only",
			fixedIn: "2.0.1, 3.0.2-1",
		});
	});

	test("a fix in another release branch does not count: only the branch of the installed version", () => {
		const f = finding({ fixed: "1.2.3, 2.0.1", installed: "2.0.0" });
		// the 2.x branch needs 2.0.1; 1.2.3 is below the installed version
		expect(
			fixState(host, f, ctx({ aptCandidates: [pkg("openssl", "2.0.0")] })),
		).toEqual({ kind: "upstream-only", fixedIn: "1.2.3, 2.0.1" });
		expect(
			fixState(host, f, ctx({ aptCandidates: [pkg("openssl", "2.0.1")] })),
		).toMatchObject({ kind: "apt-waiting", fixedIn: "2.0.1" });
		// installed in the 1.x branch: its own fix is 1.2.3
		expect(
			fixState(
				host,
				finding({ fixed: "1.2.3, 2.0.1", installed: "1.2.0" }),
				ctx({ aptCandidates: [pkg("openssl", "1.2.3")] }),
			),
		).toMatchObject({ kind: "apt-waiting", fixedIn: "1.2.3" });
	});

	test("a package that restarts workloads is passed on", () => {
		const s = fixState(
			host,
			finding(),
			ctx({
				aptCandidates: [
					pkg("openssl", "3.0.2-1", {
						restarts: "restarts sshd and every TLS service",
					}),
				],
			}),
		);
		expect(s).toMatchObject({
			kind: "apt-waiting",
			restarts: "restarts sshd and every TLS service",
		});
	});

	test.each([
		["affected"],
		["will_not_fix"],
		["fix_deferred"],
		["end_of_life"],
	] as const)(
		"no fixed version, status %s: no fix yet, with the status",
		(status) => {
			for (const fixed of [null, "", "  "]) {
				expect(
					fixState(
						host,
						finding({ fixed, status }),
						ctx({ aptCandidates: [pkg("openssl", "9")] }),
					),
				).toEqual({
					kind: "none",
					status,
				});
			}
		},
	);

	test("a VM works the same way", () => {
		expect(
			fixState(
				{ kind: "vm" },
				finding(),
				ctx({ aptCandidates: [pkg("openssl", "3.0.3")] }),
			),
		).toMatchObject({ kind: "apt-waiting", waiting: 1 });
	});
});

describe("image (spec 6.5, rows 4 to 7)", () => {
	const image = { kind: "image" as const };
	const REMOTE = `sha256:${"a".repeat(64)}`;
	const LOCAL = "sha256:local";
	const waiting = { available: true, remoteDigest: REMOTE };
	const check = (over: Partial<VulnImageCheck> = {}): VulnImageCheck => ({
		remoteDigest: REMOTE,
		localDigest: LOCAL,
		checkedAt: 99,
		fixes: ["CVE-2026-0001"],
		stillAffected: ["CVE-2026-0002"],
		...over,
	});

	test("an update waits and was not checked: Check new image", () => {
		expect(fixState(image, finding(), ctx({ imageUpdate: waiting }))).toEqual({
			kind: "image-unchecked",
			remoteDigest: REMOTE,
		});
	});

	test("checked and the id is among the fixes: the new image fixes it", () => {
		expect(
			fixState(
				image,
				finding(),
				ctx({ imageUpdate: waiting, imageCheck: check(), localImageId: LOCAL }),
			),
		).toEqual({ kind: "image-fixed", remoteDigest: REMOTE, checkedAt: 99 });
	});

	test("checked and the id is still there: still affected", () => {
		expect(
			fixState(
				image,
				finding({ cve: "CVE-2026-0002" }),
				ctx({ imageUpdate: waiting, imageCheck: check(), localImageId: LOCAL }),
			),
		).toEqual({ kind: "image-still", remoteDigest: REMOTE, checkedAt: 99 });
	});

	test("an id the check did not know (found by a later scan) is unchecked, not guessed", () => {
		expect(
			fixState(
				image,
				finding({ cve: "CVE-2026-0003" }),
				ctx({ imageUpdate: waiting, imageCheck: check(), localImageId: LOCAL }),
			),
		).toMatchObject({ kind: "image-unchecked" });
	});

	test("no update waiting: no newer image yet, whatever an old check says", () => {
		expect(
			fixState(
				image,
				finding(),
				ctx({ imageUpdate: { available: false, remoteDigest: REMOTE } }),
			),
		).toEqual({
			kind: "image-none",
		});
		expect(fixState(image, finding(), ctx({ imageUpdate: null }))).toEqual({
			kind: "image-none",
		});
		expect(
			fixState(
				image,
				finding(),
				ctx({ imageUpdate: { available: true, remoteDigest: null } }),
			),
		).toEqual({
			kind: "image-none",
		});
		expect(
			fixState(
				image,
				finding(),
				ctx({ imageUpdate: null, imageCheck: check() }),
			),
		).toEqual({
			kind: "image-none",
		});
	});

	test("a check of an older remote digest does not count for the one waiting now", () => {
		expect(
			fixState(
				image,
				finding(),
				ctx({
					imageUpdate: waiting,
					imageCheck: check({ remoteDigest: `sha256:${"b".repeat(64)}` }),
				}),
			),
		).toMatchObject({ kind: "image-unchecked" });
	});

	test("a check made against another local image does not count", () => {
		expect(
			fixState(
				image,
				finding(),
				ctx({
					imageUpdate: waiting,
					imageCheck: check({ localDigest: "sha256:other" }),
					localImageId: LOCAL,
				}),
			),
		).toMatchObject({ kind: "image-unchecked" });
		// when either side is unknown the check is taken
		expect(
			fixState(
				image,
				finding(),
				ctx({
					imageUpdate: waiting,
					imageCheck: check({ localDigest: null }),
					localImageId: LOCAL,
				}),
			),
		).toMatchObject({ kind: "image-fixed" });
		expect(
			fixState(
				image,
				finding(),
				ctx({ imageUpdate: waiting, imageCheck: check(), localImageId: null }),
			),
		).toMatchObject({ kind: "image-fixed" });
	});

	test("an image that needs a login cannot be checked before it is pulled", () => {
		expect(
			fixState(
				image,
				finding(),
				ctx({ imageUpdate: waiting, needsLogin: true }),
			),
		).toEqual({
			kind: "image-private",
		});
	});

	test("the apt candidates are not used for an image", () => {
		expect(
			fixState(
				image,
				finding(),
				ctx({ aptCandidates: [pkg("openssl", "9")], imageUpdate: null }),
			),
		).toEqual({ kind: "image-none" });
	});
});

describe("fixedVersions", () => {
	test.each([
		["1.2.3", ["1.2.3"]],
		["1.2.3, 2.0.1", ["1.2.3", "2.0.1"]],
		[" 1 ,, 2 ", ["1", "2"]],
		["", []],
	])("%j", (text, expected) => {
		expect(fixedVersions(text)).toEqual(expected);
	});
});
