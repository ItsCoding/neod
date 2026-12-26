import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestProject } from "vitest/node";

const root = fileURLToPath(new URL("../..", import.meta.url));

const MIN_GUEST_FREE_KB = 10 * 1024 * 1024;

/**
 * Free space for the VM images inside the dev target (pnpm test:real runs install/dev-target/up.sh first, whose
 * preflight covers the Docker VM disk). Warns below 10 GiB; NEO_STRICT_DISK=1 turns the warning into a failure.
 */
function checkGuestDisk() {
	const container = process.env.NEO_DEV_TARGET_NAME || "neo-dev-target";
	let out: string;
	try {
		out = execFileSync(
			"docker",
			["exec", container, "df", "-Pk", "/var/lib/libvirt/images"],
			{ encoding: "utf8", timeout: 20_000 },
		);
	} catch {
		// No container yet (a file that does not need one) or no libvirt directory: nothing to measure.
		return;
	}
	const availKb = Number(out.trim().split("\n").at(-1)?.split(/\s+/)[3]);
	if (!Number.isFinite(availKb) || availKb >= MIN_GUEST_FREE_KB) return;
	const message = `${container}: only ${(availKb / 1024 / 1024).toFixed(1)} GiB free in /var/lib/libvirt/images (10 GiB wanted). Run pnpm dev-target:prune or recreate the container.`;
	if (process.env.NEO_STRICT_DISK === "1") throw new Error(message);
	console.warn(message);
}

const MIN_DOCKER_FREE_KB = 4 * 1024 * 1024;

/**
 * Free space of the Docker inside the dev target (its data root is an anonymous volume of the container, see up.sh).
 * Warns below 4 GiB; NEO_STRICT_DISK=1 turns the warning into a failure. A target that has no Docker yet is fine.
 */
function checkInnerDockerDisk() {
	const container = process.env.NEO_DEV_TARGET_NAME || "neo-dev-target";
	let out: string;
	try {
		out = execFileSync(
			"docker",
			["exec", container, "df", "-Pk", "/var/lib/docker"],
			{ encoding: "utf8", timeout: 20_000 },
		);
	} catch {
		return;
	}
	const availKb = Number(out.trim().split("\n").at(-1)?.split(/\s+/)[3]);
	if (!Number.isFinite(availKb) || availKb >= MIN_DOCKER_FREE_KB) return;
	const message = `${container}: only ${(availKb / 1024 / 1024).toFixed(1)} GiB free in /var/lib/docker (4 GiB wanted). Run pnpm dev-target:down and pnpm dev-target:up to start with an empty data root.`;
	if (process.env.NEO_STRICT_DISK === "1") throw new Error(message);
	console.warn(message);
}

/**
 * The tarballs of dist-release/ for `arch` built from `sha` (a local build: `neo-X.Y.Z-local.<UTC time>.g<sha>[.dirty]`,
 * install/release/version.sh), newest first. The time is the build's own, so the version cannot be predicted; it is read from the
 * file name. `dirty` selects builds of a tree with changes or without. With `NEO_RELEASE_VERSION` the build has that version and
 * only its tarball counts.
 */
function builtFor(arch: string, sha: string, dirty: boolean): string[] {
	const dir = join(root, "dist-release");
	if (!existsSync(dir)) return [];
	const given = process.env.NEO_RELEASE_VERSION;
	const version = given
		? given.replace(/[.+]/g, "\\$&")
		: `\\d+\\.\\d+\\.\\d+-local\\.\\d{14}\\.g${sha}${dirty ? "\\.dirty" : ""}`;
	const name = new RegExp(`^neo-${version}-linux-${arch}\\.tar\\.gz$`);
	return readdirSync(dir)
		.filter((file) => name.test(file))
		.sort()
		.reverse();
}

const versionOf = (arch: string, tarball: string): string =>
	tarball.slice("neo-".length, -`-linux-${arch}.tar.gz`.length);

// Runs once per vitest run, for every file of the integration-real project.
// Builds the release once (install/release/build.sh) when NEO_DEV_TARGET=1, arm64 unless NEO_RELEASE_ARCH=amd64 (an amd64
// machine). The release's version is NEO_RELEASE_VERSION when given, else the one the build made (a local version with the
// build's time), read from the tarball's name afterwards.
// NEO_REUSE_RELEASE=1 skips the build when dist-release/ already has a tarball for HEAD (same tree state: with or without changes).
export default function setup(project: TestProject) {
	const head = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], {
		cwd: root,
		encoding: "utf8",
	}).trim();
	// Same rule as install/release/build.sh: a working tree with changes gets a .dirty suffix.
	const dirty =
		execFileSync("git", ["status", "--porcelain"], {
			cwd: root,
			encoding: "utf8",
		}).trim() !== "";

	if (process.env.NEO_DEV_TARGET !== "1") {
		project.provide("releaseVersion", "0.0.0-not-built");
		return;
	}
	checkGuestDisk();
	checkInnerDockerDisk();
	const arch = process.env.NEO_RELEASE_ARCH === "amd64" ? "amd64" : "arm64";
	let built = builtFor(arch, head, dirty)[0];
	if (!(process.env.NEO_REUSE_RELEASE === "1" && built)) {
		const before = new Set(builtFor(arch, head, dirty));
		execFileSync("bash", ["install/release/build.sh"], {
			cwd: root,
			env: { ...process.env, NEO_RELEASE_ARCH: arch },
			stdio: "inherit",
		});
		// The build prunes old tarballs but the new one is the newest of its sha.
		built = builtFor(arch, head, dirty).find((file) => !before.has(file));
		if (!built) built = builtFor(arch, head, dirty)[0];
	}
	if (!built)
		throw new Error(`install/release/build.sh left no ${arch} tarball`);
	project.provide("releaseVersion", versionOf(arch, built));
}
