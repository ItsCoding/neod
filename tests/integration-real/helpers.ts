import { execFile, execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inject } from "vitest";

declare module "vitest" {
	export interface ProvidedContext {
		/** `<package version>-<short sha>`, set by global-setup.ts. */
		releaseVersion: string;
	}
}

export const root = fileURLToPath(new URL("../..", import.meta.url));
/** This checkout's dev target. Set NEO_DEV_TARGET_NAME to run a second instance (see install/dev-target/README.md). */
export const container = process.env.NEO_DEV_TARGET_NAME || "neo-dev-target";
/** Host port of the dev target's sshd on 127.0.0.1. */
export const sshPort = process.env.NEO_DEV_TARGET_SSH_PORT || "2222";
/** Every real-host test file skips on this predicate. */
export const skipRealHost = process.env.NEO_DEV_TARGET !== "1";

/**
 * The restic containers of neo's backups that are still in the target (label dev.neo.backup=1), after waiting up to `waitMs` for the
 * list to be empty. A backup job is done when restic has answered; the container is `--rm` and Docker removes it a moment later,
 * more than a moment on a loaded runner, so a test that looks the instant the job ends sees a container that is on its way out.
 * What comes back is what was left after the wait: a test asserts that it is empty.
 */
export async function resticContainersLeft(waitMs = 60_000): Promise<string[]> {
	const left = () =>
		run(["docker", "ps", "-aq", "--filter", "label=dev.neo.backup=1"])
			.out.split("\n")
			.filter(Boolean);
	const deadline = Date.now() + waitMs;
	let found = left();
	while (found.length > 0 && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 500));
		found = left();
	}
	return found;
}

/**
 * Copies `trpc-ws.mjs` (the tRPC WebSocket of the test clients, which answers the server's keep-alive PING) into folder `dir` of the
 * target: every client script that imports it is copied there, so that it finds it next to itself.
 */
export function copyTrpcWs(dir: string): void {
	execFileSync("docker", [
		"cp",
		join(root, "tests", "integration-real", "trpc-ws.mjs"),
		`${container}:${dir}/trpc-ws.mjs`,
	]);
}

export interface Result {
	status: number;
	out: string;
	err: string;
}

const dockerExec = (args: string[], user?: string): string[] => [
	"exec",
	...(user ? ["-u", user] : []),
	container,
	...args,
];

