import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { Kv } from "@/components/ui/kv";
import { SectionHead } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { useFeatures } from "@/lib/features";
import { useHostInfo } from "@/lib/host";
import { errorText } from "../format";
import { SettingsHead } from "../SettingsHead";
import { JobsHistory } from "./JobsHistory";
import "../settings.css";

/** "3 days, 4 hours", "3 hours, 5 minutes", "5 minutes". */
export function formatUptime(seconds: number): string {
	const days = Math.floor(seconds / 86_400);
	const hours = Math.floor((seconds % 86_400) / 3_600);
	const minutes = Math.floor((seconds % 3_600) / 60);
	const plural = (n: number, word: string) =>
		`${n} ${word}${n === 1 ? "" : "s"}`;
	if (days > 0) return `${plural(days, "day")}, ${plural(hours, "hour")}`;
	if (hours > 0)
		return `${plural(hours, "hour")}, ${plural(minutes, "minute")}`;
	return plural(minutes, "minute");
}

/** The platform name the server reports for a development host, in words ("darwin" is macOS); a distribution's own name stays. */
const OS_NAME: Record<string, string> = {
	darwin: "macOS",
	linux: "Linux",
	win32: "Windows",
	freebsd: "FreeBSD",
};
export const osName = (os: string): string => OS_NAME[os.toLowerCase()] ?? os;

/** Settings > System: neo version, host name, OS, kernel, time zone and uptime (`host.info`). */
export function AboutCard() {
	const info = useHostInfo();
	if (info.isPending) return <Skeleton kind="rows" lines={3} />;
	if (info.isError)
		return (
			<Banner
				kind="error"
				title="Could not read the host"
				action={
					<RetryButton
						loading={info.isFetching}
						onClick={() => void info.refetch()}
					/>
				}
			>
				{errorText(info.error)}
			</Banner>
		);
	const host = info.data;
	return (
		<section aria-label="About">
			<SectionHead title="About" />
			<div className="card card-b">
				<Kv
					items={[
						{ k: "neod version", value: host.neoVersion, mono: true },
						{ k: "Host name", value: host.hostname, mono: true },
						{ k: "Operating system", value: osName(host.os) },
						{ k: "Kernel", value: host.kernel, mono: true },
						{ k: "Time zone", value: host.timeZone },
						{ k: "Uptime", value: formatUptime(host.uptimeSeconds) },
					]}
				/>
			</div>
		</section>
	);
}

/** The features the server has built and switched on. Read-only: off features are hidden, not shown disabled. */
export function FeaturesCard() {
	const features = useFeatures();
	const [shown, setShown] = useState(false);
	return (
		<section aria-label="Features">
			<SectionHead
				title="Features"
				desc="What this server has built and switched on. Change them in NEO_FEATURES in /etc/neo/neo.env."
			/>
			<div className="card card-b">
				{features === undefined ? (
					<Skeleton kind="rows" lines={2} />
				) : features.length === 0 ? (
					<p className="muted">No features are switched on.</p>
				) : (
					<>
						<div className="row g8 wrap-f">
							<span className="grow">
								{features.length === 1
									? "1 feature is on."
									: `${features.length} features are on.`}
							</span>
							<Button
								size="sm"
								aria-expanded={shown}
								aria-controls="set-feature-chips"
								onClick={() => setShown((value) => !value)}
							>
								{shown ? "Hide features" : "Show features"}
							</Button>
						</div>
						{shown ? (
							<ul id="set-feature-chips" className="set-feature-list mt12">
								{features.map((feature) => (
									<li key={feature}>
										<code className="m">{feature}</code>
									</li>
								))}
							</ul>
						) : null}
					</>
				)}
			</div>
		</section>
	);
}

/** Settings > System (always shown). */
export function SystemPage() {
	return (
		<div className="set">
			<SettingsHead current="system" />
			<div className="set-sections">
				<AboutCard />
				<FeaturesCard />
				<JobsHistory />
			</div>
		</div>
	);
}
