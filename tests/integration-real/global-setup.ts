import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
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

// Runs once per vitest run, for every file of the integration-real project.
// Builds the arm64 release once (install/release/build.sh) when NEO_DEV_TARGET=1.
// NEO_REUSE_RELEASE=1 skips the build when dist-release/ already has the tarball for HEAD.
export default function setup(project: TestProject) {
	const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
		version: string;
	};
	const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
		cwd: root,
		encoding: "utf8",
	}).trim();
	// Same rule as install/release/build.sh: a working tree with changes gets a -dirty suffix.
	const dirty =
		execFileSync("git", ["status", "--porcelain"], {
			cwd: root,
			encoding: "utf8",
		}).trim() !== "";
	const version = `${pkg.version}-${head}${dirty ? "-dirty" : ""}`;
	project.provide("releaseVersion", version);

	if (process.env.NEO_DEV_TARGET !== "1") return;
	checkGuestDisk();
	checkInnerDockerDisk();
	const tarball = join(
		root,
		"dist-release",
		`neo-${version}-linux-arm64.tar.gz`,
	);
	if (process.env.NEO_REUSE_RELEASE === "1" && existsSync(tarball)) return;
	execFileSync("bash", ["install/release/build.sh"], {
		cwd: root,
		env: { ...process.env, NEO_RELEASE_ARCH: "arm64" },
		stdio: "inherit",
	});
}
