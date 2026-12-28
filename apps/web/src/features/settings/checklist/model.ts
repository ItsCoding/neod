import {
	CHECKLIST_ITEMS,
	type ChecklistId,
	type ChecklistTier,
	NOTIFICATION_GROUPS,
	type NotificationEvent,
} from "@neo/shared";

// "Finish setting up", as data: what each step is, and how the answers of the server read. Nothing here asks anything;
// `use-checklist.ts` does. A step is "done" only where an answer says so: no answer is never done.

/** What is known of one step. */
export type Fact =
	| { state: "done"; detail: string }
	/** `detail`: what it is missing, where the answer tells more than the step's own words. */
	| { state: "todo"; detail?: string }
	/** The feature is off or the thing is not on this server: the step is not there. */
	| { state: "unavailable" }
	/** The server could not be asked. */
	| { state: "error" }
	| { state: "loading" };

/** A query as far as a fact needs it, or "off" where its feature is. */
export type Read<T> = { data: T | undefined; isError: boolean } | "off";

const UNAVAILABLE: Fact = { state: "unavailable" };
const TODO: Fact = { state: "todo" };
const done = (detail: string): Fact => ({ state: "done", detail });

/** A step with one source. */
function fact<T>(read: Read<T>, of: (data: T) => Fact): Fact {
	if (read === "off") return UNAVAILABLE;
	if (read.data !== undefined) return of(read.data);
	return { state: read.isError ? "error" : "loading" };
}

/** A step two answers can each say is done: one yes is enough, and only two answers can say no. */
function either(first: Fact, second: Fact): Fact {
	for (const state of ["done", "error", "loading", "todo"] as const) {
		const found = [first, second].find((f) => f.state === state);
		if (found) return found;
	}
	return UNAVAILABLE;
}

export function securityFact(
	apt: Read<{ securityUpdates: { enabled: boolean; installed: boolean } }>,
	auto: Read<{
		items: readonly {
			kind: string;
			effective: { mode: string; hostScope: string | null };
		}[];
	}>,
): Fact {
	return either(
		fact(apt, (status) =>
			// switched on in apt's configuration means nothing where the package is not there
			status.securityUpdates.enabled && status.securityUpdates.installed
				? done("Debian installs security updates by itself")
				: TODO,
		),
		fact(auto, ({ items }) => {
			const host = items.find((item) => item.kind === "host");
			if (host?.effective.mode !== "auto") return TODO;
			return done(
				host.effective.hostScope === "all"
					? "All updates are installed automatically"
					: "Security updates are installed automatically",
			);
		}),
	);
}

export function namesFact(
	gateway: Read<{
		names: unknown;
		panelUrl: string | null;
		certificate: { state: string };
	}>,
): Fact {
	return fact(gateway, ({ names, panelUrl, certificate }) => {
		if (!names || !["valid", "expiring"].includes(certificate.state))
			return TODO;
		const host = panelUrl ? new URL(panelUrl).host : null;
		return done(
			host ? `${host}, with a valid certificate` : "The certificate is valid",
		);
	});
}

export function tailscaleFact(
	status: Read<{
		installed: boolean;
		backend: string;
		dnsName: string | null;
	}>,
): Fact {
	return fact(status, ({ installed, backend, dnsName }) => {
		if (!installed) return UNAVAILABLE;
		if (backend !== "running") return TODO;
		return done(dnsName ? `Connected as ${dnsName}` : "Connected");
	});
}

/** Under which features the messages of a group can come. */
const SENT_WITH: Record<
	Exclude<keyof typeof NOTIFICATION_GROUPS, "drop">,
	readonly string[]
> = {
	backups: ["settings.backups", "machines.backups", "docker.backups"],
	claude: ["terminal"],
	notes: ["notes"],
};

