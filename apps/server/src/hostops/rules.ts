import type { HostPowerAction, PowerAck, PowerNote } from "@neo/shared";

// What the owner is told before a restart or a switch-off, and what they have to tick, by where they are and by what the computer needs
// at its next start. Only words and conditions; what runs there now is in impact.ts. The network is what the server saw of the request.

export type PowerNetwork = "lan" | "tailscale" | "internet";

/** The password of the system disk, asked at the start of this server. */
export interface LockFacts {
	/** The name of the unlock environment's own Tailscale device; null when it has none. */
	node: string | null;
	/** The ssh port of the unlock environment, when a key opens it. */
	sshPort: number | null;
	/** The panel's name on https, where the unlock page answers in the home network. */
	page: string | null;
	recoveryUnseen: boolean;
}

export interface PowerSituation {
	action: HostPowerAction;
	/** This server, or a second box seen from it. */
	own: boolean;
	name: string;
	network: PowerNetwork;
	/** The address the server saw. */
	address: string;
	virtual: boolean | null;
	/** A box neod can wake over the network. */
	canWake: boolean;
	/** This server stops at its next start and waits for the password. */
	lock: LockFacts | null;
	/** Why the unlock environment is not in order: the next start might need a keyboard. */
	unlockProblem: string | null;
	/** A box: whether its system disk asks for a password. Null: not known. */
	boxEncrypted: boolean | null;
	/** Boxes that are on while this server is not. */
	othersOn: string[];
}

export interface PowerRules {
	notes: PowerNote[];
	needs: { ack: PowerAck; text: string }[];
	/** Not from here, or not in this state. */
	refused: string[];
	/** That neod only takes the owner to be at home, in one sentence; null when the address says that they are not. */
	assumed: string | null;
}

const NETWORK: Record<PowerNetwork, string> = {
	lan: "the home network",
	tailscale: "Tailscale",
	internet: "the Internet",
};

export function powerRules(s: PowerSituation): PowerRules {
	const notes: PowerNote[] = [];
	const needs: PowerRules["needs"] = [];
	const refused: string[] = [];
	const note = (tone: PowerNote["tone"], text: string) =>
		notes.push({ tone, text });
	const off = s.action === "poweroff";
	const remote = s.network !== "lan";
	const here = s.own ? "this server" : s.name;
	const connected = `You are connected through ${NETWORK[s.network]} (${s.address}).`;
	const button =
		s.virtual === true
			? `start ${here} from its hypervisor`
			: `press the power button at ${here}`;

	// where the owner is comes first, always
	if (off) {
		const wakes = s.canWake
			? " neod can also try to wake it over the network, if its network card allows that."
			: "";
		if (remote) {
			note(
				"danger",
				s.own
					? `${connected} After it is switched off nothing on this server answers, ${NETWORK[s.network]} included, and nobody can switch it on from afar. Someone has to ${button}.`
					: `${connected} After it is switched off nothing at ${s.name} answers. Someone has to ${button}.${wakes}`,
			);
			needs.push({
				ack: "at-host",
				text: `Someone can ${button}${s.canWake ? ", or it wakes over the network" : ""}.`,
			});
		} else note("info", `To switch it on again, ${button}.${wakes}`);
	} else if (remote)
		note(
			"warn",
			`${connected} If ${here} does not come back (a disk check, a firmware prompt, a failed start), you cannot reach it until someone is there.`,
		);
	else note("info", backAgain(s));

	if (s.lock) lockRules(s, s.lock, { note, needs, refused });

	if (s.unlockProblem !== null) {
		if (!off) refused.push(s.unlockProblem);
		else if (remote)
			refused.push(
				`${s.unlockProblem}. It can only be switched off from the home network until that is in order.`,
			);
		else {
			note(
				"danger",
				`The unlock environment is not in order, so at its next start this server may need a keyboard at the computer. ${s.unlockProblem}.`,
			);
			needs.push({
				ack: "keyboard",
				text: "I can get to the server with a keyboard.",
			});
		}
	}

	if (!s.own && s.boxEncrypted !== false) {
		const sure = s.boxEncrypted === true;
		note(
			remote ? "danger" : "warn",
			sure
				? `The system disk of ${s.name} is encrypted: at its next start it waits for the password at its own screen. neod cannot type it from here.`
				: `It is not known whether the system disk of ${s.name} is encrypted. If it is, the next start waits for the password at its own screen.`,
		);
		if (remote)
			needs.push({
				ack: "unlock-at-host",
				text: `Someone can type the password at ${s.name}${sure ? "" : ", if it asks for one"}.`,
			});
	}

	for (const other of s.othersOn)
		note(
			"info",
			`${other} keeps running. You cannot steer it${off ? " or switch it off" : ""} until this server is back.`,
		);
	return {
		notes,
		needs,
		refused,
		// a VPN into the home network, or a subnet router of the tailnet, gives everybody an address of the home network
		assumed: remote
			? null
			: `Your address (${s.address}) is one of the home network, so neod takes you to be at home; if a VPN or a Tailscale subnet router brought you there, make sure that someone can get to ${here}.`,
	};
}

/** When it is back after a restart: not before the password of an encrypted system disk is typed. */
function backAgain(s: PowerSituation): string {
	if (s.own)
		return s.lock
			? "The restart takes about 2 minutes. After that neod is back only when the password of the system disk has been typed."
			: "neod is back in about 2 minutes. This page reconnects by itself.";
	if (s.boxEncrypted === true)
		return `The restart takes about 2 minutes. After that ${s.name} answers only when the password of its system disk has been typed.`;
	if (s.boxEncrypted === null)
		return `${s.name} is back in about 2 minutes, unless its system disk waits for a password.`;
	return `${s.name} is back in about 2 minutes. This page shows when it answers again.`;
}

function lockRules(
	s: PowerSituation,
	lock: LockFacts,
	out: Pick<PowerRules, "needs" | "refused"> & {
		note: (tone: PowerNote["tone"], text: string) => void;
	},
): void {
	const off = s.action === "poweroff";
	const waits = `${
		off
			? "When it is switched on again, this server waits"
			: "After the restart this server stops and waits"
	} for the password of its system disk. Until you type it, nothing runs: no machine, no app, no backup, no names.`;
	const ways = [
		lock.page ? `open ${lock.page}` : null,
		lock.sshPort ? `use ssh on port ${lock.sshPort}` : null,
		"use its own screen",
	].filter((way) => way !== null);
	const atHome = `In the home network: ${ways.join(", or ")}.`;
	const away = lock.node
		? `From elsewhere: only through the Tailscale device ${lock.node}.`
		: "From elsewhere it cannot be unlocked.";
	// said to everybody, also to who seems to be at home
	if (s.network === "lan") out.note("warn", `${waits} ${atHome} ${away}`);
	else if (s.network === "internet") {
		out.note("danger", waits);
		out.refused.push(
			"The password of the system disk cannot be typed from the Internet. Do this from the home network.",
		);
	} else if (lock.node) {
		out.note(
			"warn",
			`${waits} From here only through the Tailscale device ${lock.node}. The usual address does not answer until then.`,
		);
		out.needs.push({ ack: "password", text: "I have the password with me." });
	} else {
		out.note(
			"danger",
			`${waits} From here you cannot unlock it: the unlock page answers only in the home network.`,
		);
		out.needs.push({
			ack: "unlock-at-host",
			text: "Someone can unlock it at home.",
		});
	}
	if (lock.recoveryUnseen)
		out.note(
			"warn",
			"You have not confirmed that the recovery key is saved. Without it a forgotten password means that everything on the disk is lost. See Settings > Sign-in security.",
		);
}
