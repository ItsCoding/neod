import {
	type Machine,
	type SudoCheck,
	VM_AUTO_SUDO_COMMANDS,
	VM_AUTO_SUDO_HASH,
} from "@neo/shared";

export const NEEDS_SUDO_CHECK =
	"Set up passwordless sudo for these commands and press Check first";

/** Whether a stored check counts: it passed, and it was made for the command lines this neo uses. */
export const sudoCheckValid = (check: SudoCheck | null | undefined): boolean =>
	check?.ok === true && check.hash === VM_AUTO_SUDO_HASH;

/** The precondition of `mode: "auto"` on a VM item. */
export const vmAutoPrecondition = (item: {
	sudoCheck: SudoCheck | null;
}): string | null => (sudoCheckValid(item.sudoCheck) ? null : NEEDS_SUDO_CHECK);

export interface VmSudoCheck {
	ok: boolean;
	detail: string;
	/** The command lines that sudo refused (by their short names). */
	missing: string[];
	/**
	 * The account may also run commands outside the four lines without a password (`NOPASSWD: ALL`, as the default user of a
	 * cloud image does). That is not a reason to refuse, but the owner is told it is wider than auto-update needs.
	 */
	broad?: boolean;
}

export interface VmExec {
	exec(
		machineName: string,
		argv: string[],
		/** `timeoutMs`: how long this command may take (the default is short). */
		opts?: { timeoutMs?: number },
	): Promise<{ code: number; stdout: string; stderr: string }>;
}

/** What the owner reads when a line is missing: the command, or for the long ones what it does. */
export const SUDO_COMMAND_LABELS: Record<
	keyof typeof VM_AUTO_SUDO_COMMANDS,
	string
> = {
	upgradeJournal: "the upgrade (systemd-run, output to the journal)",
	upgradeFile: "the upgrade (systemd-run, output to a log file)",
	aptUpdate: "apt-get update",
	reboot: "systemctl reboot",
};

const KEYS = Object.keys(
	VM_AUTO_SUDO_COMMANDS,
) as (keyof typeof VM_AUTO_SUDO_COMMANDS)[];

const message = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/**
 * Asks the VM, over the enrolled ssh account, whether sudo accepts each exact command line without a password
 * (`sudo -n -l <argv>` exits 0 for a line the sudoers file allows, 1 otherwise). Nothing is run: `-l` only matches.
 * When all four pass, one more question tells whether the account is allowed commands outside them (`true`, which no line
 * of the snippet covers): then the account is wider than auto-update needs, which the card says (`broad`).
 */
export async function checkVmSudo(
	d: VmExec,
	machine: Pick<Machine, "name">,
): Promise<VmSudoCheck> {
	const missing: string[] = [];
	const ask = async (argv: string[]): Promise<number> =>
		(await d.exec(machine.name, ["sudo", "-n", "-l", ...argv])).code;
	try {
		for (const key of KEYS)
			if ((await ask(VM_AUTO_SUDO_COMMANDS[key])) !== 0)
				missing.push(SUDO_COMMAND_LABELS[key]);
		if (missing.length > 0)
			return {
				ok: false,
				detail: `sudo does not accept: ${missing.join(", ")}`.slice(0, 500),
				missing,
				broad: false,
			};
		return {
			ok: true,
			detail: `sudo accepts all ${KEYS.length} command lines without a password`,
			missing,
			broad: (await ask(["true"])) === 0,
		};
	} catch (error) {
		return {
			ok: false,
			detail: `Could not reach ${machine.name}: ${message(error).slice(0, 200)}`,
			missing: [],
			broad: false,
		};
	}
}