/** `features`: what this server has; a switch of something it has not sends nothing. */
export function pushFact(
	view: Read<{
		smtp: { user: string; passwordSet: boolean } | null;
		events: Partial<Record<NotificationEvent, boolean>>;
		push: { reachable: number };
	}>,
	features?: readonly string[],
): Fact {
	return fact(view, ({ smtp, events, push }) => {
		const sendable = (["backups", "claude", "notes"] as const)
			.filter(
				(group) =>
					features === undefined ||
					SENT_WITH[group].some((feature) => features.includes(feature)),
			)
			.flatMap((group) => NOTIFICATION_GROUPS[group]);
		if (
			sendable.length > 0 &&
			sendable.every((event) => events[event] === false) &&
			// Drop's are off until they are asked for: off says nothing, on is an alert
			!NOTIFICATION_GROUPS.drop.some((event) => events[event])
		)
			return { state: "todo", detail: "Every alert is switched off" };
		// only what a message could go out on now
		const devices = push.reachable;
		const to =
			devices === 0 ? null : `to ${devices} device${devices === 1 ? "" : "s"}`;
		if (smtp && (smtp.user === "" || smtp.passwordSet))
			return done(to ? `E-mail is set up, push ${to}` : "E-mail is set up");
		return to ? done(`Push ${to}`) : TODO;
	});
}

export function secondFactorFact(
	totp: Read<{ enabled: boolean }>,
	passkeys: Read<{ passkeys: readonly { works: boolean }[] }>,
): Fact {
	return either(
		fact(totp, ({ enabled }) =>
			enabled ? done("The authenticator app is on") : TODO,
		),
		fact(passkeys, (list) =>
			list.passkeys.some((key) => key.works)
				? done("A passkey is set up")
				: TODO,
		),
	);
}

export function cloudflareFact(
	status: Read<{
		configured: boolean;
		token: { valid: boolean } | null;
		tunnel: object | null;
	}>,
): Fact {
	// asked from what neod has stored: it knows what is set up, not whether the tunnel is connected right now
	return fact(status, ({ configured, token, tunnel }) =>
		configured && token?.valid && tunnel ? done("A tunnel is set up") : TODO,
	);
}

type Mounts = Read<
	readonly {
		spec?: { name: string };
		status: { state: string; onDemand?: boolean };
	}[]
>;

export function nasFact(mounts: Mounts): Fact {
	return fact(mounts, (list) => {
		const mounted = list.filter((m) => m.status.state === "mounted").length;
		if (mounted > 0)
			return done(
				mounted === 1 ? "1 share is mounted" : `${mounted} shares are mounted`,
			);
		// a share that mounts itself on first use may well work: nothing has looked
		return list.some((m) => m.status.onDemand) ? { state: "error" } : TODO;
	});
}

type Summary = {
	repository: {
		state: string;
		share: string | null;
		lastCheckOk: boolean | null;
	};
	counts: { protected: number; incomplete: number };
};

// both states have a current backup of a thing that is switched on, and so has a schedule
const isCurrent = (state: string) =>
	state === "protected" || state === "incomplete";
const currentOf = ({ counts }: Summary) => counts.protected + counts.incomplete;

/** No repository was ever set up, and something is backed up: machines can go to a plain folder on a share then. */
export const mayUseFolders = (summary: Summary): boolean =>
	(summary.repository.state === "no-share" ||
		summary.repository.state === "missing") &&
	currentOf(summary) > 0;

const NO_PLACE: Fact = {
	state: "todo",
	detail: "The place for backups is not ready",
};
const UNCHECKED: Fact = { state: "error" };

/** Whether one of these shares is mounted now. "ready" or "current" is what neod stored; the share is what can be seen. */
function onShare(
	mounts: Mounts,
	names: readonly (string | null)[],
	then: () => Fact,
): Fact {
	if (mounts === "off") return UNCHECKED;
	return fact(mounts, (list) =>
		list.some(
			(m) =>
				m.status.state === "mounted" &&
				m.spec !== undefined &&
				names.includes(m.spec.name),
		)
			? then()
			: UNCHECKED,
	);
}

