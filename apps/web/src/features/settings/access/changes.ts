import {
	APP_IDS,
	APP_LABELS,
	browserNetworkName,
	type Level,
	NETWORK_LABELS,
	NETWORKS,
	type NewDevices,
	type Policy,
} from "@neo/shared";

/** What the form holds: the levels and the extra ranges as typed (a blank one is dropped on save). */
export type Draft = {
	levels: Policy["levels"];
	extraLan: string[];
	signin: Policy["signin"];
};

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

const onOff = (value: boolean) => (value ? "on" : "off");
const minutes = (value: number | null) =>
	value === null ? "stays open" : `${value} min`;

/** What is sent: every app on every network, and the ranges trimmed, blanks dropped. */
export const policyOf = (draft: Draft): Policy => ({
	levels: structuredClone(draft.levels),
	extraLan: draft.extraLan.map((r) => r.trim()).filter((r) => r !== ""),
	signin: structuredClone(draft.signin),
});

/**
 * The unsaved changes of the form, one sentence each, in the order of the page: the sign-in rules, the app levels, the ranges.
 * The footer counts them and the password confirm lists them, so the owner sees what the password is for.
 */
export function changesOf(stored: Draft, form: Draft): string[] {
	const was = policyOf(stored);
	const now = policyOf(form);
	const out: string[] = [];
	for (const net of NETWORKS) {
		const where = NETWORK_LABELS[net];
		const a = was.signin[net];
		const b = now.signin[net];
		if (a.allowed !== b.allowed)
			out.push(
				`May sign in from ${where}: ${onOff(a.allowed)} → ${onOff(b.allowed)}`,
			);
		if (a.newDevices !== b.newDevices)
			out.push(
				`New browsers on ${browserNetworkName(net)}: ${NEW_DEVICE_LABELS[a.newDevices]} → ${NEW_DEVICE_LABELS[b.newDevices]}`,
			);
		if (a.passkeyOnly !== b.passkeyOnly)
			out.push(
				`Passkey only on ${where}: ${onOff(a.passkeyOnly)} → ${onOff(b.passkeyOnly)}`,
			);
		if (a.idleMinutes !== b.idleMinutes)
			out.push(
				`Idle session on ${where}: ${minutes(a.idleMinutes)} → ${minutes(b.idleMinutes)}`,
			);
		if (a.maxHours !== b.maxHours)
			out.push(
				`Longest session on ${where}: ${a.maxHours} h → ${b.maxHours} h`,
			);
	}
	for (const app of APP_IDS) {
		for (const net of NETWORKS) {
			const a = was.levels[app][net];
			const b = now.levels[app][net];
			if (a !== b)
				out.push(
					`${APP_LABELS[app]} from ${NETWORK_LABELS[net]}: ${LEVEL_LABELS[a]} → ${LEVEL_LABELS[b]}`,
				);
		}
	}
	for (const range of was.extraLan)
		if (!now.extraLan.includes(range))
			out.push(`Extra LAN range removed: ${range}`);
	for (const range of now.extraLan)
		if (!was.extraLan.includes(range))
			out.push(`Extra LAN range added: ${range}`);
	return out;
}

/**
 * Combinations that save but do not do what the owner may expect, one sentence each: said under the table before the save, never
 * a reason to refuse it (the server decides what it takes).
 */
export function warningsOf(form: Draft): string[] {
	const out: string[] = [];
	for (const net of NETWORKS) {
		if (net === "lan") continue;
		const rule = form.signin[net];
		const where = NETWORK_LABELS[net];
		if (rule.allowed && rule.newDevices === "none")
			out.push(
				`Sign-in from ${where} is on, but new devices are not allowed there: only browsers that are approved already can sign in.`,
			);
	}
	return out;
}

/**
 * The person's edits put on top of a policy that changed under them: what they changed from `base` stays theirs, everything
 * else is what `current` says. While nothing changed under them the form is left as typed.
 */
export function rebase(base: Draft, mine: Draft, current: Draft): Draft {
	if (changesOf(base, current).length === 0) return mine;
	const keep = <T>(was: T, edit: T, now: T): T => (edit === was ? now : edit);
	const out: Draft = structuredClone(current);
	for (const net of NETWORKS) {
		const [was, edit, now] = [base, mine, current].map((d) => d.signin[net]);
		if (!was || !edit || !now) continue;
		out.signin[net] = {
			// spread first: the fields keep their order, by which the page tells an edited form from the stored one
			...now,
			allowed: keep(was.allowed, edit.allowed, now.allowed),
			newDevices: keep(was.newDevices, edit.newDevices, now.newDevices),
			passkeyOnly: keep(was.passkeyOnly, edit.passkeyOnly, now.passkeyOnly),
			idleMinutes: keep(was.idleMinutes, edit.idleMinutes, now.idleMinutes),
			maxHours: keep(was.maxHours, edit.maxHours, now.maxHours),
		};
		for (const app of APP_IDS)
			out.levels[app][net] = keep(
				base.levels[app][net],
				mine.levels[app][net],
				current.levels[app][net],
			);
	}
	// The ranges are a list: what the person took out stays out, what they added (or are typing) comes after the rest.
	const was = policyOf(base).extraLan;
	const edit = policyOf(mine).extraLan;
	const removed = was.filter((range) => !edit.includes(range));
	const kept = current.extraLan.filter((range) => !removed.includes(range));
	out.extraLan = [
		...kept,
		...mine.extraLan.filter(
			(range) =>
				range.trim() === "" ||
				(!was.includes(range.trim()) && !kept.includes(range.trim())),
		),
	];
	return out;
}
