// What a change of the access policy changes, in sentences: the Access by network page lists them before a save, and Reset
// settings before a reset. A line is `wider` when it lets in more than before.

import {
	APP_IDS,
	APP_LABELS,
	LEVELS,
	type Level,
	NETWORK_LABELS,
	NETWORKS,
	type NewDevices,
	type Policy,
} from "./access.js";
import { browserNetworkName } from "./signin.js";

export const LEVEL_LABELS: Record<Level, string> = {
	hidden: "Hidden",
	view: "View only",
	full: "Full",
};

const NEW_DEVICE_LABELS: Record<NewDevices, string> = {
	"device-button": "Devices, button or command",
	button: "Button or command",
	"device-cli": "Devices or command",
	cli: "Command only",
	none: "Not allowed",
};

/** The ways a new browser can be approved under each choice. */
const WAYS: Record<NewDevices, readonly string[]> = {
	"device-button": ["device", "button", "command"],
	button: ["button", "command"],
	"device-cli": ["device", "command"],
	cli: ["command"],
	none: [],
};

export interface PolicyChange {
	text: string;
	wider: boolean;
}

const onOff = (value: boolean) => (value ? "on" : "off");
const minutes = (value: number | null) =>
	value === null ? "stays open" : `${value} min`;

/** One sentence per change, in the order of the page: the sign-in rules, the app levels, the ranges. */
export function policyChanges(was: Policy, now: Policy): PolicyChange[] {
	const out: PolicyChange[] = [];
	for (const net of NETWORKS) {
		const where = NETWORK_LABELS[net];
		const a = was.signin[net];
		const b = now.signin[net];
		const add = (text: string, wider: boolean) =>
			// of a network nobody signs in from, before or after, the other rules let nobody in
			out.push({ text, wider: wider && a.allowed && b.allowed });
		if (a.allowed !== b.allowed)
			out.push({
				text: `May sign in from ${where}: ${onOff(a.allowed)} → ${onOff(b.allowed)}`,
				wider: b.allowed,
			});
		if (a.newDevices !== b.newDevices)
			add(
				`New browsers on ${browserNetworkName(net)}: ${NEW_DEVICE_LABELS[a.newDevices]} → ${NEW_DEVICE_LABELS[b.newDevices]}`,
				WAYS[b.newDevices].some((way) => !WAYS[a.newDevices].includes(way)),
			);
		if (a.passkeyOnly !== b.passkeyOnly)
			add(
				`Passkey only on ${where}: ${onOff(a.passkeyOnly)} → ${onOff(b.passkeyOnly)}`,
				!b.passkeyOnly,
			);
		if (a.idleMinutes !== b.idleMinutes)
			add(
				`Idle session on ${where}: ${minutes(a.idleMinutes)} → ${minutes(b.idleMinutes)}`,
				(b.idleMinutes ?? Number.POSITIVE_INFINITY) >
					(a.idleMinutes ?? Number.POSITIVE_INFINITY),
			);
		if (a.maxHours !== b.maxHours)
			add(
				`Longest session on ${where}: ${a.maxHours} h → ${b.maxHours} h`,
				b.maxHours > a.maxHours,
			);
	}
	for (const app of APP_IDS) {
		for (const net of NETWORKS) {
			const a = was.levels[app][net];
			const b = now.levels[app][net];
			if (a !== b)
				out.push({
					text: `${APP_LABELS[app]} from ${NETWORK_LABELS[net]}: ${LEVEL_LABELS[a]} → ${LEVEL_LABELS[b]}`,
					wider: LEVELS.indexOf(b) > LEVELS.indexOf(a),
				});
		}
	}
	for (const range of was.extraLan)
		if (!now.extraLan.includes(range))
			out.push({ text: `Extra LAN range removed: ${range}`, wider: false });
	for (const range of now.extraLan)
		if (!was.extraLan.includes(range))
			out.push({ text: `Extra LAN range added: ${range}`, wider: true });
	return out;
}
