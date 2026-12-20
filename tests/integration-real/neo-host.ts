import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	container,
	install,
	ok,
	releaseTarball,
	removeNeo,
	run,
	sh,
} from "./helpers.js";
import { Api, setEnv } from "./vm-api.js";
import { removeContractLeftovers } from "./vm-host.js";

// A running neo.service on the dev target with the owner set up, for the real-host tests that go through the HTTP API:
// the release is unpacked and installed, the owner signs in, `NEO_FEATURES` is set and neo restarted.

export const PASSWORD = "an owner password for the test";

export interface NeoHost {
	api: Api;
	/** The unpacked release inside the container (`<remote>/a/neo/install/...`). */
	remote: string;
	work: string;
}

/** Installs the arm64 release and signs the owner in. `features` replaces `NEO_FEATURES`. */
export async function installNeo(
	remote: string,
	features: string[],
): Promise<NeoHost> {
	const work = mkdtempSync(join(tmpdir(), "neo-real-"));
	execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
	removeNeo();
	ok(["mkdir", "-p", `${remote}/a`]);
	execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
	const r = install(`${remote}/a`);
	if (r.status !== 0)
		throw new Error(`install.sh failed (${r.status}): ${r.err}\n${r.out}`);
	const api = new Api();
	api.signIn(r.out, PASSWORD);
	setEnv("NEO_FEATURES", features.join(","));
	sh("systemctl restart neo.service");
	await api.waitHealthy();
	removeContractLeftovers();
	return { api, remote, work };
}

/** Uninstalls neo and removes what the tests left (libvirt and its pools stay, as the installer leaves them). */
export function removeNeoHost(host: Pick<NeoHost, "remote" | "work">): void {
	run([
		"bash",
		`${host.remote}/a/neo/install/uninstall.sh`,
		"--purge-data",
		"--yes",
	]);
	removeNeo();
	run(["rm", "-rf", host.remote, "/etc/polkit-1/rules.d/50-neo-jobs.rules"]);
	run(["systemctl", "restart", "polkit.service"]);
	rmSync(host.work, { recursive: true, force: true });
}
