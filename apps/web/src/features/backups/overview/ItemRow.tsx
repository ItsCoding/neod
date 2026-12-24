import type { BackupItemView } from "@neo/shared";
import clsx from "clsx";
import type { KeyboardEvent, MouseEvent } from "react";
import { ColourDot } from "@/components/ColourDot";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { useMachineColourByName } from "@/features/machines/useMachineColours";
import { useICloud } from "../icloud/queries";
import { savedLine } from "../icloud/saved";
import { useRuns } from "../queries";
import { SERVER_GONE_RESTORE, useServerRemoved } from "../servers/queries";
import { blockerFor, runBlock } from "../shell/BackupsFrame";
import { formatBytes, timeAgo, useZone } from "../shell/format";
import { RunningLine } from "../shell/job-progress";
import { KIND_LABEL, SPACE_HINT, STATE_LABEL } from "../shell/model";
import { itemHref } from "../shell/nav";
import { KindTile, StateBadge, Strip } from "../shell/parts";

/** The text under the name for a failed item: when the newest run failed, and the last good backup. */
function FailedNewest({ item }: { item: BackupItemView }) {
	const failures = useRuns({
		itemId: item.id,
		results: ["failed", "interrupted"],
		limit: 1,
	});
	const failure = failures.data?.[0];
	return (
		<>
			<b className="bad-t">
				Failed{failure ? ` ${timeAgo(failure.startedAt)}` : ""}
			</b>
			<span title={failure?.error ?? undefined}>
				{item.newest
					? `Last good: ${timeAgo(item.newest.at)} · ${formatBytes(item.newest.bytes)}`
					: "Nothing good in the repository yet"}
			</span>
		</>
	);
}

/** What the last iCloud copy saved, in a few words ("12,960 pictures · 5,204 files"); empty for any other item or before a summary. */
function useSavedLine(item: BackupItemView): string {
	const icloud = useICloud(item.kind === "icloud");
	return item.kind === "icloud"
		? savedLine(icloud.data?.account?.lastRun?.summary)
		: "";
}

/** The "newest backup" cell of a row, by state. */
export function NewestCell({ item }: { item: BackupItemView }) {
	const newest = item.newest;
	const saved = useSavedLine(item);
	const nothing =
		item.kind === "icloud"
			? "Nothing copied yet"
			: "Nothing in the repository yet";
	if (item.running)
		return (
			<>
				<b>Backing up now</b>
				<RunningLine itemId={item.id} />
			</>
		);
	if (item.state === "never")
		return (
			<>
				<b className="warn-t">Never</b>
				<span>{nothing}</span>
			</>
		);
	if (item.state === "failed") return <FailedNewest item={item} />;
	if (!newest)
		return (
			<>
				<b>None</b>
				<span>{nothing}</span>
			</>
		);
	const when = timeAgo(newest.at);
	if (item.state === "overdue")
		return (
			<>
				<b className="warn-t">{when}</b>
				<span>
					The planned run did not happen · {formatBytes(newest.bytes)}
				</span>
			</>
		);
	if (item.state === "incomplete") {
		// beside a part that cannot be copied, one that only waits is not named as such
		const parts = item.missingGone?.length ? item.missingGone : item.missing;
		return (
			<>
				<b className="warn-t">{when}</b>
				<span>
					{item.missingGone?.length
						? "Part cannot be copied"
						: "Part not backed up yet"}
					{parts?.length ? `: ${parts.join(", ")}` : ""} ·{" "}
					{formatBytes(newest.bytes)}
				</span>
			</>
		);
	}
	if (item.state === "off")
		return (
			<>
				<b>{when}</b>
				<span>Switched off · {formatBytes(newest.bytes)}</span>
			</>
		);
	if (saved)
		return (
			<>
				<b>{when}</b>
				<span data-testid="bk-saved-line">
					{saved}
					{newest.addedBytes ? ` · +${formatBytes(newest.addedBytes)} new` : ""}
				</span>
			</>
		);
	return (
		<>
			<b>{when}</b>
			<span title={item.repoBytes ? SPACE_HINT : undefined}>
				{formatBytes(newest.bytes)}
				{newest.addedBytes ? ` · +${formatBytes(newest.addedBytes)} new` : ""}
				{item.repoBytes ? ` · ${formatBytes(item.repoBytes)} used` : ""}
			</span>
		</>
	);
}

