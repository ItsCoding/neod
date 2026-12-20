import type { ConnectivityStatus } from "@neo/shared";
import { Card } from "@/components/ui/card";
import { Status } from "@/components/ui/status-dot";
import { ago } from "@/lib/ago";
import { uptimeText } from "./format";

const HEADLINE = {
	up: { kind: "running", text: "Online" },
	down: { kind: "error", text: "Offline" },
	unknown: { kind: "neutral", text: "Checking" },
} as const;

/** The internet at a glance: the quorum verdict, how many checks answer, and the uptime of the last 24 hours, 7 and 30 days. */
export function InternetCard({
	status,
	now = Date.now(),
}: {
	status: ConnectivityStatus;
	now?: number;
}) {
	const { internet } = status;
	const head = HEADLINE[internet.state];
	return (
		<Card
			title="Internet"
			subtitle="Online while enough of the internet checks answer"
		>
			<section className="cn-inet" aria-label="Internet status">
				<div>
					<div className="cn-big">
						<Status kind={head.kind}>{head.text}</Status>
					</div>
					<p className="muted t13 mt4">
						{internet.total === 0
							? "No internet check is switched on. Add one below."
							: `${internet.up} of ${internet.total} internet checks answer (${internet.quorum} needed)`}
						{internet.since !== null && internet.state !== "unknown"
							? `, ${internet.state === "down" ? "offline" : "online"} since ${ago(internet.since, now)}`
							: ""}
					</p>
				</div>
				<dl className="cn-stats">
					{(
						[
							["Last 24 hours", internet.uptime.h24],
							["Last 7 days", internet.uptime.d7],
							["Last 30 days", internet.uptime.d30],
						] as const
					).map(([label, value]) => (
						<div key={label}>
							<dt>{label}</dt>
							<dd className="num">{uptimeText(value)}</dd>
						</div>
					))}
				</dl>
			</section>
		</Card>
	);
}
