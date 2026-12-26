import {
	APP_IDS,
	NETWORK_LABELS,
	NETWORKS,
	type Policy,
	policyChanges,
} from "@neo/shared";

export { LEVEL_LABELS } from "@neo/shared";

/** What the form holds: the levels and the extra ranges as typed (a blank one is dropped on save). */
export type Draft = {
	levels: Policy["levels"];
	extraLan: string[];
	signin: Policy["signin"];
};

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
	return policyChanges(policyOf(stored), policyOf(form)).map(
		(change) => change.text,
	);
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
