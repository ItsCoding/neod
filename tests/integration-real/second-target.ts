import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { container, root } from "./helpers.js";

// A second dev-target container next to the main one (the plan allows two at once): a stand-in for "another machine
// on the LAN" (the URL download) and for "a VM" (the terminal enrolment). Same image, own name, own sshd port.

export const SECOND_NAME = "neo-dev-vm";
export const SECOND_SSH_PORT = "2247";
const STATE = join(root, "install", "dev-target", ".state");

const env = () => ({
	...process.env,
	NEO_DEV_TARGET_NAME: SECOND_NAME,
	NEO_DEV_TARGET_SSH_PORT: SECOND_SSH_PORT,
});

/** Starts the second container (idempotent) and waits until its systemd is up. */
export function startSecond(): void {
	execFileSync("bash", [join(root, "install/dev-target/up.sh")], {
		env: env(),
		stdio: "inherit",
		timeout: 600_000,
	});
}

/** Removes the second container. */
export function stopSecond(): void {
	spawnSync("bash", [join(root, "install/dev-target/down.sh")], {
		env: env(),
		stdio: "inherit",
		timeout: 120_000,
	});
}

export interface Result {
	status: number;
	out: string;
	err: string;
}

/** A command in the second container (root, or `user`). */
export function runSecond(
	args: string[],
	opts: { user?: string; input?: string; timeoutMs?: number } = {},
): Result {
	const r = spawnSync(
		"docker",
		[
			"exec",
			"-i",
			...(opts.user ? ["-u", opts.user] : []),
			SECOND_NAME,
			...args,
		],
		{
			encoding: "utf8",
			input: opts.input ?? "",
			timeout: opts.timeoutMs ?? 120_000,
		},
	);
	return { status: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** The IPv4 address of a container on the default Docker bridge. */
export function addressOf(name: string): string {
	return execFileSync(
		"docker",
		[
			"inspect",
			"--format",
			"{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
			name,
		],
		{ encoding: "utf8" },
	).trim();
}

/** The release's own Node, copied from the main container into the second one (it has none of its own). */
export function copyNodeToSecond(): void {
	mkdirSync(STATE, { recursive: true });
	const local = join(STATE, "node-linux");
	if (!existsSync(local))
		execFileSync("docker", [
			"cp",
			"-L",
			`${container}:/opt/neo/node/bin/node`,
			local,
		]);
	execFileSync("docker", ["cp", local, `${SECOND_NAME}:/usr/local/bin/node`]);
	runSecond(["chmod", "755", "/usr/local/bin/node"]);
}
