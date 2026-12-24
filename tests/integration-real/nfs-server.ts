import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// An NFS server for the real-host tests (4.2a). It runs in a second dev-target container (`NEO_NFS_SERVER_NAME`, port
// `NEO_NFS_SERVER_SSH_PORT`; the plan names neo-dev-c2, M5 ran with neo-dev-c4), as the kernel server `nfs-kernel-server`
// exporting a tmpfs, so it needs the Docker kernel to have nfsd. `nfsAvailable()` says what this run can do and why not;
// every NFS real test (also phase 3's) skips with that reason instead of failing on a kernel without NFS.
// The "ganesha" flavour of the plan (a userspace server for kernels without nfsd) is not built: the Docker Desktop
// kernel of the dev machines has nfsd and the NFS client, so there was nothing to fall back from.

const root = fileURLToPath(new URL("../..", import.meta.url));

export interface NfsAvailability {
	client: boolean;
	server: "kernel" | "ganesha" | null;
	reason: string | null;
}

/** The container the tests mount from (the NFS client). */
const clientName = () => process.env.NEO_DEV_TARGET_NAME || "neo-dev-target";
export const nfsServerName = () =>
	process.env.NEO_NFS_SERVER_NAME || "neo-dev-c2";
const serverPort = () => process.env.NEO_NFS_SERVER_SSH_PORT || "2252";

/** The folder on the server that is exported, and the sub folders and files the tests seed. */
export const NFS_EXPORT = "/srv/nfs/neo";

let cached: NfsAvailability | undefined;

const docker = (args: string[], timeoutMs = 120_000) =>
	spawnSync("docker", args, { encoding: "utf8", timeout: timeoutMs });

/** Whether the kernel of the Docker VM has the NFS client and the NFS server. Cached for the run. */
export function nfsAvailable(): NfsAvailability {
	if (cached) return cached;
	const fs = docker(["exec", clientName(), "cat", "/proc/filesystems"], 30_000);
	if (fs.status !== 0) {
		cached = {
			client: false,
			server: null,
			reason: `cannot read /proc/filesystems in ${clientName()}`,
		};
		return cached;
	}
	const types = new Set(
		fs.stdout.split("\n").map((l) => l.trim().split(/\s+/).at(-1)),
	);
	const client = types.has("nfs");
	const kernelServer = types.has("nfsd");
	cached = {
		client,
		server: kernelServer ? "kernel" : null,
		reason:
			client && kernelServer
				? null
				: `the Docker kernel has no ${[client ? "" : "NFS client", kernelServer ? "" : "NFS server (nfsd)"].filter(Boolean).join(" and ")}`,
	};
	return cached;
}

/**
 * Why the NFS cases are skipped, or null when they run. With `required` (CI sets `NEO_REQUIRE_NFS=1`) a missing NFS server or
 * client is an error instead: about a dozen suites depend on it, and a runner kernel that lost nfsd must turn the job red, not
 * turn every one of them into a silent skip.
 */
export function nfsSkipReasonFor(
	a: NfsAvailability,
	required: boolean,
): string | null {
	if (a.client && a.server) return null;
	if (required)
		throw new Error(
			`NEO_REQUIRE_NFS is set but this run cannot do NFS: ${a.reason ?? "no NFS"}. The NFS tests must not skip here.`,
		);
	return a.reason;
}

export const nfsSkipReason = (): string | null =>
	nfsSkipReasonFor(nfsAvailable(), process.env.NEO_REQUIRE_NFS === "1");

/** Runs a command inside the server container. */
export function onServer(args: string[], timeoutMs = 120_000) {
	return docker(["exec", nfsServerName(), ...args], timeoutMs);
}

const mustOnServer = (args: string[], timeoutMs?: number) => {
	const r = onServer(args, timeoutMs);
	if (r.status !== 0)
		throw new Error(
			`${nfsServerName()}: ${args.join(" ")} failed (${r.status}): ${r.stderr}${r.stdout}`,
		);
	return r.stdout;
};

/** The server container's address on the Docker bridge, which the client container can reach. */
export function nfsServerAddress(): string {
	const out = mustOnServer(["hostname", "-I"], 30_000).trim().split(/\s+/)[0];
	if (!out) throw new Error("the NFS server container has no address");
	return out;
}

