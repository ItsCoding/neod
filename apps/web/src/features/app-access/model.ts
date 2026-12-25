import {
	BypassPath,
	DEFAULT_LOGIN_POLICY,
	type LoginPolicy,
	openings,
	PHONE_PATHS,
	type Reach,
	type RouteAuth,
	type SignInAddress,
	type SignInSet,
	type VisitorCheck,
	type VisitorProbe,
} from "@neo/shared";

export type Phones = "none" | "immich" | "nextcloud" | "custom";

export type Draft = {
	auth: RouteAuth;
	passkeyOnly: boolean;
	tell: boolean;
	skipLan: boolean;
	phones: Phones;
	/** The owner's own paths, as typed. */
	paths: string;
	guests: string[];
	/** The tick: only this address reaches an app whose ports neod cannot see. */
	vmOk: boolean;
};

export const PHONE_LABELS: Record<Phones, string> = {
	none: "None",
	immich: "Immich",
	nextcloud: "Nextcloud",
	custom: "Own paths",
};

/** The most paths the server takes (`LoginPolicy.openPaths`). */
const MAX_PATHS = 10;

const sameSet = (a: readonly string[], b: readonly string[]) => {
	const have = new Set(a);
	const other = new Set(b);
	return have.size === other.size && [...have].every((v) => other.has(v));
};

const samePolicy = (a: LoginPolicy, b: LoginPolicy) =>
	a.require === b.require &&
	a.tellApp === b.tellApp &&
	a.skipLan === b.skipLan &&
	sameSet(a.openPaths, b.openPaths);

/** Whether both say the same about who gets in: what a save compares with what the screen started from. */
export function sameStored(a: SignInAddress, b: SignInAddress): boolean {
	if (a.auth !== b.auth) return false;
	if (!sameSet(a.guests, b.guests)) return false;
	if (!a.policy || !b.policy) return a.policy === b.policy;
	return samePolicy(a.policy, b.policy);
}

/**
 * What a save that failed left behind: `now` differs from where it started only by what `wanted` asked for. Then the save
 * was stored, wholly or in part, and the screen goes on from there with the owner's choice still on it.
 */
export function storedOfDraft(
	before: SignInAddress,
	now: SignInAddress,
	wanted: Draft,
): boolean {
	const rules = (policy: LoginPolicy | null) => policy ?? DEFAULT_LOGIN_POLICY;
	return (
		!sameStored(before, now) &&
		(now.auth === before.auth || now.auth === wanted.auth) &&
		(sameSet(now.guests, before.guests) ||
			sameSet(now.guests, wanted.guests)) &&
		(samePolicy(rules(now.policy), rules(before.policy)) ||
			(wanted.auth === "login" &&
				samePolicy(rules(now.policy), policyOf(wanted))))
	);
}

/** The ticked guests the address does not have yet. */
export const guestsStillToGive = (a: SignInAddress, d: Draft) =>
	newGuests(a, d).length > 0;

export function draftOf(a: SignInAddress): Draft {
	const stored = a.policy ?? DEFAULT_LOGIN_POLICY;
	const preset = (["immich", "nextcloud"] as const).find((name) =>
		sameSet(stored.openPaths, PHONE_PATHS[name]),
	);
	const phones: Phones =
		stored.openPaths.length === 0 ? "none" : (preset ?? "custom");
	return {
		auth: a.auth,
		passkeyOnly: stored.require === "passkey",
		tell: stored.tellApp,
		skipLan: stored.skipLan,
		phones,
		paths: phones === "custom" ? stored.openPaths.join(", ") : "",
		guests: [...a.guests],
		vmOk: a.portsConfirmed,
	};
}

export function pathsOf(d: Pick<Draft, "phones" | "paths">): string[] {
	if (d.phones === "custom") return d.paths.split(/[\s,]+/).filter(Boolean);
	return d.phones === "none" ? [] : [...PHONE_PATHS[d.phones]];
}

/** What is wrong with the paths as typed, in the words the server would use; null: nothing. */
export function pathError(d: Draft): string | null {
	if (d.auth !== "login") return null;
	const paths = pathsOf(d);
	if (paths.length > MAX_PATHS) return `Up to ${MAX_PATHS} paths.`;
	for (const path of paths) {
		const parsed = BypassPath.safeParse(path);
		if (!parsed.success)
			return parsed.error.issues[0]?.message ?? "That path is not taken.";
	}
	return null;
}

