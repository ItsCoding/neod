import type { AttentionItem } from "@neo/shared";

// Home's item about the backup of the disk's LUKS header (review 5, I5), shown only while the state lock is configured. The copy on
// the NAS is what saves the data when the header on the disk is damaged, so Home asks for it when
//   - the root CLI left its marker (a keyslot changed and no new copy has been read back from the share since), or
//   - the share of the Docker backups holds no copy at all.
// A share that looks empty may just be down (neo cannot tell an unmounted folder from an empty share): then nothing is said.

export const HEADER_WATCH_FIRST_MS = 90_000;
export const HEADER_WATCH_INTERVAL_MS = 10 * 60_000;
const HREF = "/backups";
const COMMAND = "sudo neo-unlock header-backup";

export interface HeaderWatchDeps {
	/** The share of the Docker backups (where the copies are kept), or null while none is set up. */
	mount: () => Promise<string | null>;
	/** How many header copies that share holds. */
	copies: (mount: string) => Promise<number>;
	/** Whether the root CLI's marker file exists. */
	pending: () => Promise<boolean>;
	/** Whether the host is encrypted right now (asked at every look); absent: always. Not encrypted: no item. */
	enabled?: () => boolean;
	/** Whether the share's top folder lists anything (an unmounted share is an empty folder). */
	shareHasFiles: (mount: string) => Promise<boolean>;
	log: { warn: (o: object, m: string) => void };
	setTimer?: (fn: () => void, ms: number) => unknown;
	setRepeat?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (t: unknown) => void;
}

export class HeaderBackupWatch {
	private items: AttentionItem[] | null = null;
	private timers: unknown[] = [];
	private running: Promise<void> = Promise.resolve();
	constructor(private readonly d: HeaderWatchDeps) {}

	run(): Promise<void> {
		const next = this.running.then(async () => {
			try {
				this.items = await this.look();
			} catch {
				// keep the last answer: a database that is busy for a moment is not news
				this.d.log.warn({}, "the header backup check could not run");
			}
		});
		this.running = next;
		return next;
	}

	private async look(): Promise<AttentionItem[]> {
		if (this.d.enabled && !this.d.enabled()) return [];
		if (await this.d.pending())
			return [
				{
					id: "state-lock-header-owed",
					level: "warn",
					title: "The disk's header has no new backup since its keys changed",
					detail: `The copy on the NAS is out of date or was not written. Run \`${COMMAND}\` on the NUC.`,
					href: HREF,
				},
			];
		const mount = await this.d.mount();
		if (mount === null)
			return [
				{
					id: "state-lock-header-none",
					level: "warn",
					title: "No backup of the disk's header",
					detail: `A damaged header would make the data unreadable for good. Set up the backup repository (Backups, Docker), then run \`${COMMAND}\` on the NUC.`,
					href: HREF,
				},
			];
		if ((await this.d.copies(mount)) > 0) return [];
		if (!(await this.d.shareHasFiles(mount))) return [];
		return [
			{
				id: "state-lock-header-none",
				level: "warn",
				title: "No backup of the disk's header on the NAS",
				detail: `The share ${mount} holds no copy. A damaged header would make the data unreadable for good: run \`${COMMAND}\` on the NUC.`,
				href: HREF,
			},
		];
	}

	attention(): AttentionItem[] {
		if (this.d.enabled && !this.d.enabled()) return [];
		return this.items ?? [];
	}

	start(): void {
		const once = this.d.setTimer ?? ((f, m) => setTimeout(f, m).unref());
		const every = this.d.setRepeat ?? ((f, m) => setInterval(f, m).unref());
		this.timers.push(once(() => void this.run(), HEADER_WATCH_FIRST_MS));
		this.timers.push(every(() => void this.run(), HEADER_WATCH_INTERVAL_MS));
	}

	stop(): void {
		const clear =
			this.d.clearTimer ??
			((t) => {
				clearTimeout(t as NodeJS.Timeout);
				clearInterval(t as NodeJS.Timeout);
			});
		for (const t of this.timers) clear(t);
		this.timers = [];
	}
}
