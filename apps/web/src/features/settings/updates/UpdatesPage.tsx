import { NavLink } from "@/components/shell/nav";
import { SettingsHead } from "@/features/settings/SettingsHead";
import { useFeatures } from "@/lib/features";
import { UPDATE_CARDS } from "./cards";
import "../settings.css";
import "./updates.css";

/** Settings > Updates: neod's own update. The restart of the server is on Power & services, to which a link leads. Packages, images, automatic updates and the changelog schedule are in Maintenance. */
export function UpdatesPage() {
	const features = useFeatures();
	return (
		<div className="set">
			<SettingsHead current="updates" />
			<div className="upd-cards">
				{UPDATE_CARDS.filter(
					(card) => !card.feature || features?.includes(card.feature),
				).map(({ id, Component }) => (
					<Component key={id} />
				))}
			</div>
			<p className="upd-power dim t12">
				To restart or shut down this server, for example after its packages were
				updated, use <NavLink href="/settings/power">Power & services</NavLink>.
			</p>
		</div>
	);
}