const scheduled = (n: number, one: string, many: string): Fact =>
	done(
		n === 1
			? `1 ${one} is backed up on a schedule`
			: `${n} ${many} are backed up on a schedule`,
	);

export function backupsFact(
	summary: Read<Summary>,
	mounts: Mounts,
	items: Read<
		readonly {
			kind: string;
			state: string;
			target?: { mount: string } | null;
		}[]
	>,
): Fact {
	return fact(summary, (data) => {
		const { repository } = data;
		if (mayUseFolders(data))
			return fact(items, (list) => {
				const folders = list.flatMap((item) =>
					item.kind === "machine" && isCurrent(item.state) && item.target
						? [item.target.mount]
						: [],
				);
				if (folders.length === 0) return NO_PLACE;
				return onShare(mounts, folders, () =>
					scheduled(folders.length, "machine", "machines"),
				);
			});
		if (repository.state !== "ready" || repository.lastCheckOk === false)
			return NO_PLACE;
		const things = currentOf(data);
		return onShare(mounts, [repository.share], () => {
			if (things === 0)
				return {
					state: "todo",
					detail: "The place is ready, there is no current scheduled backup",
				};
			return scheduled(things, "thing", "things");
		});
	});
}

/** The words of each step and where "Set up" goes. */
export const STEPS: Record<
	ChecklistId,
	{ title: string; desc: string; href: string }
> = {
	"security-updates": {
		title: "Automatic security updates",
		desc: "Debian's fixes install by themselves",
		href: "/maintenance/auto-update",
	},
	names: {
		title: "HTTPS names",
		desc: "Open neod by a name, with a certificate",
		href: "/settings/names",
	},
	tailscale: {
		title: "Tailscale",
		desc: "Reach neod away from home. Needs a Tailscale account",
		href: "/settings/tailscale",
	},
	push: {
		title: "Alerts",
		desc: "An e-mail or a push when this server needs you",
		href: "/settings/notifications",
	},
	"second-factor": {
		title: "Two-factor or a passkey",
		desc: "A second proof when you sign in",
		href: "/settings/sign-in",
	},
	cloudflare: {
		title: "Public addresses (Cloudflare)",
		desc: "Publish apps under your own domain",
		href: "/settings/cloudflare",
	},
	nas: {
		title: "A NAS share",
		desc: "Keep files and backups on a NAS",
		href: "/disk/nas",
	},
	backups: {
		title: "Backups",
		desc: "Back up to a disk or a NAS",
		href: "/backups/storage",
	},
};

export type Item = {
	id: ChecklistId;
	tier: ChecklistTier;
	status: "done" | "todo" | "skipped" | "error" | "loading";
	/** What was found, of a step that is done; what is missing, of an open one. */
	detail?: string;
};

/** The steps as drawn: without those that are not there on this server; a skipped one is skipped while it is open. */
export function buildChecklist(
	facts: Record<ChecklistId, Fact>,
	skipped: readonly ChecklistId[],
): Item[] {
	return CHECKLIST_ITEMS.flatMap(({ id, tier }): Item[] => {
		const found = facts[id];
		if (found.state === "unavailable") return [];
		if (found.state === "done")
			return [{ id, tier, status: "done", detail: found.detail }];
		const status =
			found.state === "todo" && skipped.includes(id) ? "skipped" : found.state;
		const detail = found.state === "todo" ? found.detail : undefined;
		return [{ id, tier, status, ...(detail !== undefined && { detail }) }];
	});
}

/** "N of M done" of the recommended steps: one that could not be checked, or is still asked about, is not done. */
export function progress(items: readonly Item[]) {
	const counted = items.filter((i) => i.tier === "recommended");
	return {
		done: counted.filter((i) => i.status === "done").length,
		open: counted.filter((i) => i.status === "todo").length,
		total: counted.length,
	};
}

/** The number beside the sidebar's row: the steps that wait. */
export const pendingCount = (items: readonly Item[]) => progress(items).open;
