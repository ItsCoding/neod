import { ViewOnlyBanner } from "@/features/access/ViewOnlyBanner";
import { TargetEditor } from "@/features/connectivity/TargetEditor";
import { SpeedtestSettings } from "@/features/speedtest/SpeedtestSettings";
import "@/features/connectivity/connectivity.css";
import { DiscoverySettings } from "./DiscoverySettings";
import { NetworkPage } from "./NetworkPage";

/**
 * What neo checks and when it measures: the connectivity checks and the speed-test schedule (they were in Settings >
 * Connectivity), and how it looks for devices.
 */
export function AutomationPage() {
	return (
		<NetworkPage current="automation">
			<ViewOnlyBanner app="network" />
			<div className="cn stack-16">
				<TargetEditor />
				<SpeedtestSettings />
				<DiscoverySettings />
			</div>
		</NetworkPage>
	);
}