export interface NfsServerOptions {
	/** Export options after the fixed `rw,sync,no_subtree_check,fsid=1`. Default: map every user to root, as a squashing NAS does to its one NAS user. */
	squash?: string;
}

/** `up.sh` of the server container. A failed start shows its last lines and is tried once more, from no container. */
export function startServerContainer(
	up: () => { status: number | null; output: string },
	remove: () => void,
	log: (text: string) => void = console.warn,
): void {
	for (let attempt = 1; ; attempt++) {
		const r = up();
		if (r.status === 0) return;
		const tail = r.output.trimEnd().split("\n").slice(-40).join("\n");
		const said = `${nfsServerName()}: up.sh failed (${r.status ?? "timed out"}):\n${tail}`;
		if (attempt === 2) throw new Error(said);
		log(`${said}\nTrying once more.`);
		// A half-made container that is running would be kept by `up.sh`, and fail the same way.
		remove();
	}
}

function upServer() {
	const r = spawnSync("bash", ["install/dev-target/up.sh"], {
		cwd: root,
		env: {
			...process.env,
			NEO_DEV_TARGET_NAME: nfsServerName(),
			NEO_DEV_TARGET_SSH_PORT: serverPort(),
		},
		encoding: "utf8",
		// the image build prints a lot
		maxBuffer: 64 * 1024 * 1024,
		timeout: 10 * 60_000,
	});
	return {
		status: r.status,
		output: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error?.message ?? ""}`,
	};
}

/**
 * Starts the server container (`up.sh`), installs `nfs-kernel-server` once, exports a fresh tmpfs at `NFS_EXPORT` to
 * everybody (the containers share one private bridge) and returns the address to mount from. Safe to run again.
 */
export function startNfsServer(opts: NfsServerOptions = {}): {
	address: string;
	export: string;
} {
	const status = nfsAvailable();
	if (!status.client || !status.server)
		throw new Error(status.reason ?? "no NFS");
	startServerContainer(upServer, removeNfsServer);
	if (onServer(["test", "-x", "/usr/sbin/exportfs"]).status !== 0) {
		mustOnServer(["apt-get", "update", "-qq"], 300_000);
		mustOnServer(
			[
				"apt-get",
				"install",
				"-y",
				"-qq",
				"--no-install-recommends",
				"nfs-kernel-server",
			],
			600_000,
		);
	}
	// A fresh export every time: tmpfs mounted over the folder, world-writable like a share the squashed user owns.
	mustOnServer(["mkdir", "-p", NFS_EXPORT]);
	if (onServer(["mountpoint", "-q", NFS_EXPORT]).status !== 0)
		mustOnServer([
			"mount",
			"-t",
			"tmpfs",
			"-o",
			"size=256m",
			"tmpfs",
			NFS_EXPORT,
		]);
	mustOnServer(["chmod", "0777", NFS_EXPORT]);
	const line = `${NFS_EXPORT} *(rw,sync,no_subtree_check,fsid=1,${opts.squash ?? "all_squash,anonuid=0,anongid=0"})\n`;
	mustOnServer([
		"bash",
		"-c",
		`printf '%s' '${line}' > /etc/exports && systemctl start nfs-server && exportfs -ra`,
	]);
	return { address: nfsServerAddress(), export: NFS_EXPORT };
}

/**
 * Stops the NFS service: a mount of it hangs on every call (it is `hard`), like a NAS that was switched off. (Pausing the
 * container does not do it: the server threads are kernel threads of the shared Docker VM and keep answering.)
 */
export const freezeNfsServer = () => {
	mustOnServer(["systemctl", "stop", "nfs-server"]);
};
export const thawNfsServer = () => {
	onServer(["systemctl", "start", "nfs-server"]);
	onServer(["exportfs", "-ra"]);
};

/** Removes the server container and its volumes. */
export function removeNfsServer(): void {
	execFileSync("bash", ["install/dev-target/down.sh"], {
		cwd: root,
		env: { ...process.env, NEO_DEV_TARGET_NAME: nfsServerName() },
		stdio: "ignore",
		timeout: 120_000,
	});
}
