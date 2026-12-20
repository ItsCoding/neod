import type { ConnectivityStatus } from "@neo/shared";
import { NavLink } from "@/components/shell/nav";
import { Status } from "@/components/ui/status-dot";
import { latencyText } from "@/features/connectivity/format";
import { useConnectivity } from "@/features/connectivity/queries";
import { formatMbps } from "@/features/speedtest/format";
import { useLatestRun } from "@/features/speedtest/queries";
import { ago } from "@/lib/ago";
import "./overview.css";

const INTERNET = {
	up: { kind: "running", text: "Internet up" },
	down: { kind: "error", text: "Internet down" },
	unknown: { kind: "neutral", text: "Internet unknown" },
} as const;

/** The idle latency: the middle value of what the answering internet checks measured last; null when none answers. */
export function idleLatencyMs(status: ConnectivityStatus): number | null {
	const values = status.targets
		.filter(
			(t) =>
				t.group === "internet" &&
				t.enabled &&
				t.state === "up" &&
				t.latencyMs !== null,
		)
		.map((t) => t.latencyMs as number)
		.sort((a, b) => a - b);
	if (values.length === 0) return null;
	const mid = Math.floor(values.length / 2);
	return values.length % 2
		? (values[mid] as number)
		: ((values[mid - 1] as number) + (values[mid] as number)) / 2;
}

/**
 * Above the graph: whether the internet answers and how fast the checks see it (from Connectivity), and the last speed test with
 * its age. Each part links to its own section. The speed part is left out until a test has run, the whole strip without the
 * Activity feature (the monitor needs it).
 */
export function StatusStrip() {
	const { status, enabled } = useConnectivity();
	const latest = useLatestRun(enabled);
	const run = latest.data;
	if (!enabled) return null;
	const head = status ? INTERNET[status.internet.state] : null;
	const latency = status ? idleLatencyMs(status) : null;
	return (
		<div className="net-strip">
			{head ? (
				<NavLink href="/network/connectivity">
					<Status kind={head.kind}>{head.text}</Status>
					{latency !== null ? (
						<span className="muted t13">{latencyText(latency)} idle</span>
					) : null}
				</NavLink>
			) : null}
			{run ? (
				<NavLink href="/network/speed">
					<span>
						{formatMbps(run.downBps)} down, {formatMbps(run.upBps)} up
					</span>
					<span className="muted t13">
						last speed test {ago(run.finishedAt ?? run.startedAt, Date.now())}
					</span>
				</NavLink>
			) : null}
		</div>
	);
}
