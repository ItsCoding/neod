import type { CloudflareStatus } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { useIdentityProviders } from "@/features/docker/tunnel";
import { trpcClient } from "@/lib/trpc";
import { useFollowing } from "@/lib/use-following";
import { errorText } from "../format";
import { EMAIL_CLAIM_HELP, ProviderPicker } from "./ProviderChecklist";
import { refreshCloudflare } from "./queries";

/**
 * Settings > Cloudflare > Login methods: the identity providers of the Zero Trust account, fetched live, and which of them
 * the default Access policy accepts. Names that do not pick their own methods follow this list.
 */
export function LoginMethodsSection({
	status,
	usable,
}: {
	status: CloudflareStatus;
	usable: boolean;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const idps = status.access.idps;
	const providers = useIdentityProviders(usable);
	// The ticks follow the saved default until one is changed here. The section is not remounted, so the list of names
	// that could not be updated survives the save that produced it.
	const form = useFollowing<string[]>(idps.defaultIds);
	const selected = form.value;
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [failed, setFailed] = useState<{ hostname: string; message: string }[]>(
		[],
	);

	const live = new Set(providers.data?.providers.map((p) => p.id) ?? []);
	const gone = providers.data ? selected.filter((id) => !live.has(id)) : [];
	const unchanged =
		selected.length === idps.defaultIds.length &&
		selected.every((id) => idps.defaultIds.includes(id));
	const canSave =
		usable &&
		providers.data !== undefined &&
		selected.length > 0 &&
		gone.length === 0 &&
		!(unchanged && idps.chosen);

	const save = async () => {
		setBusy(true);
		setError(undefined);
		setFailed([]);
		try {
			const result = await retryAfterConfirm(() =>
				trpcClient.cloudflare.access.setDefault.mutate({ idpIds: selected }),
			);
			setFailed(result.failed);
			form.saved(selected);
			await refreshCloudflare(queryClient);
			toast(
				result.failed.length > 0
					? "Login methods saved, some names were not updated"
					: "Login methods saved",
				{ kind: result.failed.length > 0 ? "warn" : "success" },
			);
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="field">
			<div className="label" id="cf-idps-label">
				Login methods
			</div>
			{!usable ? (
				<p className="dim t12">
					Add the API token to read the login methods of your Cloudflare
					account.
				</p>
			) : (
				<div className="stack-12">
					<ProviderPicker
						query={providers}
						label="Default login methods"
						selected={selected}
						known={idps.known}
						onChange={form.set}
					/>
					<ChangedMeanwhile show={form.meanwhile} onLoad={form.load} />
					{providers.data && selected.length === 0 ? (
						<p role="alert" className="err">
							Choose at least one login method.
						</p>
					) : null}
					{!idps.chosen && idps.defaultIds.length > 0 ? (
						<p className="help">
							Nothing was chosen yet; the one-time PIN is used until you save.
						</p>
					) : null}
					{error ? (
						<Banner kind="error" title="The login methods were not saved">
							{error}
						</Banner>
					) : null}
					{failed.length > 0 ? (
						<Banner kind="warn" title="Some names were not updated">
							{failed.map((f) => `${f.hostname}: ${f.message}`).join(" · ")}.
							neod repairs them on its next check.
						</Banner>
					) : null}
					<div className="row g8">
						<Button
							variant="primary"
							loading={busy}
							disabled={!canSave}
							onClick={() => void save()}
						>
							Save login methods
						</Button>
					</div>
				</div>
			)}
			<div className="help">
				The default for every protected name that does not choose its own;
				saving updates those names in Cloudflare. {EMAIL_CLAIM_HELP}
			</div>
		</div>
	);
}
