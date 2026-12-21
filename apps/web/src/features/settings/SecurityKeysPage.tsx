import { useState } from "react";
import { Button } from "@/components/ui/button";
import { SectionHead } from "@/components/ui/page-header";
import { ClaudePluginCard } from "./ClaudePluginCard";
import { DevicesCard } from "./DevicesCard";
import { EncryptionCard } from "./EncryptionCard";
import { GenerateKeyDialog } from "./GenerateKeyDialog";
import { ImportKeyDialog } from "./ImportKeyDialog";
import { KeyTable, SSH_VAULT_UNAVAILABLE_REASON, useSshKeys } from "./KeyTable";
import { KnownHostsCard } from "./KnownHostsCard";
import { PasskeysCard } from "./PasskeysCard";
import { SettingsHead } from "./SettingsHead";
import { TotpCard } from "./TotpCard";
import { UnlockLogCard } from "./UnlockLogCard";
import { VsCodeCard } from "./VsCodeCard";
import "./settings.css";

/** Settings > Security & keys: the two-factor card, the passkeys, the known devices, the SSH key vault and the known hosts. */
export function SecurityKeysPage() {
	const [dialog, setDialog] = useState<"generate" | "import">();
	// While the vault cannot be read there is nothing to import into or generate for: both buttons wait, and say why.
	const unavailable = useSshKeys().isError;
	const why = unavailable ? SSH_VAULT_UNAVAILABLE_REASON : undefined;
	return (
		<div className="set">
			<SettingsHead current="security" />
			<div className="set-sections">
				<TotpCard />
				<PasskeysCard />
				<DevicesCard />
				<section>
					<SectionHead
						title="SSH key vault"
						desc="Keys the Terminal uses to log in to the host and your machines. Private keys stay encrypted on this host."
						actions={
							<>
								<Button
									size="sm"
									icon="upload"
									disabledReason={why}
									onClick={() => setDialog("import")}
								>
									Import key
								</Button>
								<Button
									size="sm"
									variant="primary"
									icon="zap"
									disabledReason={why}
									onClick={() => setDialog("generate")}
								>
									Generate key
								</Button>
							</>
						}
					/>
					<KeyTable />
				</section>
				<section>
					<SectionHead
						title="Known hosts"
						desc="Host keys neod has verified. The Terminal warns you loudly if one of them ever changes."
					/>
					<KnownHostsCard />
				</section>
				<VsCodeCard />
				<ClaudePluginCard />
				<EncryptionCard />
				<UnlockLogCard />
			</div>
			{dialog === "generate" ? (
				<GenerateKeyDialog onClose={() => setDialog(undefined)} />
			) : null}
			{dialog === "import" ? (
				<ImportKeyDialog onClose={() => setDialog(undefined)} />
			) : null}
		</div>
	);
}
