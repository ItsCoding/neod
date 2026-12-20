import type { BackupItemKind } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import {
	defaultsKey,
	NAS_SHARES_HREF,
	NO_SHARE_REASON,
	useBackupShares,
	usesFolder,
	useVmDestination,
} from "@/features/backups/shared";
import { useAppHost } from "@/features/native/app-host";
import { RootTabs } from "@/features/native/RootTabs";
import { type ScreenAction, useScreen } from "@/features/native/ScreenChrome";
import { trpcClient } from "@/lib/trpc";
import { backupsNav } from "../app-nav";
import { useSummary } from "../queries";
import "../backups.css";

export type BackupsRootId = "overview" | "timeline" | "storage" | "settings";

const SUBTITLE: Record<BackupsRootId, string> = {
	overview: "What is protected, since when and how to get it back",
	timeline: "Every backup run of every item, by day",
	storage:
		"The repository, the space on the share and how to restore without neod",
	settings: "Defaults, schedules and what each stack backs up",
};

/** Why backups, restores and checks cannot run now, or null: the share of the repository is not mounted. */
export function useBackupBlocker(): string | null {
	const summary = useSummary();
	if (summary.data?.repository.state === "unreachable") {
		const share = summary.data.repository.share;
		return `The backup share${share ? ` ${share}` : ""} is not mounted.`;
	}
	return null;
}

export type Gate = {
	blocker: string | null;
	noRepository: boolean;
	/** Machine backups go to a plain folder (no repository was ever set up): they need no repository. */
	folderRoute: boolean;
	/** On that route: why no machine can save yet (there is no share for backups at all), or null. */
	folderBlock: string | null;
	/** On that route: the defaults have no share and folder, so a machine that has none of its own cannot save yet; or null. */
	folderDefaultsBlock: string | null;
};

/** What stops actions now: the share is down (a reason), or there is no repository yet. */
export function useGate(): Gate {
	const summary = useSummary();
	const destination = useVmDestination();
	const shares = useBackupShares();
	const folderRoute = usesFolder(destination.data);
	const defaults = useQuery({
		queryKey: defaultsKey,
		enabled: folderRoute,
		queryFn: () => trpcClient.backups.defaults.get.query(),
	});
	const state = summary.data?.repository.state;
	return {
		blocker: useBackupBlocker(),
		noRepository: state === "missing" || state === "no-share",
		folderRoute,
		folderBlock:
			folderRoute && shares.data?.length === 0 ? NO_SHARE_REASON : null,
		folderDefaultsBlock:
			folderRoute && defaults.data && !defaults.data.target
				? "Choose the share and folder of this machine on its Schedule tab (or for all machines in Settings › Machines) first."
				: null,
	};
}

/** The share blocker for a kind: the iCloud archive does not use the repository, so an unreachable one does not stop it. */
export const blockerFor = (
	gate: Pick<Gate, "blocker">,
	kind: BackupItemKind,
): string | null => (kind === "icloud" ? null : gate.blocker);

/**
 * Whether a backup of this kind needs the repository that does not exist yet: machines on the plain folder route and the iCloud
 * archive do not.
 */
export const needsRepository = (
	gate: Pick<Gate, "noRepository" | "folderRoute">,
	kind: BackupItemKind,
): boolean =>
	kind !== "icloud" &&
	gate.noRepository &&
	!(kind === "machine" && gate.folderRoute);

/**
 * Why a backup of this kind cannot start for want of a place to save to (the repository, or the folder of a machine), or null.
 * `target` is the share and folder the item itself has (a machine's own, else the defaults'): one that has it is not held back by
 * defaults that were never chosen.
 */
export const runBlock = (
	gate: Pick<Gate, "noRepository" | "folderRoute" | "folderBlock"> &
		Partial<Pick<Gate, "folderDefaultsBlock">>,
	kind: BackupItemKind,
	target?: unknown,
): string | null =>
	kind === "machine" && gate.folderRoute
		? (gate.folderBlock ?? (target ? null : (gate.folderDefaultsBlock ?? null)))
		: needsRepository(gate, kind)
			? "Create the repository in Storage first."
			: null;

/** The banner of a share that is down: what stops, and where to look. */
export function ShareBanner() {
	const summary = useSummary();
	const go = useGo();
	const repo = summary.data?.repository;
	if (repo?.state !== "unreachable") return null;
	return (
		<Banner
			kind="error"
			title="The backup share is not mounted"
			action={
				<Button size="sm" icon="hard-drive" onClick={() => go(NAS_SHARES_HREF)}>
					Open Disk
				</Button>
			}
		>
			{repo.share ? `The share ${repo.share} is not mounted. ` : ""}Backups,
			restores and checks cannot run until it is. Scheduled backups are skipped
			meanwhile.
		</Banner>
	);
}

/**
 * The frame of every root of the app (and, with `current` left out, of the item pages). Inside the native shell the title bar or
 * navigation bar carries the title and the actions and the sidebar or the pills carry the roots; a window too narrow for its
 * sidebar and the classic layout get the root tabs here, and the page's own header.
 */
export function BackupsFrame({
	current,
	title,
	subtitle,
	actions = [],
	children,
}: {
	current?: BackupsRootId;
	title?: string;
	subtitle?: string;
	actions?: ScreenAction[];
	children: ReactNode;
}) {
	const host = useAppHost();
	const label =
		title ?? backupsNav.roots.find((r) => r.id === current)?.label ?? "Backups";
	const sub = subtitle ?? (current ? SUBTITLE[current] : undefined);
	useScreen(
		host
			? {
					title: host.kind === "window" && current ? "Backups" : label,
					...(sub ? { subtitle: sub } : {}),
					actions,
				}
			: null,
	);
	const ownTabs =
		current !== undefined &&
		(host === null || (host.kind === "window" && !host.wide));
	return (
		<div className="bk" data-section={current ?? "item"}>
			{host?.kind === "phone" || current === undefined ? null : (
				<PageHeader
					title={label}
					{...(sub ? { subtitle: sub } : {})}
					primary={
						host === null
							? actions.map((a) => (
									<Button
										key={a.id}
										variant={a.primary ? "primary" : "secondary"}
										icon={a.icon}
										disabled={a.disabled}
										onClick={a.onSelect}
									>
										{a.label}
									</Button>
								))
							: undefined
					}
				/>
			)}
			{ownTabs && current ? (
				<RootTabs nav={backupsNav} current={current} />
			) : null}
			<div className="bk-body">
				<ShareBanner />
				{children}
			</div>
		</div>
	);
}
