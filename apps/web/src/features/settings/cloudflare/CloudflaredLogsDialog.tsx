import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import {
	type LogLevel,
	type LogLine,
	LogViewer,
} from "@/components/ui/log-viewer";
import { errorText } from "../format";
import { useCloudflaredLogs } from "./queries";

const LEVELS: Record<string, LogLevel> = {
	DBG: "DEBUG",
	DEBUG: "DEBUG",
	INF: "INFO",
	INFO: "INFO",
	WRN: "WARN",
	WARN: "WARN",
	ERR: "ERROR",
	ERROR: "ERROR",
	FTL: "FATAL",
	FATAL: "FATAL",
};

/** `2026-11-05T09:00:01Z INF Registered tunnel connection`: cloudflared's own line format; anything else is shown as is. */
export function parseLogLine(line: string): LogLine {
	const match =
		/^(\d{4}-\d\d-\d\dT(\d\d:\d\d:\d\d)\S*)\s+([A-Z]{3,5})\s+(.*)$/.exec(line);
	if (!match) return { t: "", level: "INFO", msg: line };
	return {
		t: match[2] ?? "",
		level: LEVELS[match[3] ?? ""] ?? "INFO",
		msg: match[4] ?? "",
	};
}

/** The tail of cloudflared's log. Read-only; it refreshes every few seconds while it is open. */
export function CloudflaredLogsDialog({ onClose }: { onClose: () => void }) {
	const logs = useCloudflaredLogs(true);
	const lines = (logs.data?.lines ?? []).map(parseLogLine);
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="cloudflared logs"
			subtitle="journalctl -u neo-cloudflared"
			icon="file-text"
			size="lg"
			phone="full"
			footer={<Button onClick={onClose}>Close</Button>}
		>
			{logs.isError ? (
				<Banner kind="error" title="Could not read the log">
					{errorText(logs.error)}
				</Banner>
			) : (
				<LogViewer
					title="neo-cloudflared.service"
					sub={`${lines.length} lines`}
					lines={lines}
					height={340}
				/>
			)}
		</Dialog>
	);
}
