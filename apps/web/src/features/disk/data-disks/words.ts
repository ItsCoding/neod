import {
	DATA_SLOTS,
	type DataDiskList,
	type DataDiskUser,
	type DataDiskView,
	type DataSlot,
	dataDiskByHand,
	forgetDiskCommand,
} from "@neo/shared";
import type { BadgeKind } from "@/components/ui/badge";
import { stackHref } from "@/features/docker/format";

// What the card of a data disk says in each state: plain words, what waits for the disk, and what to do.

export interface DiskWords {
	chip: { kind: BadgeKind; text: string };
	/** What is the matter. */
	lead?: string;
	/** What the owner can do. */
	todo?: string;
	/** The way out when that does not help, with the command for the terminal of the server. */
	last?: { text: string; command: string };
	/** Something is wrong, and what keeps things on the disk waits for it. */
	bad?: boolean;
}

export function diskWords(disk: DataDiskView, seen: string | null): DiskWords {
	const lastSeen = seen ? ` neod last saw it ${seen}.` : "";
	const last = {
		text: "If the disk is broken for good: look at the old copies and backups of what was on it first, and set that up again or restore it. Take the disk off the list last, and set up no new disk before that. This does it in the terminal of the server, and says first what still has its things on the disk:",
		command: forgetDiskCommand(disk.slot),
	};
	if (disk.connecting)
		return {
			chip: { kind: "info", text: "Being checked" },
			lead: "The disk is being connected. It may be looked through first, which can take some minutes on a large disk.",
		};
	switch (disk.state) {
		case "ready":
			return { chip: { kind: "success", text: "Connected" } };
		case "preparing":
			return {
				chip: { kind: "info", text: "Being set up" },
				lead: "Do not unplug the disk. You can leave this page.",
			};
		case "stopped":
			if (disk.driveId === null && disk.comesBack)
				return {
					chip: { kind: "neutral", text: "Not plugged in" },
					lead: "It was ejected, and it is not connected to this server now.",
					todo: "Plug it in: neod connects it by itself.",
				};
			return disk.driveId === null
				? {
						chip: { kind: "neutral", text: "Not plugged in" },
						lead: "You took it out of use, and it is not connected to this server now.",
						todo: "Plug it in, then press Use again.",
					}
				: {
						chip: { kind: "neutral", text: "Stopped" },
						lead: "You took it out of use. neod does not connect it before you press Use again.",
					};
		case "missing":
			return {
				chip: { kind: "error", text: "Missing" },
				lead: `The disk is not there.${lastSeen}`,
				todo: "Check its cable and power, then press Look again. neod also notices by itself when it is back, and starts what waits for it.",
				last,
				bad: true,
			};
		case "failed":
			return disk.locked
				? {
						chip: { kind: "error", text: "Locked" },
						lead: "The disk is there, but neod could not open it: it is encrypted, and this server's key for it does not work or is gone.",
						todo: "Press Look again. If it stays locked, take it off in the terminal of the server and use it again with its recovery key. The page about disks in neod's docs says how.",
						last: {
							text: "This takes it off. The files on it are not changed:",
							command: last.command,
						},
						bad: true,
					}
				: {
						chip: { kind: "error", text: "Not connected" },
						lead: "The disk is there, but neod could not connect it. It may have errors.",
						todo: "Press Look again; a restart of the server tries it too. If it fails again, look at Health details: the drive may be broken. neod does not repair disks.",
						last,
						bad: true,
					};
		case "read-only":
			return {
				chip: { kind: "error", text: "Read only" },
				lead: "The disk had errors, and nothing new is saved on it. Some or all of your files can still be read.",
				todo: "Copy what you need to another place while that works, then look at Health details. If this happens again, replace the drive.",
				bad: true,
			};
		case "wrong":
			return {
				chip: { kind: "error", text: "Wrong disk" },
				lead: `Another disk is in the place of ${disk.name}. neod does not use it and has written nothing to it.`,
				todo: `Connect ${disk.name} again, then press Look again.`,
				bad: true,
			};
		case "errors":
			return {
				chip: { kind: "error", text: "Errors" },
				lead: "The disk had errors, and neod cannot read it now.",
				// "Look again" would find it connected and change nothing
				todo: `Restart the server: that connects the disk anew. When nothing uses the disk, you can press Stop using, then Use again instead. If neither helps, copy what can still be read off it in the terminal of the server: its files are at ${disk.path}. Then look at Health details: the drive may be broken.`,
				last,
				bad: true,
			};
		case "not-set-up":
			return {
				chip: { kind: "error", text: "Not set up here" },
				lead: "neod remembers this disk, but this system does not connect it. That happens after the system was installed again.",
				todo: "Run this in the terminal of the server. It changes nothing on the disk.",
				bad: true,
			};
		case "not-finished":
			return {
				chip: { kind: "warn", text: "Not finished" },
				lead: "Setting up this disk was cut off, so it cannot be used yet.",
				todo:
					disk.driveId === null
						? "Connect the drive to set it up again, or take it off the list."
						: "Set it up again. neod looks at it first and shows you what is on it.",
			};
		case "unreadable":
			return {
				chip: { kind: "error", text: "Cannot be read" },
				lead: dataDiskByHand(disk.slot),
				bad: true,
			};
		default:
			// neod was updated under an open page and says something that page has no words for
			return {
				chip: { kind: "neutral", text: "Not known" },
				lead: "neod says something about this disk that this page does not know yet. Reload this page.",
			};
	}
}

