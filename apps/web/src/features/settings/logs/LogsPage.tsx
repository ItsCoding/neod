import { BoxPage } from "../BoxPage";
import { AuditCard } from "./AuditCard";
import { JournalCard } from "./JournalCard";
import "./logs.css";

/** Settings > Logs & audit: the system's log of the computer that is chosen, and the one list of who did what. */
export function LogsPage({ box, source }: { box?: string; source?: string }) {
	return (
		<BoxPage
			section="logs"
			path="/settings/logs"
			address={box}
			after={<AuditCard />}
		>
			{(shown) => <JournalCard box={shown} source={source} />}
		</BoxPage>
	);
}
