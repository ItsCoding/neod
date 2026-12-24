import {
	type AttentionItem,
	type BackupItemKind,
	type BackupItemView,
	NEO_ITEM_ID,
} from "@neo/shared";
import { isOverLimit } from "../servers/volumes.js";

// Home items from the items layer (spec section 8 item 6): a failed backup is an error, overdue, incomplete and never backed up are warnings,
// neo itself never backed up or failed is an error, and with no repository at all one warning says neo has no copy. The failed and
// overdue items of the VM engine and the Docker service are gone: this is the one place that says it, so nothing is told twice.

const HREF_FILTER = (
	state: "never" | "failed" | "overdue" | "incomplete" | "off",
) => `/backups?filter=${state}`;
const itemHref = (id: string) => `/backups/item/${id}`;

const clip = (text: string, max: number): string =>
	text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** How a group of never-backed-up items is called in "N machines have never been backed up". */
const NEVER_LABEL: Record<
	BackupItemKind,
	{ one: string; many: string } | null
> = {
	neo: null,
	machine: { one: "machine", many: "machines" },
	stack: { one: "stack", many: "stacks" },
	"host-folders": { one: "folder set", many: "folder sets" },
	"server-folders": { one: "server folder", many: "server folders" },
	"server-project": { one: "server project", many: "server projects" },
	"server-container": { one: "server container", many: "server containers" },
	icloud: { one: "iCloud account", many: "iCloud accounts" },
};

export interface ItemsAttentionInput {
	items: BackupItemView[];
	/** The error of the newest finished run, per item (for the ones that failed). */
	errorOf: (itemId: string) => string | null;
	/** How many files the newest finished backup run of the item left out because they could not be read (0: none, or it failed). */
	warningsOf?: (itemId: string) => number;
	/** A repository exists (a share and a made repository): the reason neo's own backup can run at all. */
	repositoryConfigured: boolean;
}

