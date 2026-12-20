import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { container, ok, releaseTarball, root, run, sh } from "./helpers.js";

// Shared by the Docker install tests (docker-stage.test.ts, firewall.test.ts): putting this run's release into the dev
// target, running its installer with the long timeout the first Docker download needs, and taking Docker away again.

/** Copies the release of this run into `remote` (inside the target) and returns the path of its install/ directory. */
export function stageRelease(remote: string): string {
	const work = mkdtempSync(join(tmpdir(), "neo-docker-rel-"));
	try {
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		ok(["rm", "-rf", remote]);
		ok(["mkdir", "-p", remote]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/`]);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
	return `${remote}/neo/install`;
}

/** install.sh with the flags every real test uses (`--yes --allow-tcg --skip-bridge`); `env` are `NAME=value` words for `env`. */
export function installWith(
	scripts: string,
	flags: string[] = [],
	env: string[] = [],
) {
	return run(
		[
			...(env.length > 0 ? ["env", ...env] : []),
			"bash",
			`${scripts}/install.sh`,
			"--yes",
			"--allow-tcg",
			"--skip-bridge",
			...flags,
		],
		undefined,
		900_000,
	);
}

/**
 * A host that never had Docker: the packages, the repository and its key, the daemon settings, neo's firewall unit and
 * the iptables state of the target's network namespace are gone. The inner Docker's data directory is emptied (it is an
 * anonymous volume of the target, see install/dev-target/up.sh). Only for the dev target.
 */
export function purgeDocker() {
	sh(
		[
			"systemctl disable --now neo-docker-firewall.service docker.service docker.socket containerd.service >/dev/null 2>&1",
			"apt-get purge -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin docker-ce-rootless-extras >/dev/null 2>&1",
			"rm -rf /etc/apt/sources.list.d/docker.sources /etc/apt/keyrings/docker.asc /etc/docker /usr/local/lib/neo/docker /etc/systemd/system/neo-docker-firewall.service /etc/systemd/system/neo.service.d /srv/stacks",
			"find /var/lib/docker /var/lib/containerd -mindepth 1 -maxdepth 1 -exec rm -rf {} +",
			"systemctl daemon-reload",
			"iptables -F; iptables -t nat -F; iptables -X; iptables -t nat -X; iptables -P FORWARD ACCEPT",
			"ip6tables -F; ip6tables -X; ip6tables -P FORWARD ACCEPT",
			"true",
		].join("; "),
	);
}

/** Loads the pinned test images (install/dev-target/images.lock) into the Docker of the target; a no-op when they are there. */
export function seedImages(): string {
	return execFileSync(
		"bash",
		[join(root, "install/dev-target/seed-images.sh"), container],
		{ encoding: "utf8", timeout: 1_800_000 },
	);
}

/** True when Docker runs and neo's installer has set it up (the firewall unit is active). */
export function dockerIsInstalled(): boolean {
	return (
		run(["systemctl", "is-active", "--quiet", "docker.service"]).status === 0 &&
		run(["systemctl", "is-active", "--quiet", "neo-docker-firewall.service"])
			.status === 0
	);
}
