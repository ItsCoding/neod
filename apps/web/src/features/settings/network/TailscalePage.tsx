import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { useFeatures } from "@/lib/features";
import { errorText } from "../format";
import { SettingsHead } from "../SettingsHead";
import { useTailscaleStatus } from "./queries";
import { TailscaleCard } from "./TailscaleCard";
import "../settings.css";
import "./network.css";

/** Settings > Tailscale: the connection and the routes this host offers. Its private names are set up under Names & DNS. */
export function TailscalePage() {
	const features = useFeatures();
	const tailscale = useTailscaleStatus();
	return (
		<div className="set">
			<SettingsHead current="tailscale" />
			<div className="set-sections">
				{tailscale.isLoadingError ? (
					<Banner
						kind="error"
						title="Could not read the Tailscale state"
						action={
							<RetryButton
								loading={tailscale.isFetching}
								onClick={() => void tailscale.refetch()}
							/>
						}
					>
						{errorText(tailscale.error)}
					</Banner>
				) : tailscale.data ? (
					<TailscaleCard status={tailscale.data} />
				) : (
					<section aria-label="Tailscale">
						<Skeleton kind="rows" lines={3} />
					</section>
				)}
				{features ? (
					<p className="set-ts-names">
						{features.includes("gateway")
							? "Private names over Tailscale are set up under "
							: "Private names over Tailscale need the gateway: see "}
						<NavLink href="/settings/names">Names &amp; DNS</NavLink>.
					</p>
				) : null}
			</div>
		</div>
	);
}
