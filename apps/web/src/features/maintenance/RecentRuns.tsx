import type { AptRun, JobView } from "@neo/shared";
import { useState } from "react";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/features/machines/format";
import { timeAgo } from "@/features/settings/format";
import {
	STATE_BADGE as APT_BADGE,
	KIND_LABEL as APT_KIND,
	STATE_LABEL as APT_STATE,
} from "@/features/settings/updates/labels";
import {
	aptRunsKey,
	aptStatusKey,
	useAptRuns,
	useAptStatus,
} from "@/features/settings/updates/queries";
import { useHostInfo } from "@/lib/host";
import { useRefreshWhenDone } from "@/lib/use-watch-job";
import { useRuns } from "./queries";
import { type LogSource, RunLog } from "./RunLog";

const JOB_BADGE: Record<string, { kind: BadgeKind; label: string }> = {
	queued: { kind: "info", label: "Queued" },
	running: { kind: "running", label: "Running" },
	succeeded: { kind: "success", label: "Done" },
	failed: { kind: "error", label: "Failed" },
	cancelled: { kind: "warn", label: "Cancelled" },
	interrupted: { kind: "warn", label: "Interrupted" },
};
const JOB_TITLE: Record<string, string> = {
	"maintenance.vm.upgrade": "Install updates",
	"image.update": "Update image",
	"image.pull": "Pull image",
};

type Entry = {
	id: string;
	at: number;
	title: string;
	badge: { kind: BadgeKind; label: string };
	note: string;
	source: LogSource;
};

const fromJob = (j: JobView): Entry => ({
	id: j.id,
	at: j.createdAt,
	title: JOB_TITLE[j.kind] ?? j.kind,
	badge: JOB_BADGE[j.state] ?? { kind: "info", label: j.state },
	note: j.state === "succeeded" ? "" : j.message,
	source: { kind: "job", id: j.id, title: JOB_TITLE[j.kind] ?? j.kind },
});

const fromApt = (r: AptRun, running: boolean): Entry => ({
	id: r.id,
	at: r.startedAt,
	title: APT_KIND[r.kind],
	badge: { kind: APT_BADGE[r.state], label: APT_STATE[r.state] },
	note: r.summary,
	source: { kind: "apt", id: r.id, running, title: APT_KIND[r.kind] },
});

function List({ entries }: { entries: Entry[] }) {
	const [open, setOpen] = useState<string | null>(null);
	const timeZone = useHostInfo().data?.timeZone;
	if (entries.length === 0)
		return <p className="help">Nothing has been run from here yet.</p>;
	const shown = entries.find((e) => e.id === open);
	return (
		<div className="mx-runs">
			<ul>
				{entries.map((e) => (
					<li key={e.id}>
						<span className="mx-run-t">
							<b>{e.title}</b>
							<span className="dim" title={formatDateTime(e.at, timeZone)}>
								{timeAgo(e.at)}
							</span>
						</span>
						<Badge kind={e.badge.kind} dot>
							{e.badge.label}
						</Badge>
						<span className="dim mx-run-n">{e.note}</span>
						<Button
							size="sm"
							variant="ghost"
							aria-pressed={open === e.id}
							onClick={() => setOpen(open === e.id ? null : e.id)}
						>
							{open === e.id ? "Hide log" : "Log"}
						</Button>
					</li>
				))}
			</ul>
			{shown ? <RunLog source={shown.source} /> : null}
		</div>
	);
}

/** The job runs of a VM or an image, newest first, each with its stored log. */
export function RecentJobRuns({
	kind,
	reference,
}: {
	kind: "vm" | "image";
	reference: string;
}) {
	const runs = useRuns(kind, reference);
	return <List entries={(runs.data ?? []).map(fromJob)} />;
}

/** The apt runs of the host (checks and installations), newest first. */
export function RecentHostRuns() {
	const running = useAptStatus().data?.running ?? null;
	const runs = useAptRuns(running !== null);
	// the run that ended is in the list as finished now, not after the next slow look
	useRefreshWhenDone(running !== null, [aptRunsKey, aptStatusKey]);
	return (
		<List
			entries={(runs.data ?? [])
				.slice(0, 10)
				.map((r) => fromApt(r, running?.id === r.id))}
		/>
	);
}
