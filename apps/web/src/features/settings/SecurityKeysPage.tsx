import { DevicesCard } from "./DevicesCard";
import { EncryptionCard } from "./EncryptionCard";
import { PasskeysCard } from "./PasskeysCard";
import { SettingsHead } from "./SettingsHead";
import { TotpCard } from "./TotpCard";
import { UnlockLogCard } from "./UnlockLogCard";
import "./settings.css";

/**
 * Settings > Sign-in security: the two-factor card, the passkeys, the known devices and the unlock log. The file keeps its old
 * name for now, so that a card another change adds above the unlock log still merges into it.
 */
export function SignInPage() {
	return (
		<div className="set">
			<SettingsHead current="signin" />
			<div className="set-sections">
				<TotpCard />
				<PasskeysCard />
				<DevicesCard />
				<EncryptionCard />
				<UnlockLogCard />
			</div>
		</div>
	);
}
