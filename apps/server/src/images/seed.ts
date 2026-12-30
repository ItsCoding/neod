import { type IsoFile, isoImage } from "./iso9660.js";

// The CD a machine reads its first set-up from: the "NoCloud" data of cloud-init, a volume called `cidata` with `meta-data` and
// `user-data`. There are three:
//
// - the first one gives a new system its user. It holds the hash of a password, so it is in the drive only until the machine has read it;
// - the quiet one takes its place: the same instance id and name, and nothing to do. cloud-init compares the id at every start. With the
//   same one nothing runs again; without a CD some systems fall back to another id, and make new host keys;
// - the identity one is for a copy: a new id makes cloud-init treat the machine as a new one (new host keys, the network set up for the new
//   card), and once the machine ID is emptied and the machine restarted. It holds nothing secret and stays.
//
// Both files are written as JSON, which is YAML too: whatever a value holds, it stays that value and adds no setting.

export const SEED_LABEL = "cidata";

/** Made from the machine's UUID, so nothing has to be remembered to make the same id again. */
export const instanceId = (uuid: string): string => `neod-${uuid}`;

/** The host name for a machine's name: what a name may hold there (a machine made without neod can have any). */
export const hostNameOf = (name: string): string =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+/, "")
		.slice(0, 63)
		.replace(/-+$/, "") || "machine";

interface Named {
	uuid: string;
	name: string;
}

/** JSON in plain ASCII: YAML takes a few characters outside of it for line ends. */
const plain = (value: unknown): string =>
	JSON.stringify(value).replace(
		/[\u007f-\uffff]/g,
		(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

function seed(machine: Named, userData: Record<string, unknown>): Buffer {
	const file = (name: string, text: string): IsoFile => ({
		name,
		content: Buffer.from(text, "utf8"),
	});
	return isoImage(SEED_LABEL, [
		file(
			"meta-data",
			`${plain({
				"instance-id": instanceId(machine.uuid),
				"local-hostname": hostNameOf(machine.name),
			})}\n`,
		),
		file("user-data", `#cloud-config\n${plain(userData)}\n`),
	]);
}

/**
 * Empties the machine ID, so that systemd makes a new one at the next start (from the UUID of the virtual machine). The copy D-Bus may
 * keep has to go too: systemd would take the old ID from there. Only systemd fills an empty file again, so without it nothing is touched.
 */
export const EMPTY_MACHINE_ID =
	"if [ -d /run/systemd/system ] && [ -f /etc/machine-id ]; then rm -f /var/lib/dbus/machine-id; truncate -s 0 /etc/machine-id; fi";

// both run once for each instance id, not at every start
const EMPTY_MACHINE_ID_COMMAND = ["sh", "-c", EMPTY_MACHINE_ID];
const RESTART = {
	mode: "reboot",
	message: "neod gives this copy its own identity",
	timeout: 60,
	condition: "test -d /run/systemd/system",
};

export interface FirstUser {
	user: string;
	sshKey?: string | undefined;
	/** The password as `/etc/shadow` holds it, never as it was typed. */
	passwordHash?: string | undefined;
	guestAgent: boolean;
	/** The image was made from a machine: besides the user it gets an identity of its own. */
	copy?: boolean | undefined;
}

export function firstSeed(machine: Named, first: FirstUser): Buffer {
	const { user, sshKey, passwordHash, guestAgent, copy } = first;
	const runcmd = [
		...(guestAgent ? [["systemctl", "start", "qemu-guest-agent"]] : []),
		...(copy ? [EMPTY_MACHINE_ID_COMMAND] : []),
	];
	return seed(machine, {
		users: [
			{
				name: user,
				shell: "/bin/bash",
				// with a password sudo asks for it; with a key alone there is none it could ask for
				sudo: passwordHash ? "ALL=(ALL) ALL" : "ALL=(ALL) NOPASSWD:ALL",
				lock_passwd: !passwordHash,
				...(passwordHash ? { hashed_passwd: passwordHash } : {}),
				...(sshKey ? { ssh_authorized_keys: [sshKey] } : {}),
			},
		],
		// who has a key does not need the password for a sign-in over the network
		ssh_pwauth: !sshKey,
		...(guestAgent
			? {
					package_update: true,
					packages: ["qemu-guest-agent"],
				}
			: {}),
		...(copy ? { ssh_deletekeys: true, power_state: RESTART } : {}),
		...(runcmd.length > 0 ? { runcmd } : {}),
	});
}

export const quietSeed = (machine: Named): Buffer =>
	seed(machine, { users: [] });

export const identitySeed = (machine: Named): Buffer =>
	seed(machine, {
		users: [],
		ssh_deletekeys: true,
		runcmd: [EMPTY_MACHINE_ID_COMMAND],
		power_state: RESTART,
	});