/** Its line on the card and in a dialog: what it is called and where it opens. */
export function userLink(user: DataDiskUser): {
	name: string;
	href: string | null;
	what: string;
} {
	const { kind, name } = user;
	if (kind === "drop")
		return { name, href: "/drop/settings", what: "keeps its files here" };
	if (kind === "docker")
		// further down on the same page (`showDockerImages`)
		return { name, href: null, what: "are on it, and every app needs them" };
	if (kind === "machine")
		// the sentence for "neod cannot see the machines now" is no name
		return {
			name,
			href: name.includes(" ") ? null : `/machines/${encodeURIComponent(name)}`,
			what: "has a disk here",
		};
	const stack = name.startsWith("stack ") ? name.slice(6) : null;
	return {
		name: stack ?? name,
		href: stack ? stackHref(stack) : "/docker/containers",
		what: "keeps data here",
	};
}

/** What waits for a disk that is away, in one sentence; null when nothing does. */
export function waitingText(users: readonly DataDiskUser[]): string | null {
	const of = (kind: DataDiskUser["kind"]) =>
		users.filter((u) => u.kind === kind).map((u) => userLink(u).name);
	const list = (names: string[]) =>
		names.length < 3
			? names.join(" and ")
			: `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
	const parts: string[] = [];
	const apps = of("app");
	const machines = of("machine");
	if (of("docker").length > 0)
		parts.push("Docker's images are on it, so no app runs");
	else if (apps.length > 0)
		parts.push(
			`${list(apps)} ${apps.length === 1 ? "is" : "are"} stopped until it is back`,
		);
	if (machines.length > 0)
		parts.push(
			`${list(machines)} ${machines.length === 1 ? "does" : "do"} not start without it`,
		);
	if (of("drop").length > 0) parts.push("Drop is off");
	return parts.length > 0 ? `${parts.join(". ")}.` : null;
}

/**
 * Where the next disk goes: the place of an encrypted one that waits to be set up here again, else the first free one. Null when
 * every place is taken.
 */
export function placeFor(list: DataDiskList): DataSlot | null {
	const waiting = list.disks.find(
		(d) => d.encrypted && d.state === "not-set-up",
	);
	const taken = new Set([
		...list.disks.map((d) => d.slot),
		...list.leftovers.map((l) => l.slot),
		...list.unreadable,
	]);
	return waiting?.slot ?? DATA_SLOTS.find((s) => !taken.has(s)) ?? null;
}
