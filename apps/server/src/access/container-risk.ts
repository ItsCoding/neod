import { posix } from "node:path";
import type { ContainerRecord, DockerDriver, VolumeRecord } from "@neo/host";
import type { AppId } from "./policy.js";
import { terminalAppOfName } from "./terminal-target.js";

// A shell in a container is not always a shell in a box: a container with the Docker socket, `privileged`, the host's namespaces,
// devices or added capabilities is as good as root on the host. This check is only a LABEL now (owner decision of 2026-12-13):
// it does not decide any access level. The check was bypassed twice in review, so the rule is simple: every container shell and
// every `container_exec` on a container that is not the app's own proven dev container needs the host-terminal level. The label
// ("This container can reach the host (why)") is shown next to the target and in the result of `container_exec`.

/** The informational label of a container that can reach the host; `reason` is what `containerRiskReason` found. */
export const REACHES_HOST = "This container can reach the host";
export const reachesHostLabel = (reason: string): string =>
	`${REACHES_HOST} (${reason})`;

/**
 * Host folders that hand over the host (or the Docker daemon) when they are mounted into a container. A path is risky when it is
 * one of them, lies below one, or lies above one (`/` and `/var` hold `/var/run` and `/var/lib`).
 */
const HOST_FOLDERS = [
	"/etc",
	"/root",
	"/home",
	"/boot",
	"/dev",
	"/proc",
	"/sys",
	"/usr",
	"/lib",
	"/lib64",
	"/bin",
	"/sbin",
	"/run",
	"/run/containerd",
	"/var/run",
	"/var/lib",
];
const SOCKET = /(^|\/)(docker|containerd|podman|crio|cri-dockerd)\.sock$/;

/** The host folder a path hands over, or null. Dots are resolved first; a path that is not absolute counts as one. */
function hostFolderOf(path: string): string | null {
	if (!path.startsWith("/")) return path;
	const p = posix.resolve("/", path);
	if (p === "/") return "/";
	for (const folder of HOST_FOLDERS)
		if (
			p === folder ||
			p.startsWith(`${folder}/`) ||
			folder.startsWith(`${p}/`)
		)
			return folder;
	return null;
}

/**
 * Why a named volume is not a plain one, or null. The local driver can make a volume out of any host folder (`driver_opts`: `o: bind`,
 * `device: /run`), and another driver is not known, so only a local volume without options, or one of a network or memory file
 * system (nfs, cifs, tmpfs) whose device is not a host path, is plain. A host path in the options is judged like a bind.
 */
function volumeProblem(
	name: string | null,
	volumes: readonly VolumeRecord[] | null,
): string | null {
	if (name === null || volumes === null) return "a volume is not known";
	const v = volumes.find((x) => x.name === name);
	if (!v) return `the volume ${name} is not known`;
	if (v.driver !== "local") return `the volume ${name} has another driver`;
	if (Object.keys(v.options).length === 0) return null;
	const { device = "", o = "", type = "" } = v.options;
	const hostPath = device.startsWith("/");
	if (
		hostPath ||
		type === "none" ||
		type === "bind" ||
		/(^|,)r?bind(,|$)/.test(o)
	) {
		if (!hostPath)
			return `the volume ${name} is a bind that cannot be resolved`;
		if (SOCKET.test(device)) return `the volume ${name} is the Docker socket`;
		return hostFolderOf(device) === null
			? null
			: `the volume ${name} is the host folder ${device}`;
	}
	if (["nfs", "nfs4", "cifs", "tmpfs"].includes(type)) return null;
	return `the volume ${name} has options that cannot be resolved`;
}

/**
 * Why a shell in this container would be a shell on the host, or null for an ordinary container. A record that carries no
 * privileges or mounts (a driver that cannot tell), a mount of an unknown type or without a source, and a volume that cannot be
 * judged are risky: the check fails closed. `volumes` are the Docker volumes (null: they could not be listed).
 */
