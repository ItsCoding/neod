import { useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { ago } from "@/lib/ago";
import type { LiveState } from "./editor/collab";
import type { StatusView } from "./queries";

const LIVE_LABEL: Record<LiveState, string> = {
	connecting: "Connecting",
	synced: "Synced",
	offline: "Offline",
	gone: "Note gone",
	"signed-out": "Signed out",
	"too-big": "Too large to sync",
	"no-access": "No access from here",
	unconfirmed: "Not confirmed yet",
};

type Kind = "ok" | "warn" | "bad" | "dim";

const LIVE_KIND: Record<LiveState, Kind> = {
	connecting: "warn",
	synced: "ok",
	offline: "warn",
	gone: "bad",
	"signed-out": "bad",
	"too-big": "bad",
	"no-access": "bad",
	unconfirmed: "warn",
};

/** How bad a line is, for the one icon of a narrow frame. */
const RANK: Record<Kind, number> = { dim: 0, ok: 1, warn: 2, bad: 3 };

type Line = {
	key: string;
	icon: IconName;
	kind: Kind;
	text: string;
	/** Only the live state sits at the end of the row. */
	live?: boolean;
	/** The hint can be hidden for good in this browser. */
	dismissKey?: string;
};

/** The colour class of a line. */
const tone = (kind: Kind) => (kind === "dim" ? "dim" : `${kind}-t`);

const DISMISSED_KEY = "neo.notes.dismissed-hints";

const readDismissed = (): string[] => {
	try {
		const parsed: unknown = JSON.parse(
			localStorage.getItem(DISMISSED_KEY) ?? "[]",
		);
		return Array.isArray(parsed)
			? parsed.filter((v): v is string => typeof v === "string")
			: [];
	} catch {
		return [];
	}
};

function storageLine(status: StatusView["storage"]): Line {
	switch (status.kind) {
		case "nas":
			return {
				key: "storage",
				icon: "hard-drive",
				kind: "ok",
				text: `Files and backup on the NAS${status.share ? ` (${status.share})` : ""}`,
			};
		case "local":
			// A hint, not a fault: it goes away for good when it is dismissed in this browser.
			return {
				key: "storage",
				icon: "hard-drive",
				kind: "warn",
				text: "Files and backup stay on the host's disk. Choose a NAS share in Notes settings to keep them elsewhere.",
				dismissKey: "local-storage",
			};
		case "down":
			return {
				key: "storage",
				icon: "hard-drive",
				kind: "bad",
				text: `The NAS storage is down; new files cannot be added${status.warning ? `: ${status.warning}` : ""}`,
			};
		default:
			return {
				key: "storage",
				icon: "hard-drive",
				kind: "warn",
				text: "No storage is set up yet; files cannot be added",
			};
	}
}

/**
 * One line under the app: where the files and the JSON backup go, how the copy is doing, and the live connection. The hint
 * about the host's disk can be dismissed. A narrow frame (`compact`, the phone) shows one icon with the line that matters most;
 * the others are in its tooltip.
 */
export function StatusLine({
	status,
	failed,
	live,
	now,
	compact = false,
}: {
	status: StatusView | undefined;
	failed: boolean;
	live: LiveState | null;
	now: number;
	compact?: boolean;
}) {
	const [dismissed, setDismissed] = useState(readDismissed);
	const dismiss = (key: string) => {
		const next = [...dismissed, key];
		setDismissed(next);
		try {
			localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
		} catch {
			// Hidden for this visit only.
		}
	};

	const lines: Line[] = [];
	if (failed) {
		lines.push({
			key: "storage",
			icon: "alert-circle",
			kind: "bad",
			text: "Storage status unavailable",
		});
	} else if (status) {
		const storage = storageLine(status.storage);
		if (!storage.dismissKey || !dismissed.includes(storage.dismissKey))
			lines.push(storage);
	}
	const backup = status?.backup;
	if (backup) {
		lines.push({
			key: "backup",
			icon: "archive",
			kind: backup.lastError ? "bad" : backup.pending > 0 ? "warn" : "dim",
			text: backup.lastError
				? // when it last went through, so that an old copy is not taken for a fresh one; the server knows it since its start
					`Backup failing: ${backup.lastError} (${backup.lastOk ? `last worked ${ago(backup.lastOk, now)}` : "not since neod started"})`
				: backup.pending > 0
					? `Backup: ${backup.pending} waiting`
					: backup.lastOk
						? `Backup ${ago(backup.lastOk, now)}`
						: "Backup: nothing written yet",
		});
	}
	if (live) {
		lines.push({
			key: "live",
			icon: "circle-dot",
			kind: LIVE_KIND[live],
			text: LIVE_LABEL[live],
			live: true,
		});
	}

	if (compact) {
		// The worst line, the earliest of equals.
		const worst = lines.reduce<Line | undefined>(
			(best, line) =>
				!best || RANK[line.kind] > RANK[best.kind] ? line : best,
			undefined,
		);
		if (!worst) {
			return <div aria-label="Status" className="nt-status" role="status" />;
		}
		return (
			<div aria-label="Status" className="nt-status" role="status">
				<span
					className={`nt-status-item ${tone(worst.kind)}`}
					title={lines.map((line) => line.text).join("\n")}
				>
					<Icon name={worst.icon} size="xs" />
					{worst.text}
					{worst.dismissKey ? (
						<Button
							aria-label="Hide this hint"
							icon="x"
							iconOnly
							onClick={() => dismiss(worst.dismissKey as string)}
							size="sm"
							variant="ghost"
						/>
					) : null}
				</span>
			</div>
		);
	}

	return (
		<div aria-label="Status" className="nt-status" role="status">
			{lines.map((line) => (
				<span
					className={`nt-status-item ${tone(line.kind)}${line.live ? " nt-live" : ""}`}
					key={line.key}
				>
					<Icon name={line.icon} size="xs" />
					{line.text}
					{line.dismissKey ? (
						<Button
							aria-label="Hide this hint"
							icon="x"
							iconOnly
							onClick={() => dismiss(line.dismissKey as string)}
							size="sm"
							variant="ghost"
						/>
					) : null}
				</span>
			))}
		</div>
	);
}