export function run(
	args: string[],
	user?: string,
	timeoutMs = 240_000,
): Result {
	const dockerArgs = dockerExec(args, user);
	const r = spawnSync("docker", dockerArgs, {
		encoding: "utf8",
		timeout: timeoutMs,
	});
	if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")
		throw new Error(
			`killed after ${timeoutMs} ms: docker ${dockerArgs.join(" ")}`,
		);
	return { status: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/**
 * Like run(), but asynchronous: the event loop of the test process keeps running while the command does. For a call inside a test that
 * hosts something on the event loop (an in-process proxy that a browser goes through), where run() would freeze it.
 */
export function runAsync(
	args: string[],
	user?: string,
	timeoutMs = 240_000,
): Promise<Result> {
	const dockerArgs = dockerExec(args, user);
	return new Promise((resolve, reject) => {
		execFile(
			"docker",
			dockerArgs,
			{ encoding: "utf8", timeout: timeoutMs },
			(error, out, err) => {
				if (error?.killed)
					return reject(
						new Error(
							`killed after ${timeoutMs} ms: docker ${dockerArgs.join(" ")}`,
						),
					);
				const status =
					error === null ? 0 : typeof error.code === "number" ? error.code : -1;
				resolve({ status, out, err });
			},
		);
	});
}

/**
 * Copies the content of a folder of this machine to `remote` inside the target, which must exist. A tar through `docker exec`,
 * not `docker cp`: cp does not see the target's tmpfs mounts, and /tmp is one. A Linux host's temp folder is /tmp; a Mac's is
 * under /var/folders, which is not a mount, so a cp of a temp folder to the same path worked there only.
 */
export function copyDirInto(local: string, remote: string): void {
	const archive = spawnSync("tar", ["-C", local, "-cf", "-", "."], {
		// COPYFILE_DISABLE keeps macOS's tar from adding `._` files
		env: { ...process.env, COPYFILE_DISABLE: "1" },
		maxBuffer: 256 * 1024 * 1024,
	});
	if (archive.status !== 0)
		throw new Error(`tar of ${local} failed: ${archive.stderr}`);
	const unpack = spawnSync(
		"docker",
		["exec", "-i", container, "tar", "-xf", "-", "-C", remote],
		{ input: archive.stdout, encoding: "utf8" },
	);
	if (unpack.status !== 0)
		throw new Error(`unpacking into ${remote} failed: ${unpack.stderr}`);
}

/** A command that must succeed; returns stdout. */
export function ok(args: string[], user?: string): string {
	const r = run(args, user);
	if (r.status !== 0)
		throw new Error(`${args.join(" ")} failed (${r.status}): ${r.err}`);
	return r.out;
}

/** Version of the release built once per run by global-setup.ts. */
export const releaseVersion = (): string => inject("releaseVersion");

/**
 * The arch of the release global-setup.ts builds: `NEO_RELEASE_ARCH=amd64` for a dev target on an amd64 machine, else arm64
 * (what CI runs).
 */
export const releaseArch: "amd64" | "arm64" =
	process.env.NEO_RELEASE_ARCH === "amd64" ? "amd64" : "arm64";

/** Path of the release tarball that global-setup.ts builds. */
export const releaseTarball = (): string =>
	join(
		root,
		"dist-release",
		`neo-${releaseVersion()}-linux-${releaseArch}.tar.gz`,
	);

export const sh = (script: string) => ok(["bash", "-c", script]);
export const sha = (path: string) => sh(`sha256sum ${path}`).split(" ")[0];

/** Runs install.sh of an extracted release (`<dir>/neo/install/install.sh`). */
// The first install on a host also downloads and installs Docker (stage 72): more than the 240 s of an ordinary call.
export const install = (dir: string, ...flags: string[]) => {
	const r = run(
		[
			"bash",
			`${dir}/neo/install/install.sh`,
			"--yes",
			"--allow-tcg",
			"--skip-bridge",
			...flags,
		],
		undefined,
		900_000,
	);
	// The tests report r.err, and install.sh says what failed on stdout (the FAIL lines of verify.sh): put them in the log.
	if (r.status !== 0) {
		const lines = r.out
			.split("\n")
			.filter((l) => /^(FAIL|verify:|error)/.test(l));
		console.error(
			`install.sh exited ${r.status}${lines.length > 0 ? `:\n${lines.join("\n")}` : `; stdout ends:\n${r.out.split("\n").slice(-15).join("\n")}`}`,
		);
	}
	return r;
};

/** Like install(), but `setup` (a shell snippet, e.g. a mount) runs first in a private mount namespace, so the host-wide view is untouched. */
export const installIn = (dir: string, setup: string) =>
	run(
		[
			"unshare",
			"--mount",
			"bash",
			"-c",
			`${setup} && exec bash ${dir}/neo/install/install.sh --yes --allow-tcg --skip-bridge`,
		],
		undefined,
		900_000,
	);

/**
 * Removes the gateway (stage 75 and 76) from the host: units, binary, state, accounts, polkit rule. `removeNeo()` does
 * not, because the uninstaller leaves Caddy running by design.
 */
export function removeGateway() {
	run([
		"bash",
		"-c",
		[
			"systemctl disable --now neo-caddy.service neo-dns-ts.service neo-dns-lan.service 2>/dev/null",
			"systemctl stop ct-port-holder.service 2>/dev/null",
			// cloudflared (stage 77) belongs to the same family: the uninstaller leaves it running, so this removes it
			"systemctl disable --now neo-cloudflared.service 2>/dev/null",
			"rm -rf /etc/systemd/system/neo-cloudflared.service /etc/systemd/system/neo-cloudflared.service.d /etc/systemd/system/neo-cloudflared-x.service /var/lib/neo-cloudflared /var/log/neo-cloudflared /etc/logrotate.d/neo-cloudflared",
			"rm -rf /etc/systemd/system/neo-caddy.service /etc/systemd/system/neo-caddy.service.d /etc/systemd/system/neo-dns-ts.service /etc/systemd/system/neo-dns-lan.service /etc/systemd/system/neo-caddy-x.service",
			"rm -rf /opt/neo/caddy /usr/local/lib/neo-caddy /var/lib/neo-caddy /var/lib/neo-gateway /run/neo-caddy /usr/share/neo/caddy-bootstrap.json /etc/polkit-1/rules.d/51-neo-gateway.rules",
			"systemctl daemon-reload",
			"systemctl try-restart polkit.service",
			"userdel neo-caddy 2>/dev/null",
			"userdel neo-dns 2>/dev/null",
			"userdel neo-cloudflared 2>/dev/null",
			"groupdel neo-cloudflared 2>/dev/null",
			"groupdel neo-caddy 2>/dev/null",
			"groupdel neo-dns 2>/dev/null",
			"true",
		].join("; "),
	]);
}

/** Removes everything an install leaves, so a test starts on a host without neo. */
export function removeNeo() {
	const left = run([
		"bash",
		"-c",
		// The NEO-FLOWS-MARK chain names neo's uid (stage 70, installed by the release): a new install gets another uid after the userdel
		// below, and verify.sh fails on the old rule. The uninstaller removes the chain; this cleanup does not run it.
		// The same goes for the units that hold a socket or a process as neo (neo-flows-*, neo-drop-*): left running they keep the old
		// uid, and after the userdel the new install's verify.sh finds the sockets owned by a uid that no longer is neo. The folders
		// neo made in /run/neo-drop (files/, files-id/) are neo's by uid too: the new neo cannot make the file process's socket in a
		// folder of the old uid. A real host does not meet this: the uninstaller stops these units before the account can go, and
		// /run is empty at every boot.
		// The network flows part (stage 79) goes whole, units and boot files, as the uninstaller takes it: verify.sh judges it by the
		// unit file, and an install with --no-netflows leaves a disabled one as it is, so the next file's verify.sh would fail.
		// One `systemctl disable` per part: it does nothing at all when one of the units it is given does not exist.
		// userdel refuses while a process of neo runs (a `virsh event` that outlived its `docker exec`, say), and the account then
		// stays in its groups, docker among them: the next file's install would take it over and fail its verify.sh. So they are
		// ended first, and what is left is said. Only those userdel counts, the ones with the host's root folder: a container's
		// process can run under the same uid.
		"systemctl disable --now neo-flows-marks.service 2>/dev/null; /usr/local/lib/neo/flows/neo-flows-marks.sh remove 2>/dev/null; systemctl disable --now neo.service; systemctl disable --now neo-flows-ct.socket neo-flows-ctdump.socket neo-flows-pcap.socket 2>/dev/null; systemctl disable --now neo-drop-public.socket neo-drop-public.service neo-drop-files.service 2>/dev/null; systemctl disable --now neo-signin-public.socket neo-signin-public.service 2>/dev/null; systemctl disable --now neo-memory.socket 2>/dev/null; systemctl stop neo-memory.service 2>/dev/null; rm -rf /etc/systemd/system/neo-memory.*;systemctl stop 'neo-flows-ct@*.service' 'neo-flows-ctdump@*.service' 'neo-flows-pcap@*.service' 2>/dev/null; rm -rf /run/neo-flows /run/neo-drop-public.sock /run/neo-drop/* /run/neo-signin-public.sock /run/neo-signin/*; rm -rf /etc/systemd/system/neo-flows-* /usr/local/lib/neo/flows /etc/modules-load.d/neo-flows.conf /etc/sysctl.d/61-neo-flows.conf; rm -rf /opt/neo /etc/neo /var/lib/neo /etc/systemd/system/neo.service /etc/systemd/system/neo.service.d /usr/local/bin/neo /usr/share/neo /root/neo-recovery-code.txt; systemctl daemon-reload; for p in $(pgrep -u neo 2>/dev/null); do [ /proc/$p/root -ef / ] && kill -KILL $p; done; sleep 1; userdel neo; getent group neo && groupdel neo; if getent passwd neo >/dev/null; then echo 'the account neo is still there:' >&2; pgrep -a -u neo >&2; exit 1; fi; true",
	]);
	if (left.status !== 0) console.error(left.err);
}