export function policyOf(d: Draft): LoginPolicy {
	return {
		require: d.passkeyOnly ? "passkey" : "session",
		tellApp: d.tell,
		// the server takes never both: an app that is told who signed in would see nobody at home
		skipLan: d.skipLan && !d.tell,
		openPaths: pathsOf(d),
	};
}

const before = (a: SignInAddress): Reach => ({
	auth: a.auth,
	policy: a.policy,
});
const after = (d: Draft): Reach => ({
	auth: d.auth,
	policy: d.auth === "login" ? policyOf(d) : null,
});

/** The guests the draft gives the address that do not have it yet. */
const newGuests = (a: SignInAddress, d: Draft) =>
	d.auth === "login" ? d.guests.filter((id) => !a.guests.includes(id)) : [];

/**
 * Guests an address kept while it was desktop only get in again with the sign-in. `openings()` does not know guests, so this
 * one is counted and said here.
 */
export const guestsReturn = (a: SignInAddress, d: Draft) =>
	a.auth === "neo" &&
	d.auth === "login" &&
	d.guests.some((id) => a.guests.includes(id));

/** The owner's word about ports neod cannot see is part of this save. */
const confirms = (a: SignInAddress, d: Draft) =>
	d.auth === "login" && d.tell && !a.ports.seen && !a.portsConfirmed && d.vmOk;

/** "Tell the app" for ports neod cannot see is not saved without the tick. */
export const needsTick = (a: SignInAddress, d: Draft) =>
	d.auth === "login" && d.tell && !a.ports.seen && !a.portsConfirmed && !d.vmOk;

/** The draft asks for something that is not stored. */
export function isDirty(a: SignInAddress, d: Draft): boolean {
	if (d.auth !== a.auth) return true;
	if (d.auth !== "login") return false;
	return (
		!samePolicy(policyOf(d), a.policy ?? DEFAULT_LOGIN_POLICY) ||
		!sameSet(d.guests, a.guests) ||
		confirms(a, d)
	);
}

/**
 * What a save sends; null: nothing changed and the gateway runs what is stored. The rules of a sign-in are always sent
 * with it, so that a rule kept from an earlier time, which no screen shows, never comes back. Never with `widen`: that
 * comes after the server has said what opens (`widening.ts`).
 */
export function signInChange(a: SignInAddress, d: Draft): SignInSet | null {
	if (!isDirty(a, d) && a.live) return null;
	return {
		id: a.id,
		auth: d.auth,
		...(d.auth === "login" ? { policy: policyOf(d) } : {}),
		// the whole set, and only when it differs: left out, the guests stay
		...(d.auth === "login" && !sameSet(d.guests, a.guests)
			? { guests: d.guests }
			: {}),
		...(confirms(a, d) ? { confirmUnknown: true } : {}),
	};
}

export type Names = { app: string; guests: ReadonlyMap<string, string> };

/** Who the draft gives the address to that does not have it yet, in one sentence; null: nobody. */
export function addedGuestsLine(
	a: SignInAddress,
	d: Draft,
	{ app, guests }: Names,
): string | null {
	const added = newGuests(a, d);
	return added.length === 0
		? null
		: `${added.map((id) => guests.get(id) ?? "A guest").join(" and ")} can open ${app}.`;
}

