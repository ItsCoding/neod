import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Empty, Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { InternetCard } from "./InternetCard";
import { LatencyCard } from "./LatencyCard";
import { OutageLog } from "./OutageLog";
import { connectivityKey, useConnectivity, useTargets } from "./queries";
import { TargetEditor } from "./TargetEditor";
import { TargetList } from "./TargetList";
import "./connectivity.css";

/**
 * The Connectivity page of the Network app: the internet verdict and its uptime, every check with its state, the latency of the
 * selected check, the outage log and the editor for the list of checks.
 */
export function ConnectivityTab() {
	const { status, failed, enabled } = useConnectivity();
	const stored = useTargets();
	const queryClient = useQueryClient();
	const [selectedId, setSelectedId] = useState<string>();
	if (!enabled)
		return (
			<Empty
				icon="network"
				title="Connectivity is switched off"
				text="Add activity to NEO_FEATURES in /etc/neo/neo.env and restart neod."
			/>
		);
	if (failed)
		return (
			<Banner
				kind="error"
				title="The connectivity monitor does not answer"
				action={
					<RetryButton
						onClick={() =>
							void queryClient.invalidateQueries({ queryKey: connectivityKey })
						}
					/>
				}
			>
				If it stays like this, look at the neod service log.
			</Banner>
		);
	if (!status)
		return (
			<div className="cn" aria-busy="true">
				<Skeleton lines={5} />
			</div>
		);
	const selected =
		status.targets.find((t) => t.id === selectedId) ??
		status.targets.find((t) => t.group === "internet" && t.state !== "off") ??
		status.targets.find((t) => t.state !== "off");
	return (
		<div className="cn stack-16">
			<InternetCard status={status} />
			<div className="cn-split">
				<TargetList
					targets={status.targets}
					stored={stored.data}
					selectedId={selected?.id}
					onSelect={setSelectedId}
				/>
				<div className="cn-side">
					<LatencyCard target={selected} />
				</div>
			</div>
			<OutageLog />
			<TargetEditor />
		</div>
	);
}
