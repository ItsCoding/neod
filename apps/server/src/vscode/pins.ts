import { NeoError } from "@neo/shared";

/**
 * The code-server release neo installs on a machine (Coder, MIT, https://github.com/coder/code-server). One entry per CPU
 * architecture, each with the exact file it may download and the SHA-256 the file must have. neo never runs an install
 * script from the internet: the machine downloads this one tarball, checks the hash, unpacks it into the user's home.
 *
 * To bump the version (docs/superpowers/specs/vscode-as-built.md, "Bumping the pin"):
 *   1. pick a release that has been out for a while, read its notes;
 *   2. `gh api repos/coder/code-server/releases/tags/v<version> --jq '.assets[] | select(.name | test("linux-(amd64|arm64).tar.gz$")) | [.name, .size, .digest] | @tsv'`;
 *   3. download both files yourself and compare `shasum -a 256` with the digests (they must agree);
 *   4. change the version and the three values of each architecture below; `pins.test.ts` checks the shape;
 *   5. a machine installs the new version next to the old one the next time somebody starts VS Code there.
 */
export const CODE_SERVER_VERSION = "4.144.0";

export interface CodeServerPin {
	url: string;
	/** Lower-case hex SHA-256 of the tarball. */
	sha256: string;
	/** Bytes of the tarball (the install checks it before it hashes). */
	size: number;
}

const release = (arch: "amd64" | "arm64") =>
	`https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server-${CODE_SERVER_VERSION}-linux-${arch}.tar.gz`;

export const CODE_SERVER_PINS: Readonly<
	Record<"amd64" | "arm64", CodeServerPin>
> = {
	amd64: {
		url: release("amd64"),
		sha256: "710f749c40a0f3d0ab3be09c0de65314e5c2907cc50646f5fbc0f24c0e8fba2d",
		size: 231_422_956,
	},
	arm64: {
		url: release("arm64"),
		sha256: "4404c784f541bd56a2a8d6e2a9474ed0b4e37bc8502aa3a247898ca933434482",
		size: 228_563_338,
	},
};

/** The release URLs are exactly this prefix: the script is only ever given a pinned URL, and this is checked again. */
export const PINNED_URL_PREFIX =
	"https://github.com/coder/code-server/releases/download/";

/** What neod says of a saved server it has no release for (the server's own words for its system are left out). */
export const SERVER_PLATFORMS_MESSAGE =
	"VS Code server runs on Linux on x86_64 or arm64 only";

/**
 * The pin for what `uname -s` and `uname -m` said on the machine. Only 64-bit Linux on x86_64 and arm64 has a release
 * neo trusts; anything else is refused with a sentence, never guessed.
 */
export function pinFor(
	os: string,
	machine: string,
	pins: Readonly<Record<"amd64" | "arm64", CodeServerPin>> = CODE_SERVER_PINS,
): CodeServerPin & { arch: "amd64" | "arm64" } {
	if (os !== "Linux")
		throw new NeoError(
			"UNAVAILABLE",
			`VS Code server runs on Linux machines only (this one says ${os.slice(0, 40) || "nothing"})`,
		);
	const arch =
		machine === "x86_64" || machine === "amd64"
			? "amd64"
			: machine === "aarch64" || machine === "arm64"
				? "arm64"
				: null;
	if (!arch)
		throw new NeoError(
			"UNAVAILABLE",
			`VS Code server has no build for this machine's CPU (${machine.slice(0, 40) || "unknown"}); x86_64 and arm64 are supported`,
		);
	const pin = pins[arch];
	if (
		!pin.url.startsWith(PINNED_URL_PREFIX) ||
		!/^[0-9a-f]{64}$/.test(pin.sha256)
	)
		throw new NeoError(
			"INVALID",
			"The pinned VS Code server entry is not valid",
		);
	return { ...pin, arch };
}