/** What lets more people in with this draft, one sentence each, as far as the screen knows: said before the save. */
export function openingLines(
	a: SignInAddress,
	d: Draft,
	names: Names,
): string[] {
	const opened = openings(before(a), after(d));
	const added = newGuests(a, d);
	const back = guestsReturn(a, d);
	if (opened.length === 0 && added.length === 0 && !back) return [];
	const { app } = names;
	const lines: string[] = [];
	if (back) lines.push("The guests of this app can then open it here too.");
	const line = addedGuestsLine(a, d, names);
	if (line !== null) lines.push(line);
	if (opened.length === 0) return lines;
	if (d.auth === "none") {
		lines.push(
			`${app} becomes open to anyone who can reach ${a.host}: every device on your home network and on Tailscale. No sign-in at neod.`,
		);
		const guests = (a.auth === "login" ? a.guests : []).map(
			(id) => names.guests.get(id) ?? "a guest",
		);
		const nameless =
			a.auth === "login" && a.policy?.tellApp
				? `${a.behindAccess ? "At home and over Tailscale the" : "The"} app is no longer told who is using it, and may treat a visitor as its owner.`
				: null;
		if (guests.length > 0)
			lines.push(
				`It is then not only for ${guests.join(" and ")}: your choice of guests stops counting.${nameless ? ` ${nameless}` : ""}`,
			);
		else if (nameless) lines.push(nameless);
	} else if (d.auth === "neo") {
		// behind Cloudflare Access the public address stays as Cloudflare has it
		lines.push(
			a.behindAccess
				? `At home and over Tailscale, ${app} opens only inside neod’s desktop instead: guests can no longer open it there, and neod’s sign-in page no longer guards it. At a public address Cloudflare decides who gets in.`
				: `${app} opens only inside neod’s desktop instead. Guests can no longer open it, and neod’s sign-in page no longer guards it.`,
		);
	} else {
		const was =
			a.auth === "login"
				? (a.policy ?? DEFAULT_LOGIN_POLICY)
				: DEFAULT_LOGIN_POLICY;
		const will = policyOf(d);
		if (will.skipLan && !was.skipLan)
			lines.push(
				`${app} opens without sign-in for every device on your home network. The guests you chose don’t matter there. Tailscale still asks.`,
			);
		if (was.tellApp && !will.tellApp)
			lines.push(
				"The app is no longer told who signed in, and may treat a visitor as its owner.",
			);
		if (was.require === "passkey" && will.require === "session")
			lines.push("A sign-in with your password is enough for you again.");
		// asked of the server's own rule, path by path: a path an open one already covers is not new
		const paths = will.openPaths.filter(
			(path) =>
				openings(
					{ auth: "login", policy: was },
					{ auth: "login", policy: { ...was, openPaths: [path] } },
				).length > 0,
		);
		if (paths.length > 0)
			lines.push(
				`Open without neod’s sign-in: ${paths.map((p) => a.host + p).join(", ")}. Only the app’s own login protects these.`,
			);
	}
	// a kind of opening this screen has no words for is still said, in the server's
	return lines.length > (added.length > 0 ? 1 : 0)
		? lines
		: [...lines, ...opened];
}

/** What a public name that neod cannot tie to an address's port still reaches. */
export const reachedBy = (a: Pick<SignInAddress, "owner">) =>
	a.owner.kind === "machine" ? "machine" : "service";

export type BadgeKind = "info" | "neutral" | "outline" | "warn";

export function badgesOf(
	a: SignInAddress,
): { kind: BadgeKind; text: string }[] {
	const out: { kind: BadgeKind; text: string }[] = [];
	const add = (kind: BadgeKind, text: string) => out.push({ kind, text });
	const rules = a.auth === "login" ? a.policy : null;
	if (a.auth === "login") {
		add("info", "Sign in with neod");
		const n = a.guests.length;
		add("neutral", n === 0 ? "Only you" : n === 1 ? "1 guest" : `${n} guests`);
	} else if (a.auth === "neo") add("neutral", "Only in the neod desktop");
	else add("outline", "No sign-in at neod");
	// only while it is really told: a held app is refused to whoever signs in
	if (a.identity === "told") add("outline", "App learns who");
	if (a.identity.startsWith("held-")) add("warn", "Refused at sign-in");
	if (rules?.skipLan) add("warn", "Open at home");
	if (rules && rules.openPaths.length > 0) add("warn", "Paths for phone apps");
	// a second door, open to the Internet, whatever this address asks
	if (a.publicName && a.auth !== "none")
		add(
			"warn",
			a.publicNameBeside ? "Public address beside" : "Public for anyone",
		);
	if (!a.live) add("warn", "Not live yet");
	return out;
}

export type CheckRow = {
	kind: "ok" | "bad" | "warn";
	from: string;
	got: string;
};
export type CheckReport = {
	kind: "success" | "error" | "warn";
	title: string;
	message: string;
	rows: CheckRow[];
};

const FROM: Record<VisitorProbe["from"], string> = {
	lan: "Asked from this server’s home address",
	tailscale: "Asked from this server’s Tailscale address",
};

const covered = (path: string, rules: readonly string[]) =>
	rules.some(
		(rule) =>
			rule === path ||
			(rule.endsWith("/*") && path.startsWith(rule.slice(0, -1))),
	);

function probeRow(
	a: SignInAddress,
	probe: VisitorProbe,
	app: string,
): CheckRow {
	const from =
		probe.path === "/"
			? FROM[probe.from]
			: `${FROM[probe.from]}: ${probe.path}`;
	const row = (kind: CheckRow["kind"], got: string) => ({ kind, from, got });
	if (probe.outcome === "sign-in") return row("ok", "neod’s sign-in page");
	if (probe.outcome === "refused")
		return row(
			"ok",
			a.auth === "neo"
				? "Refused: opens only inside neod’s desktop"
				: "Refused",
		);
	if (probe.outcome === "down") return row("warn", "No answer");
	if (a.auth === "none")
		return row("warn", `${app}’s own page, no sign-in at neod`);
	const rules = a.auth === "login" ? a.policy : null;
	if (rules && probe.path !== "/" && covered(probe.path, rules.openPaths))
		return row("warn", `${app} answers itself (open for phone apps)`);
	if (rules?.skipLan && probe.from === "lan")
		return row("warn", `${app} opens without sign-in (as you chose)`);
	return row("bad", `${app} opened without sign-in`);
}

