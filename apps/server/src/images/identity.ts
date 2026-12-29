import type { ImageFromDiskPlan, OsFamily } from "@neo/shared";
import { EMPTY_MACHINE_ID, hostNameOf, instanceId } from "./seed.js";

// What neod does and says in a machine that is a copy: two fixed scripts for the guest agent, and the commands for the owner where neither
// cloud-init nor the agent can do it. No value is ever put into the text of a script: the name goes in as an argument.

/** Asks a machine how far cloud-init is and who it is now. Reads only. */
export const PROBE = `command -v cloud-init >/dev/null 2>&1 && cloud-init status --long 2>/dev/null
echo "neod-instance: $(cat /var/lib/cloud/data/instance-id 2>/dev/null)"
echo "neod-machine: $(cat /etc/machine-id 2>/dev/null)"
[ -d /run/systemd/system ] && echo "neod-init: systemd"
exit 0`;

/** How `OWN_IDENTITY` ends when it has changed nothing, because nothing in the machine would make a new machine ID. */
export const NO_SYSTEMD = 3;

/** Gives a copy its own name and host keys and empties its machine ID; the restart after it is neod's. The first argument is the name. */
export const OWN_IDENTITY = `[ -d /run/systemd/system ] && [ -f /etc/machine-id ] || exit ${NO_SYSTEMD}
set -e
name=$1
printf '%s\\n' "$name" > /etc/hostname
hostname "$name"
if grep -q '^127\\.0\\.1\\.1[[:space:]]' /etc/hosts; then
	sed -i "s/^127\\.0\\.1\\.1[[:space:]].*/127.0.1.1 $name/" /etc/hosts
fi
if command -v ssh-keygen >/dev/null 2>&1; then
	rm -f /etc/ssh/ssh_host_*
	ssh-keygen -A >/dev/null
fi
${EMPTY_MACHINE_ID}
sync`;

const LIMITS = { timeoutMs: 60_000, maxOutputBytes: 8192 };
export const probeRequest = () => ({
	path: "/bin/sh",
	args: ["-c", PROBE],
	...LIMITS,
});
export const ownIdentityRequest = (name: string) => ({
	path: "/bin/sh",
	args: ["-c", OWN_IDENTITY, "neod", hostNameOf(name)],
	...LIMITS,
});

export interface Probed {
	/** `absent`: no cloud-init there, or it is switched off. */
	cloudInit: "absent" | "running" | "done" | "error";
	/** What cloud-init says about an error, cut short; no password's hash is in it. */
	detail: string | null;
	/** Whether its cloud-init works with the CD of this instance. */
	ours: boolean;
	machineId: string;
	/** systemd runs there: it makes a new machine ID at the next start when the file is empty. Nothing else does. */
	systemd: boolean;
}

export function readProbe(stdout: string, instance: string): Probed {
	const field = (name: string) =>
		new RegExp(`^${name}: *(.*)$`, "m").exec(stdout)?.[1]?.trim() ?? "";
	const status = field("status");
	const cloudInit =
		status === "" || status === "disabled"
			? "absent"
			: status === "done"
				? "done"
				: status === "error"
					? "error"
					: "running";
	const said = /^errors:\s*([\s\S]*?)(?:^\w[\w-]*:|(?![\s\S]))/m.exec(
		stdout,
	)?.[1];
	return {
		cloudInit,
		detail:
			cloudInit === "error"
				? (said ?? field("detail"))
						.replace(/\$\d\$\S+/g, "…")
						.replace(/\s+/g, " ")
						.trim()
						.slice(0, 300) || null
				: null,
		ours: field("neod-instance") === instanceId(instance),
		machineId: field("neod-machine"),
		systemd: field("neod-init") === "systemd",
	};
}

/** Why there is nothing neod does itself in a copy of a Windows machine. */
export const WINDOWS_REASON =
	"neod cannot do this in a Windows machine: Sysprep does it, and shuts the machine down after it";

/** What the owner runs in the machine when neod cannot do it. */
export function identityCommands(name: string, family: OsFamily): string[] {
	if (family === "windows") return [SYSPREP];
	const host = hostNameOf(name);
	return [
		`echo ${host} | sudo tee /etc/hostname && sudo hostname ${host}`,
		"sudo rm -f /etc/ssh/ssh_host_* && sudo ssh-keygen -A",
		`sudo sh -c '${EMPTY_MACHINE_ID}'`,
		"sudo reboot",
	];
}

const SYSPREP =
	"C:\\Windows\\System32\\Sysprep\\sysprep.exe /generalize /oobe /shutdown";

/** What is said before, while and after an image is made of a machine's disk. */
export const imageFromDiskPlan = (
	machine: string,
	family: OsFamily,
): ImageFromDiskPlan => ({
	contains: `The image holds everything that is on this disk of ${machine}: its users and the hashes of their passwords, SSH keys, tokens, saved sign-ins and files. Every machine made from it has them too, and so has everybody who gets the file. Remove what they must not have before you make it.`,
	prepare:
		family === "other"
			? null
			: {
					why: "Run this in the machine right before you shut it down: every machine made from the image then starts as a new one. It removes no users, keys or files.",
					command:
						family === "windows"
							? SYSPREP
							: "sudo cloud-init clean --logs --machine-id",
				},
});
