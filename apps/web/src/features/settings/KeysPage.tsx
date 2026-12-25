import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { SectionHead } from "@/components/ui/page-header";
import { trpcClient } from "@/lib/trpc";
import { ApiTokensSection } from "./api-tokens/ApiTokensSection";
import { API_TOKENS_QUERY_KEY } from "./api-tokens/queries";
import { GenerateKeyDialog } from "./GenerateKeyDialog";
import { ImportKeyDialog } from "./ImportKeyDialog";
import { KeyTable, SSH_VAULT_UNAVAILABLE_REASON, useSshKeys } from "./KeyTable";
import { KNOWN_HOSTS_QUERY_KEY, KnownHostsCard } from "./KnownHostsCard";
import { SettingsHead } from "./SettingsHead";
import { useScrollToHash } from "./use-scroll-to-hash";
import "./settings.css";

/**
 * True once every list of the page has its first answer. The cards read their lists themselves; these only watch the same
 * queries, so nothing is asked twice.
 */
function useListsSettled(keysPending: boolean) {
	const hosts = useQuery({
		queryKey: KNOWN_HOSTS_QUERY_KEY,
		queryFn: () => trpcClient.knownHosts.list.query(),
	});
	const tokens = useQuery({
		queryKey: API_TOKENS_QUERY_KEY,
		queryFn: () => trpcClient.apiTokens.list.query(),
	});
	return !keysPending && !hosts.isPending && !tokens.isPending;
}

/** Settings > Keys & tokens: the SSH key vault, the known hosts and the API tokens. */
export function KeysPage() {
	const [dialog, setDialog] = useState<"generate" | "import">();
	// While the vault cannot be read there is nothing to import into or generate for: both buttons wait, and say why.
	const keys = useSshKeys();
	const why = keys.isError ? SSH_VAULT_UNAVAILABLE_REASON : undefined;
	// `/settings/keys#api-tokens` (the old API tokens address) goes down to the tokens, again once the lists above are there.
	const page = useScrollToHash(useListsSettled(keys.isPending));
	return (
		<div className="set" ref={page}>
			<SettingsHead current="keys" />
			<div className="set-sections">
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
				<ApiTokensSection />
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