/** What a check of the saved settings shows: only what neod asked, and the direct port it knows of. */
export function checkReport(
	a: SignInAddress,
	check: VisitorCheck,
	app: string,
): CheckReport {
	const asked = check.probes.map((probe) => probeRow(a, probe, app));
	const direct = a.ports.seen ? a.ports.direct : [];
	// not asked: it is open to anyone by the owner's choice, past neod's sign-in
	const open = a.auth === "none" ? undefined : a.publicName;
	// whether that name leads to this address's port, or neod only knows it leads to the same place
	const beside = open && a.publicNameBeside ? reachedBy(a) : undefined;
	const rows: CheckRow[] = [
		...asked,
		...(open
			? [
					{
						kind: beside ? ("warn" as const) : ("bad" as const),
						from: `Public address ${open}`,
						got: beside ? `Open to anyone, same ${beside}` : "Open to anyone",
					},
				]
			: []),
		...direct.map(
			(port): CheckRow => ({
				kind: a.auth === "none" ? "warn" : "bad",
				from: `Direct port ${port}`,
				got:
					a.auth === "none" ? `${app} opens` : `${app} opens without sign-in`,
			}),
		),
	];
	const report = (
		kind: CheckReport["kind"],
		title: string,
		message: string,
	): CheckReport => ({ kind, title, message, rows });
	const notLive = "The gateway does not use your saved choice yet.";

	if (asked.some((r) => r.kind === "bad"))
		return report(
			"error",
			"Not protected",
			`A visitor who is not signed in gets ${app}.${a.live ? "" : ` ${notLive}`}`,
		);
	if (direct.length > 0 && a.auth !== "none")
		return report(
			"error",
			"Not protected",
			`A visitor who is not signed in can get ${app} through its direct port. Remove that port.`,
		);
	if (open && !beside)
		return report(
			"error",
			"Not protected",
			`Anyone on the Internet can get ${app} at its public address ${open}, without a sign-in.`,
		);
	const down = check.probes.filter((p) => p.outcome === "down").length;
	if (down === check.probes.length)
		return report(
			"warn",
			"No answer",
			check.message ||
				"The gateway did not answer. See that the app runs, then check again.",
		);
	if (!a.live) return report("warn", "Not live yet", notLive);
	if (a.auth === "none")
		return report(
			"warn",
			"Open in places",
			`Anyone who can reach this address gets ${app}. That is what is saved.`,
		);
	if (down > 0)
		return report(
			"warn",
			"No answer",
			"Not every question was answered, so neod can’t say what a visitor gets there.",
		);
	if (beside)
		return report(
			"warn",
			"Open in places",
			`Anyone on the Internet can open ${open}, which reaches the same ${beside} without this sign-in. neod did not ask there.`,
		);
	if (
		a.auth === "login" &&
		a.policy &&
		(a.policy.skipLan || a.policy.openPaths.length > 0)
	)
		return report(
			"warn",
			"Open in places",
			"Visitors get the sign-in page, except where you let them through.",
		);
	return report(
		"success",
		"Good",
		a.auth === "neo"
			? `A visitor who is not signed in gets nothing of ${app}.`
			: `A visitor who is not signed in gets neod’s sign-in page. Nothing of ${app} is sent.`,
	);
}

/** The switch "Direct port access" of the page around `from`, the closest one first. */
export function findDirectPort(from?: Element | null): HTMLInputElement | null {
	for (let at = from ?? document.body; at; at = at.parentElement as Element) {
		for (const input of at.querySelectorAll<HTMLInputElement>(
			'input[role="switch"]',
		))
			if (input.closest("label")?.textContent?.trim() === "Direct port access")
				return input;
	}
	return null;
}

/** Scrolls to the switch and focuses it, opening the fold it is in. False: this page has no such switch. */
export function showDirectPort(
	target: HTMLInputElement | null = findDirectPort(),
): boolean {
	if (!target?.isConnected) return false;
	for (
		let fold = target.closest("details");
		fold;
		fold = fold.parentElement?.closest("details") ?? null
	)
		fold.open = true;
	target.scrollIntoView?.({ block: "center" });
	target.focus({ preventScroll: true });
	return true;
}