/** Why Restore, Back up now or Turn on backups is not offered, or undefined. */
export type RowGate = {
	blocker: string | null;
	noRepository: boolean;
	folderRoute?: boolean;
	folderBlock?: string | null;
	folderDefaultsBlock?: string | null;
};

/**
 * One item of the Overview: name, kind and state, the four weeks, the newest backup and what can be done now. The whole row opens
 * the item page; its buttons do their own thing.
 */
export function ItemRow({
	item,
	gate,
	onRun,
	onRestore,
	onTurnOn,
}: {
	item: BackupItemView;
	gate: RowGate;
	onRun: (id: string) => void;
	onRestore: (id: string) => void;
	onTurnOn: (id: string) => void;
}) {
	const go = useGo();
	const href = itemHref(item.id);
	const open = (event: MouseEvent | KeyboardEvent) => {
		if ((event.target as HTMLElement).closest("button, a")) return;
		go(href);
	};
	// the item of a server that was removed stays in the list with its backups; nothing can run against that server
	const removed = useServerRemoved(item);
	const colour = useMachineColourByName(item.kind === "machine")(item.name);
	const turnOn =
		!removed &&
		(item.state === "off" || (item.state === "never" && !item.enabled));
	const blocker = blockerFor(gate, item.kind);
	const restoreReason =
		gate.blocker ?? (removed ? SERVER_GONE_RESTORE : undefined);
	const noRepoReason =
		item.state === "signin"
			? "Sign in again first."
			: (runBlock(
					{
						noRepository: gate.noRepository,
						folderRoute: gate.folderRoute ?? false,
						folderBlock: gate.folderBlock ?? null,
						folderDefaultsBlock: gate.folderDefaultsBlock ?? null,
					},
					item.kind,
					item.target,
				) ?? undefined);
	return (
		// biome-ignore lint/a11y/useSemanticElements: the row holds buttons of its own, so it cannot be a button; its name is the link
		<div
			className={clsx("bk-row", `is-${item.state}`)}
			role="group"
			aria-label={`${item.name}, ${STATE_LABEL[item.state]}`}
			data-testid="bk-row"
			data-item={item.id}
			data-state={item.state}
			onClick={open}
			onKeyDown={(event) => {
				if (event.key === "Enter" && event.target === event.currentTarget)
					open(event);
			}}
		>
			<div className="bk-id">
				<KindTile kind={item.kind} />
				<div className="bk-nm">
					<a
						href={href}
						onClick={(event) => {
							event.preventDefault();
							go(href);
						}}
					>
						<b>
							<ColourDot color={colour} />
							{item.name}
						</b>
					</a>
					<span>
						<StateBadge state={item.state} />
						<i>{KIND_LABEL[item.kind]}</i>
						{removed ? (
							<i data-testid="bk-server-removed">server removed</i>
						) : null}
					</span>
				</div>
			</div>
			<div className="bk-sc">
				<Strip cells={item.strip} />
			</div>
			<div className="bk-nw">
				<NewestCell item={item} />
			</div>
			<div className="bk-ac">
				{item.newest && item.kind !== "icloud" ? (
					<Button
						size="sm"
						icon="undo"
						aria-label={`Restore ${item.name}`}
						{...(restoreReason ? { disabledReason: restoreReason } : {})}
						onClick={() => onRestore(item.id)}
					>
						Restore
					</Button>
				) : null}
				{turnOn ? (
					<Button
						size="sm"
						variant="primary"
						icon="power"
						aria-label={`Turn on backups for ${item.name}`}
						{...(noRepoReason ? { disabledReason: noRepoReason } : {})}
						onClick={() => onTurnOn(item.id)}
					>
						Turn on backups
					</Button>
				) : removed ? null : (
					<Button
						size="sm"
						variant={item.state === "never" ? "primary" : "secondary"}
						icon="play"
						aria-label={`Back up ${item.name} now`}
						disabled={item.running}
						{...(blocker || noRepoReason
							? { disabledReason: blocker ?? noRepoReason }
							: {})}
						onClick={() => onRun(item.id)}
					>
						Back up now
					</Button>
				)}
			</div>
		</div>
	);
}
