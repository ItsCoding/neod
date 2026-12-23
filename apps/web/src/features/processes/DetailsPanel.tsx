import type { ProcessUse } from "@neo/shared";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import {
	appLabel,
	cpuText,
	DETAILS_FOOT,
	detailFiles,
	memText,
	NO_FILES,
	networkLine,
	runningSince,
} from "./texts";

/**
 * One process: who it is and what it has open on the NAS. A panel on the right of the window, a sheet on a phone. A
 * process that ended while the panel was open keeps its names and says "–" for what it used.
 */
export function DetailsPanel({
	process: p,
	ended,
	startedAt,
	onClose,
}: {
	process: ProcessUse;
	ended: boolean;
	/** When it started, or null while neod does not know when the host did. */
	startedAt: number | null;
	onClose: () => void;
}) {
	const known = p.command !== "" || p.user !== "";
	const files = detailFiles(ended ? [] : p.nas);
	return (
		<Dialog
			drawer
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={`${p.name} (process ${p.pid})`}
			footer={<span className="grow-l">{DETAILS_FOOT}</span>}
		>
			<div className="prc-details">
				<div className="prc-kv">
					<p>App: {known ? appLabel(p.app) : "–"}</p>
					<p>User: {p.user || "–"}</p>
					<p>Running since {runningSince(startedAt, Date.now())}</p>
					<p>
						Command: <code>{p.command || "–"}</code>
					</p>
					<p>
						CPU {ended ? "–" : cpuText(p.cpuPct)} · Memory{" "}
						{ended ? "–" : memText(p.rssBytes)}
					</p>
					<p>{ended ? "Network: –" : networkLine(p)}</p>
				</div>
				<h3>Open on the NAS</h3>
				{files.lines.length > 0 ? (
					<ul className="prc-files">
						{files.lines.map((file) => (
							<li key={file.key}>
								<div className="prc-fline">
									<span className="prc-path">{file.head}</span>
									{file.inUse ? (
										<span title={file.inUse}>
											<Badge kind="info">In use</Badge>
										</span>
									) : null}
								</div>
								{file.sub ? <div className="prc-fsub">{file.sub}</div> : null}
							</li>
						))}
						{files.more > 0 ? (
							<li className="dim">and {files.more} more</li>
						) : null}
					</ul>
				) : (
					<p className="dim">{NO_FILES}</p>
				)}
			</div>
		</Dialog>
	);
}
