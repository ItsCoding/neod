import type { ReencryptProgress } from "./preboot.js";

// The texts of the in-place encryption of a single-SSD host (docs/encrypt-in-place.md): the help the Encryption card shows on a host that is not
// encrypted (commands, no button: the steps need a person at the box and two reboots) and the line for the background pass. Pure strings, no secret.
// The Encryption card of the web app imports it (the package index exports it).

export interface HelpStep {
	title: string;
	text: string;
	/** a command to copy, or null */
	command: string | null;
}

export const ENCRYPT_IN_PLACE_DOC = "docs/encrypt-in-place.md";

const PART =
	/^\/dev\/(?:[a-z]+[0-9]+|nvme[0-9]+n[0-9]+p[0-9]+|mmcblk[0-9]+p[0-9]+)$/;

/** The partition as the commands name it: the given one when it looks like a partition, else a placeholder the person replaces. */
function partOf(rootPart: string | undefined): string {
	return rootPart !== undefined && PART.test(rootPart)
		? rootPart
		: "/dev/<root partition>";
}

export const ENCRYPT_IN_PLACE_TITLE = "Encrypt this disk";
export const ENCRYPT_IN_PLACE_INTRO =
	"This host is not encrypted, and nothing happens by itself. Do not use the steps below on a real computer yet: they were tested with stand-ins, not yet on a real disk. With one SSD the disk is encrypted in place: /boot is split off, then the root partition is encrypted in the background. It needs you at the host (two reboots, a password typed at the console, or at the unlock page or ssh with a one-time code), so there is no button. After the request is armed, the host waits at the password prompt after a reboot and stays down until someone answers.";
export const ENCRYPT_IN_PLACE_SSD_NOTE =
	"Old plaintext can stay in blocks the SSD remapped. For full assurance use a new disk (the move tool).";

/** The steps of the card's help text, in the order of docs/encrypt-in-place.md. */
export function encryptInPlaceSteps(rootPart?: string): HelpStep[] {
	const part = partOf(rootPart);
	return [
		{
			title: "Check",
			text: "Read-only: lists what stops the encryption (backups less than a day old on a network share, free space, swap partition).",
			command: `sudo neo-preboot inplace check --root-part ${part}`,
		},
		{
			title: "Split /boot off",
			text: "Asks you to type a phrase, then arms the split. Nothing changes until you reboot; the reboot takes a few minutes.",
			command: `sudo neo-preboot inplace split --root-part ${part}`,
		},
		{
			title: "Request the encryption",
			text: "Asks you to type a phrase, then arms the encryption and shows a one-time code once: write it down. Reboot, then choose the disk password at the console, or at the unlock page or over ssh with the code. The host waits there until you do; a request older than 24 hours is refused.",
			command: `sudo neo-preboot inplace encrypt --root-part ${part}`,
		},
		{
			title: "Follow the pass",
			text: "The rest of the disk is encrypted in the background. You can pause it, and restart the host: it goes on after the unlock. The command prints the step of the record, the reason of a refusal and the progress. Do not paste the record itself anywhere.",
			command: "sudo neo-preboot inplace status",
		},
		{
			title: "Recovery key and header backup",
			text: "When the pass ends the recovery key exists (until then there is none). Show it once and keep it off the box, then back up the header. Do not back up the header before the pass has ended.",
			command: "sudo neo-unlock recovery-kit && sudo neo-unlock header-backup",
		},
	];
}

function minutesText(seconds: number): string {
	const m = Math.max(1, Math.round(seconds / 60));
	if (m < 90) return `${m} min`;
	const h = Math.round(m / 6) / 10;
	return `${h} h`;
}

/** The one line the card shows for the background pass. */
export function reencryptLine(p: ReencryptProgress): string {
	const pct =
		p.bytesTotal > 0
			? Math.min(100, Math.floor((p.bytesDone * 100) / p.bytesTotal))
			: 0;
	switch (p.state) {
		case "done":
			return "Encrypted. The recovery key and the header backup are next.";
		case "paused":
			return `Encryption paused at ${pct} %. Resume with: sudo neo-preboot inplace resume`;
		case "failed":
			return `Encryption stopped at ${pct} %. The service tries again every 30 seconds; if it keeps stopping, see: sudo neo-preboot inplace status`;
		case "running": {
			const rate = Math.round(p.rateBps / 1_000_000);
			const left =
				p.etaSeconds === null
					? ""
					: `, about ${minutesText(p.etaSeconds)} left`;
			return `Encrypting in the background: ${pct} %${rate > 0 ? `, ${rate} MB/s` : ""}${left}`;
		}
	}
}
