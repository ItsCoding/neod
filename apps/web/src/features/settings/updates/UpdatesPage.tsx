import { SettingsHead } from "@/features/settings/SettingsHead";
import { useFeatures } from "@/lib/features";
import { UPDATE_CARDS } from "./cards";
import "../settings.css";
import "./updates.css";

/** Settings > Updates: neo's own update and the reboot of the host, one card each. Packages, images, automatic updates and the changelog schedule are in Maintenance. */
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
		</div>
	);
}
