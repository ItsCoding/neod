import type {
	BackupItemView,
	BackupRunView,
	ItemRunsInput,
	RepositoryState,
} from "@neo/shared";
import type { NotifyEvent } from "../../notify/service.js";

// Backup events become notifications (B7, spec 6a): a backup that turned failed, overdue or never (once the repository exists), the
// repository that cannot be reached while backups are due, the weekly check that failed. The items layer already says what is
// wrong now (`list()` and the repository's facts), so this looks at the conditions that are on and `NotifyService.reconcile`
// turns them into one message per change, a reminder after 24 hours and at most 20 per hour. `ItemsService.onEvent` only makes
// it look sooner than the next tick.

export interface NotifyItemsPort {
	list(): BackupItemView[];
	runs(input: ItemRunsInput): BackupRunView[];
	onEvent(
		listener: (event: {
			type: "run-finished" | "state-changed";
			state: string;
			run: { result: string } | null;
		}) => void,
	): () => void;
	deps: {
		restic?:
			| {
					facts(): Promise<{
						state: RepositoryState;
						lastCheckOk: boolean | null;
					}>;
			  }
			| undefined;
	};
}

export interface NotifyReconciler {
	reconcile(events: NotifyEvent[], opts?: { prefix?: string }): Promise<void>;
}

export interface AttachNotifyOptions {
	items: NotifyItemsPort;
	notify: NotifyReconciler;
	/** How often the conditions are looked at (default 5 minutes). */
	tickMs?: number;
	/** How often the repository's facts are read without an event (default 6 hours; they cost a look at the share). */
	repositoryMs?: number;
	/** The first look after start (default 30 s, when the items layer has taken its first poll). */
	startMs?: number;
	/** Waits this long after an event so a burst is one look (default 2 s). */
	settleMs?: number;
	onError?: (what: string, error: unknown) => void;
}

const clip = (text: string, max: number): string =>
	text.length <= max ? text : `${text.slice(0, max - 1)}…`;

const itemHref = (id: string) => `/backups/item/${id}`;

/** Starts watching. The returned `detach` stops the timers and the subscription; `look` runs one evaluation now (tests). */
export function attachItemsNotify(options: AttachNotifyOptions): {
	detach(): void;
	look(refreshRepository?: boolean): Promise<void>;
} {
	const { items, notify } = options;
	let repo: { state: RepositoryState; lastCheckOk: boolean | null } | null =
		null;
	let looking: Promise<void> = Promise.resolve();

	const errorOf = (id: string): string | null =>
		items
			.runs({ itemId: id, kinds: ["backup"], limit: 5 })
			.find((r) => r.result !== "running")?.error ?? null;

	async function evaluate(refreshRepository: boolean): Promise<void> {
		if (refreshRepository && items.deps.restic) {
			try {
				const f = await items.deps.restic.facts();
				repo = { state: f.state, lastCheckOk: f.lastCheckOk };
			} catch {
				repo = { state: "unreachable", lastCheckOk: repo?.lastCheckOk ?? null };
			}
		}
		const views = items.list();
		const events: NotifyEvent[] = [];
		const unreachable = repo?.state === "unreachable";
		const exists = repo !== null && (repo.state === "ready" || unreachable);
		// the iCloud archive does not go into the repository: it says what is wrong with it whether that can be reached or not
		const trouble = views.some(
			(v) =>
				v.kind !== "icloud" &&
				v.enabled &&
				(v.state === "failed" || v.state === "overdue"),
		);
		if (unreachable && trouble)
			events.push({
				key: "backup.repository-unreachable:repository",
				kind: "backup.repository-unreachable",
				title: "The backup repository cannot be reached",
				body: "The share with the backups is not available, so backups cannot run. They continue when it is back.",
				href: "/backups/storage",
			});
		if (repo?.lastCheckOk === false)
			events.push({
				key: "backup.check-failed:repository",
				kind: "backup.check-failed",
				title: "The weekly check of the backup repository failed",
				body: "The check found a problem in the repository. Open Storage for details.",
				href: "/backups/storage",
			});
		// while the share is away, every item would fail for the same reason: the one message above says it
		for (const v of views) {
			const self = v.kind === "neo";
			const cloud = v.kind === "icloud";
			if (unreachable && !cloud) continue;
			if (v.state === "signin")
				events.push({
					key: `backup.failed:${v.id}`,
					kind: "backup.failed",
					title: "iCloud needs you to sign in",
					body: clip(
						`${errorOf(v.id) ?? "Apple asks for a new sign-in."} Nothing is copied until then.`,
						500,
					),
					href: itemHref(v.id),
				});
			else if (v.state === "failed")
				events.push({
					key: `backup.failed:${v.id}`,
					kind: "backup.failed",
					title: self
						? "The backup of neod itself failed"
						: clip(`The backup of ${v.name} failed`, 150),
					body: clip(
						`${errorOf(v.id) ?? "The backup did not finish."} ${cloud ? "What was copied before is still in the archive." : "The last good backup, if there is one, is still in the repository."}`,
						500,
					),
					href: itemHref(v.id),
				});
			else if (v.state === "overdue")
				events.push({
					key: `backup.overdue:${v.id}`,
					kind: "backup.overdue",
					title: self
						? "The backup of neod itself is overdue"
						: clip(`The backup of ${v.name} is overdue`, 150),
					body: "It was due more than two hours ago and has not started.",
					href: itemHref(v.id),
				});
			else if (v.state === "never" && v.enabled && exists)
				events.push({
					key: `backup.never:${v.id}`,
					kind: "backup.never",
					title: self
						? "neod itself has never been backed up"
						: clip(`${v.name} has never been backed up`, 150),
					body: "Backups are on, but no backup has finished yet. Back it up now to be sure it works.",
					href: itemHref(v.id),
				});
		}
		await notify.reconcile(events, { prefix: "backup." });
	}

	const look = (refreshRepository = false): Promise<void> => {
		const next = looking.then(() => evaluate(refreshRepository));
		looking = next.catch((error) => options.onError?.("notifications", error));
		return looking;
	};

	let settle: ReturnType<typeof setTimeout> | undefined;
	const off = items.onEvent((event) => {
		const bad =
			event.state === "failed" ||
			event.state === "overdue" ||
			event.run?.result === "failed" ||
			event.run?.result === "interrupted";
		clearTimeout(settle);
		settle = setTimeout(() => void look(bad), options.settleMs ?? 2000);
		settle.unref();
	});
	const first = setTimeout(() => void look(true), options.startMs ?? 30_000);
	first.unref();
	let lastRepo = Date.now();
	const tick = setInterval(() => {
		const refresh =
			Date.now() - lastRepo >= (options.repositoryMs ?? 6 * 3_600_000);
		if (refresh) lastRepo = Date.now();
		void look(refresh);
	}, options.tickMs ?? 300_000);
	tick.unref();

	return {
		detach() {
			off();
			clearTimeout(settle);
			clearTimeout(first);
			clearInterval(tick);
		},
		look,
	};
}
