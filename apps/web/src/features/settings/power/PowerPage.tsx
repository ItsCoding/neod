import { BoxPage } from "../BoxPage";
import { POWER_CARDS } from "./cards";
import "./power.css";

/** Settings > Power & services: restart and switch off a computer, and how neod's services on it are. */
export function PowerPage({ box }: { box?: string }) {
	return (
		<BoxPage section="power" path="/settings/power" address={box}>
			{(shown) =>
				POWER_CARDS.map(({ id, Component }) => (
					<Component key={id} box={shown} />
				))
			}
		</BoxPage>
	);
}