export function containerRiskReason(
	c: ContainerRecord,
	volumes: readonly VolumeRecord[] | null,
): string | null {
	const s = c.security;
	if (!s) return "its privileges are not known";
	if (!c.mounts) return "its mounts are not known";
	if (s.privileged) return "it runs privileged";
	if (s.capAdd.length > 0)
		return `it adds the capabilities ${s.capAdd.join(", ")}`;
	if (s.networkMode === "host" || s.networkMode.startsWith("container:"))
		return `it uses the network of ${s.networkMode === "host" ? "the host" : "another container"}`;
	if (s.pidMode === "host" || s.pidMode.startsWith("container:"))
		return "it shares the host's processes";
	if (s.ipcMode === "host" || s.ipcMode.startsWith("container:"))
		return "it shares the host's IPC";
	if (s.utsMode === "host") return "it shares the host's UTS namespace";
	if (s.usernsMode === "host") return "it shares the host's user namespace";
	if (s.devices.length > 0)
		return `it may use host devices (${s.devices.slice(0, 3).join(", ")})`;
	const loose = s.securityOpt.find((o) =>
		/unconfined|label[=:]disable/i.test(o),
	);
	if (loose) return `its security options are off (${loose})`;
	if (c.unresolvedMounts && c.unresolvedMounts.length > 0)
		return `it has a mount that cannot be judged (${c.unresolvedMounts.slice(0, 3).join(", ")})`;
	for (const mount of c.mounts) {
		if (mount.type === "bind") {
			if (mount.source === "" || mount.target === "")
				return "it has a mount that cannot be judged (no source)";
			if (SOCKET.test(mount.source) || SOCKET.test(mount.target))
				return "it has the Docker socket";
			const folder = hostFolderOf(mount.source);
			if (folder !== null) return `it has the host folder ${mount.source}`;
		} else if (mount.type === "volume") {
			const problem = volumeProblem(mount.volume, volumes);
			if (problem !== null)
				return `it has a mount that is not plain: ${problem}`;
		} else return `it has a mount of an unknown type (${String(mount.type)})`;
	}
	return null;
}

/**
 * The app a terminal session on `target` is judged as: `hostTerminal` for the host, for a box and for every container except an
 * app's own proven dev container (`isDev`, the dev-container proof of the app service), `shells` for a machine and for a dev
 * container. `target` is what a session names (`host`, a box id, a machine's name or a container id); a container that cannot be inspected, or
 * without a proof to ask, is judged as the host. What the container is (privileged, the Docker socket, ...) does not matter.
 * With other boxes (`otherBoxes`), an id this server's Docker does not know may be a container of one of them: the host's terminal.
 */
export async function terminalAppOf(
	docker: Pick<DockerDriver, "container">,
	target: string | undefined,
	isDev?: (containerId: string) => Promise<boolean>,
	otherBoxes?: () => boolean,
): Promise<Extract<AppId, "hostTerminal" | "shells">> {
	// the host, a box and a machine are judged by their name alone (the rule `map.ts` shares); only a container id needs Docker
	const byName = terminalAppOfName(target);
	if (byName !== null || target === undefined) return byName ?? "hostTerminal";
	let container: ContainerRecord | null;
	try {
		container = await docker.container(target);
	} catch {
		// Docker does not answer: judged as the host, the stricter reading
		return "hostTerminal";
	}
	// not a container (a machine whose name looks like an id, or one that is gone): the machines' shells
	if (!container) return otherBoxes?.() ? "hostTerminal" : "shells";
	const dev = await isDev?.(container.id).catch(() => false);
	return dev === true ? "shells" : "hostTerminal";
}

/** The dev proof `terminalAppOf` asks, from the app service (none: no container is a dev container). */
export const devProofOf = (
	apps: { isDevContainer(ref: string): Promise<unknown> } | undefined,
): ((containerId: string) => Promise<boolean>) | undefined =>
	apps && (async (id) => (await apps.isDevContainer(id)) !== null);

/**
 * The warning label of a container (`reachesHostLabel`), or null when the check finds nothing: `containerRiskReason` with the
 * Docker volumes listed when the container has a named volume; a list that fails counts as unknown. Information only.
 */
export async function reachesHostOf(
	docker: Pick<DockerDriver, "volumes">,
	container: ContainerRecord,
): Promise<string | null> {
	const volumes = container.mounts?.some((m) => m.type === "volume")
		? await docker.volumes().catch(() => null)
		: [];
	const reason = containerRiskReason(container, volumes);
	return reason === null ? null : reachesHostLabel(reason);
}
