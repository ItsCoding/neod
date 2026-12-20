import { viewOnlyOf } from "./model";
import { useAccess } from "./useAccess";
import "./access.css";

/**
 * The thin line at the top of an app that this network may only look at: "View only from Tailscale · changes need your LAN".
 * Nothing for an app that may be changed, a hidden one, and outside the access provider. The server decides what a call may
 * do; this only says so.
 */
export function ViewOnlyBanner({ app }: { app: string }) {
	const access = useAccess();
	if (!access) return null;
	const banner = viewOnlyOf({
		app,
		levels: access.levels,
		network: access.network,
	});
	if (!banner) return null;
	return (
		<div className="acc-banner" role="status">
			<span>{banner.text}</span>
		</div>
	);
}
