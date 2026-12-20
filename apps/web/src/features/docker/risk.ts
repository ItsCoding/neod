import type { ComposeIssue, RiskCode } from "@neo/shared";

/** What each D8 risk flag means, in the words the acknowledgement checkbox uses. */
export const RISK_TEXT: Record<RiskCode, { title: string; detail: string }> = {
	privileged: {
		title: "Runs privileged",
		detail: "The container has full access to the host's devices and kernel.",
	},
	cap_add: {
		title: "Adds Linux capabilities",
		detail:
			"Extra capabilities (for example NET_ADMIN) widen what the container may do.",
	},
	devices: {
		title: "Maps host devices",
		detail:
			"Devices such as /dev/dri or /dev/net/tun are passed into the container.",
	},
	network_mode_host: {
		title: "Uses the host network",
		detail:
			"The container shares the host's network stack and bypasses neod's firewall rules.",
	},
	pid_host: {
		title: "Shares the host process namespace",
		detail: "The container can see and signal every process on the host.",
	},
	ipc_host: {
		title: "Shares the host IPC namespace",
		detail: "The container shares memory segments with host processes.",
	},
	userns_host: {
		title: "Disables user namespace remapping",
		detail: "Root in the container is root on the host.",
	},
	security_opt_unconfined: {
		title: "Turns off seccomp or AppArmor",
		detail:
			"The container runs without its default syscall and file restrictions.",
	},
	docker_socket: {
		title: "Mounts the Docker socket",
		detail:
			"Anything in the container can control Docker, which is root on the host.",
	},
	bind_outside_roots: {
		title: "Mounts a host folder outside the stack folders",
		detail:
			"Only /srv, /mnt, /media and the project folder are usual places for data.",
	},
	sysctls: {
		title: "Changes kernel parameters",
		detail: "The compose file sets sysctls for the container.",
	},
	cgroup_parent: {
		title: "Sets a cgroup parent",
		detail: "The container is placed outside the normal resource groups.",
	},
	published_ports: {
		title: "Publishes host ports",
		detail:
			"neod removes host ports (containers are reached through the gateway); this is only a note.",
	},
	shares_namespace: {
		title: "Shares a namespace or the volumes of another container",
		detail:
			"The service joins the host's or another container's network, process, hostname or cgroup namespace, or takes its volumes, and inherits what that container may do.",
	},
	volume_mount: {
		title: "Mounts through a volume driver or mount options",
		detail:
			"A volume uses a driver or filesystem options, so the Docker daemon mounts something as root (a network share, a device, an overlay).",
	},
	network_driver: {
		title: "Uses a network driver, subnet or log driver neod does not manage",
		detail:
			"A network with another driver, driver options, IPv6 or a subnet outside neod's ranges, or a log driver such as syslog, gelf or fluentd (the Docker daemon connects to its address itself), may bypass the rules that keep containers off the LAN.",
	},
	unreviewed_option: {
		title: "Uses an option neod has not reviewed",
		detail:
			"The compose file sets an option (or a container runtime) that neod cannot judge, so it asks before deploying it automatically.",
	},
};

/** `published_ports` is informational: neo strips them, so they need no acknowledgement. */
export const needsAcknowledgement = (risk: RiskCode) =>
	risk !== "published_ports";

export const errorsOf = (issues: ComposeIssue[]) =>
	issues.filter((i) => i.severity === "error");
