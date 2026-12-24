import { useQuery } from "@tanstack/react-query";
import { totpStatusQueryKey } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import { DEVICES_QUERY_KEY, DevicesCard } from "./DevicesCard";
import { EncryptionCard } from "./EncryptionCard";
import { PASSKEYS_QUERY_KEY, PasskeysCard } from "./PasskeysCard";
import { SettingsHead } from "./SettingsHead";
import { TotpCard } from "./TotpCard";
import { UnlockLogCard } from "./UnlockLogCard";
import { useScrollToHash } from "./use-scroll-to-hash";
import "./settings.css";

/**
 * True once every card above the Encryption card has its first answer. The cards read for themselves; these only watch the same
 * queries, so nothing is asked twice.
 */
function useCardsAboveSettled() {
	const totp = useQuery({
		queryKey: totpStatusQueryKey,
		queryFn: () => trpcClient.totp.status.query(),
	});
	const passkeys = useQuery({
		queryKey: PASSKEYS_QUERY_KEY,
		queryFn: () => trpcClient.passkeys.list.query(),
	});
	const devices = useQuery({
		queryKey: DEVICES_QUERY_KEY,
		queryFn: () => trpcClient.devices.list.query(),
	});
	return !totp.isPending && !passkeys.isPending && !devices.isPending;
}

/**
 * Settings > Sign-in security: the two-factor card, the passkeys, the known devices, the disk encryption and the unlock log. The
 * file keeps its old name for now, so that a card another change adds above the unlock log still merges into it.
 */
export function SignInPage() {
	// `/settings/sign-in#encryption` (the encryption notices) goes down to that card, again once the cards above are there.
	const page = useScrollToHash(useCardsAboveSettled());
	return (
		<div className="set" ref={page}>
			<SettingsHead current="signin" />
			<div className="set-sections">
				<TotpCard />
				<PasskeysCard />
				<DevicesCard />
				<div id="encryption" tabIndex={-1}>
					<EncryptionCard />
				</div>
				<UnlockLogCard />
			</div>
		</div>
	);
}