export function itemsAttention(input: ItemsAttentionInput): AttentionItem[] {
	const out: AttentionItem[] = [];
	const never = new Map<BackupItemKind, string[]>();
	for (const item of input.items) {
		if (item.state === "signin") {
			out.push({
				id: `backup-signin:${item.id}`,
				level: "error",
				title: "iCloud needs you to sign in",
				detail: clip(
					`${input.errorOf(item.id) ?? "Apple asks for a new sign-in."} Nothing is copied until then.`,
					500,
				),
				href: itemHref(item.id),
			});
		} else if (item.state === "incomplete" && item.kind === "icloud") {
			out.push({
				id: `backup-incomplete:${item.id}`,
				level: "warn",
				title: "Some items of iCloud could not be saved",
				detail: clip(
					`Everything else is in the archive. Not saved: ${(item.missing ?? []).join(", ")}`,
					500,
				),
				href: itemHref(item.id),
			});
		} else if (item.state === "failed") {
			const error = input.errorOf(item.id);
			out.push({
				id: `backup-failed:${item.id}`,
				level: "error",
				title:
					item.kind === "neo"
						? "The backup of neod itself failed"
						: `The backup of ${item.name} failed`,
				detail: clip(
					`${error ?? "The backup did not finish."} ${item.kind === "icloud" ? "What was copied before is still in the archive." : "The last good backup, if there is one, is still in the repository."}`,
					500,
				),
				href: itemHref(item.id),
			});
		} else if (item.state === "overdue") {
			out.push({
				id: `backup-overdue:${item.id}`,
				level: "warn",
				title:
					item.kind === "neo"
						? "The backup of neod itself is overdue"
						: `The backup of ${item.name} is overdue`,
				detail: "It was due more than two hours ago and has not started.",
				href: itemHref(item.id),
			});
		} else if (
			item.state === "incomplete" &&
			(item.kind === "server-project" ||
				item.kind === "server-container" ||
				item.kind === "server-folders" ||
				(item.missingGone?.length ?? 0) > 0)
		) {
			// of another server, and of a stack with a volume that is not there: what cannot be copied, and what only waits for the
			// next backup, are two different things to do
			const gone = item.missingGone ?? [];
			// what did not fit into the item has no switch to turn off
			const over = gone.filter(isOverLimit);
			const lost = gone.filter((p) => !isOverLimit(p));
			const waiting = (item.missing ?? []).filter((p) => !gone.includes(p));
			out.push({
				id: `backup-incomplete:${item.id}`,
				level: "warn",
				title:
					gone.length > 0
						? `Part of ${item.name} is not being backed up`
						: `Part of ${item.name} is waiting for its next backup`,
				detail: clip(
					[
						...(lost.length > 0
							? [
									`Cannot be copied: ${lost.join("; ")}. Switch it off under What is included if it is meant to be gone.`,
								]
							: []),
						...(over.length > 0 ? [`Not included: ${over.join("; ")}.`] : []),
						...(waiting.length > 0
							? [
									`The next backup takes what is new, switched on or replaced since the last one: ${waiting.join("; ")}. Back it up now to be sure.`,
								]
							: []),
					].join(" "),
					500,
				),
				href: itemHref(item.id),
			});
		} else if (item.state === "incomplete") {
			// not late and not failed: a part that was switched on is not in the newest backup. A calm warning on Home, never a reminder.
			out.push({
				id: `backup-incomplete:${item.id}`,
				level: "warn",
				title: `Part of the backup of ${item.name} is not there yet`,
				detail: clip(
					`Some parts are missing from the last backup: ${(item.missing ?? []).join(", ") || "a part that is switched on"}. The next backup takes them; back it up now to be sure.`,
					500,
				),
				href: itemHref(item.id),
			});
		} else if (item.state === "never") {
			if (item.kind === "neo") {
				// no repository at all is one calm warning; with one, neo having no copy is an error
				out.push(
					input.repositoryConfigured
						? {
								id: `backup-never:${NEO_ITEM_ID}`,
								level: "error",
								title: "neod itself has never been backed up",
								detail:
									"If this host is lost, its settings and data are lost with it. Turn on backups for neod and back it up now.",
								href: itemHref(item.id),
							}
						: {
								id: "backups-not-set-up",
								level: "warn",
								title: "Backups are not set up: neod itself has no copy",
								detail:
									"Choose a share and make the backup repository (Backups › Storage), then neod and your other items can be backed up.",
								href: "/backups/storage",
							},
				);
			} else {
				const list = never.get(item.kind) ?? [];
				list.push(item.name);
				never.set(item.kind, list);
			}
		}
	}
	// a backup that went through but left files out: a calm warning until a run that copies everything
	for (const item of input.items) {
		const n = input.warningsOf?.(item.id) ?? 0;
		if (n <= 0 || item.state === "failed") continue;
		// neod's own backup has one such thing: Memory's conversations
		if (item.kind === "neo") {
			out.push({
				id: `backup-warnings:${item.id}`,
				level: "warn",
				title: "Backup of neod is not complete",
				detail:
					"Conversations of Memory are missing in the latest backup. The newest backup that has all of them is kept; the next run that can read them takes them again.",
				href: itemHref(item.id),
			});
			continue;
		}
		out.push({
			id: `backup-warnings:${item.id}`,
			level: "warn",
			title: clip(
				`Backup of ${item.name}: ${n} ${n === 1 ? "file was" : "files were"} not copied (could not be read, or changed while being copied)`,
				300,
			),
			detail: `The previous copy of ${n === 1 ? "it" : "them"}, if any, is kept. Files deleted on the server stay in the backup until a run without skipped files. Open the backup to see which files.`,
			href: itemHref(item.id),
		});
	}
	for (const [kind, names] of never) {
		const label = NEVER_LABEL[kind];
		if (!label) continue;
		const n = names.length;
		out.push({
			id: `backups-never:${kind}`,
			level: "warn",
			title: clip(
				`${n} ${n === 1 ? label.one : label.many} ${n === 1 ? "has" : "have"} never been backed up: ${names.join(", ")}`,
				300,
			),
			detail: "Turn on backups for them in Backups and back them up now.",
			href: HREF_FILTER("never"),
		});
	}
	return out;
}
