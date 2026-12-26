import type { ProcessUse } from "@neo/shared";
import { Dialog } from "@/components/ui/dialog";
import { useShownBox } from "@/features/activity/box-context";
import { useHostInfo } from "@/lib/host";
import { InUse } from "./marks";
import {
	appLabel,
	cpuText,
	cutList,
	DETAILS_FOOT,
	detailFiles,
	FIRST_LOOK,
	HAS_ENDED,
	memText,
	NO_FILES,
	NOT_ALL_READ_FILES,
	NOT_CURRENT,
	NOT_HELD,
	networkLine,
	runningSince,
} from "./texts";

/**
 * One process: who it is and what it has open on the NAS. A panel on the right of the window, a sheet on a phone. A
 * process that left the list while the panel was open keeps its names and says "–" for what it used.
 */
export function DetailsPanel({
	process: p,
	missing,
	old,
	partial,
	unlooked,
	startedAt,
	onClose,
}: {
	process: ProcessUse;
	/**
	 * It is not in the list any more: ended, left out of a list that does not have every process, or gone from the NAS
	 * part's list, which has only who holds something.
	 */
	missing: "ended" | "unlisted" | "unheld" | null;
	/** neod has nothing newer than what is shown. */
	old: boolean;
	/** The last look at the processes did not see everything. */
	partial: boolean;
	/** Nobody may have looked at open files yet. */
	unlooked: boolean;
	/** When it started, or null while neod does not know when the host did. */
	startedAt: number | null;
	onClose: () => void;
}) {
	const timeZone = useHostInfo().data?.timeZone;
	const known = p.command !== "" || p.user !== "";
	const box = useShownBox();
	const files = detailFiles(missing ? [] : p.nas);
	// an ended process has nothing open; else an empty list means "none" only when everything was looked at
	const unsure = missing === "unlisted" || (missing !== "ended" && partial);
	return (
		<Dialog
			drawer
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={`${p.name} (process ${p.pid})`}
			footer={box ? undefined : <span className="grow-l">{DETAILS_FOOT}</span>}
		>
			<div className="prc-details">
				<div className="prc-note" role="status">
					{missing === "ended" ? <p>{HAS_ENDED}</p> : null}
					{missing === "unlisted" ? <p>{cutList(box?.name)}</p> : null}
					{missing === "unheld" ? <p>{NOT_HELD}</p> : null}
					{old ? <p>{NOT_CURRENT}</p> : null}
				</div>
				<div className="prc-kv">
					<p>App: {known ? appLabel(p.app) : "–"}</p>
					<p>User: {p.user || "–"}</p>
					<p>Running since {runningSince(startedAt, Date.now(), timeZone)}</p>
					<p>
						Command: <code>{p.command || "–"}</code>
					</p>
					<p>
						CPU {missing ? "–" : cpuText(p.cpuPct)} · Memory{" "}
						{missing ? "–" : memText(p.rssBytes)}
					</p>
					<p>{missing ? "Network: –" : networkLine(p)}</p>
				</div>
				{box ? null : (
					<>
						<h3>Open on the NAS</h3>
						{files.lines.length > 0 ? (
							<ul className="prc-files">
								{files.lines.map((file) => (
									<li key={file.key}>
										<div className="prc-fline">
											<span className="prc-path">{file.head}</span>
											<InUse title={file.inUse} />
										</div>
										{file.sub ? (
											<div className="prc-fsub">{file.sub}</div>
										) : null}
									</li>
								))}
								{files.more > 0 ? (
									<li className="dim">and {files.more} more</li>
								) : null}
							</ul>
						) : (
							<p className="dim">
								{unsure ? NOT_ALL_READ_FILES : unlooked ? FIRST_LOOK : NO_FILES}
							</p>
						)}
					</>
				)}
			</div>
		</Dialog>
	);
}
