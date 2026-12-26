import { Navigate } from "@tanstack/react-router";
import { SettingsHead } from "../SettingsHead";
import { ChecklistCard } from "./ChecklistCard";
import { useChecklist } from "./use-checklist";
import "../settings.css";

/** Settings > Finish setting up. Once the list is hidden there is nothing here: it goes to Settings. */
export function SetupPage() {
	const { hidden } = useChecklist();
	if (hidden) return <Navigate to="/settings" replace />;
	return (
		<div className="set">
			<SettingsHead
				current="setup"
				title="Finish setting up"
				subtitle="A few steps to get the most out of neod."
			/>
			<ChecklistCard />
		</div>
	);
}
