import type { CloudflareStatus } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Kv } from "@/components/ui/kv";
import { Status } from "@/components/ui/status-dot";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatDateTime } from "@/features/machines/format";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { refreshCloudflare } from "./queries";
import { TokenDialog } from "./TokenDialog";

/**
 * Account and API access. The token is write-only: this card shows `•••• abcd` (the last four characters the server
 * keeps for it), the permission rows and the dialogs to replace or remove it. Nothing here can read the token back.
 */
export function AccountCard({
	status,
	timeZone,
}: {
	status: CloudflareStatus;
	timeZone?: string;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [dialog, setDialog] = useState<"token" | undefined>();
	const [removing, setRemoving] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const token = status.token;
	const missing = token?.scopes.filter((scope) => !scope.ok) ?? [];
	const granted = (token?.scopes.length ?? 0) - missing.length;

	const recheck = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await trpcClient.cloudflare.recheck.mutate();
			await refreshCloudflare(queryClient);
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	const remove = async () => {
		setError(undefined);
		// A refusal reaches the confirm dialog, which stays open and shows it.
		await retryAfterConfirm(() => trpcClient.cloudflare.removeToken.mutate());
		await refreshCloudflare(queryClient);
		toast("Token removed", { kind: "success" });
	};

	return (
		<section aria-label="Account and API access">
			<Card
				title="Account and API access"
				subtitle="neod uses an API token to create DNS records, tunnel routes and Access applications when you publish a stack."
				actions={
					<Button size="sm" icon="key" onClick={() => setDialog("token")}>
						{status.configured ? "Rotate token…" : "Add token…"}
					</Button>
				}
			>
				<div className="stack-16">
					<Kv
						compact
						items={[
							{
								k: "Account",
								value: status.account?.name ?? "Not known yet",
							},
							...(status.account
								? [
										{
											k: "Account ID",
											value: status.account.id,
											mono: true,
											copy: status.account.id,
										},
									]
								: []),
							{
								k: "Zone",
								value:
									status.zones.length > 0 ? (
										<>
											<span className="mono">{status.zones.join(", ")}</span>{" "}
											<Badge kind="running">Active</Badge>
										</>
									) : (
										"Not known yet"
									),
							},
						]}
					/>
					<div className="field">
						<div className="label">API token</div>
						{status.configured ? (
							<div className="set-gw-tokv">
								<span className="mono">•••• {token?.last4 ?? "????"}</span>
								{token?.valid ? (
									<Status kind="running">Valid</Status>
								) : (
									<Status kind="error">Not accepted</Status>
								)}
								<Button
									size="sm"
									variant="ghost"
									onClick={() => setRemoving(true)}
								>
									Remove…
								</Button>
							</div>
						) : (
							<p className="dim">
								No token yet. Public names, the tunnel and Cloudflare Access
								need one.
							</p>
						)}
						<div className="help">
							Write-only: a saved token is never shown again.
							{token
								? ` Checked ${formatDateTime(token.checkedAt, timeZone)}.`
								: ""}
						</div>
					</div>
					{token ? (
						<div>
							<div className="row g8 wrap-f">
								<div className="label grow">Permissions</div>
								<span className="dim t12">
									{granted} of {token.scopes.length} granted
								</span>
							</div>
							<ul className="set-scopes mt8">
								{token.scopes.map((scope) => (
									<li
										key={scope.scope}
										className={scope.ok ? "set-scope" : "set-scope is-miss"}
									>
										<span className="set-scope-i">
											<Icon
												name={scope.ok ? "check" : "alert-triangle"}
												size="sm"
											/>
										</span>
										<span className="grow">{scope.scope}</span>
										{scope.ok ? (
											<Badge kind="running">OK</Badge>
										) : (
											<Badge kind="warn">Missing</Badge>
										)}
									</li>
								))}
							</ul>
						</div>
					) : null}
					{token && !token.valid ? (
						<Banner
							kind="error"
							title="Cloudflare no longer accepts the token"
							action={
								<Button size="sm" onClick={() => setDialog("token")}>
									Paste a new token
								</Button>
							}
						>
							Public names are paused until a valid token is saved.
						</Banner>
					) : missing.length > 0 ? (
						<Banner
							kind="warn"
							title={
								missing.length === 1
									? "One permission is missing"
									: `${missing.length} permissions are missing`
							}
							action={
								<Button size="sm" loading={busy} onClick={() => void recheck()}>
									Check again
								</Button>
							}
						>
							Add {missing.map((scope) => `“${scope.scope}”`).join(", ")} to the
							token in the Cloudflare dashboard, or rotate to a new token.
						</Banner>
					) : null}
					{error ? (
						<p role="alert" className="text-sm text-bad">
							{error}
						</p>
					) : null}
				</div>
			</Card>
			{dialog === "token" ? (
				<TokenDialog
					rotate={status.configured}
					onClose={() => setDialog(undefined)}
				/>
			) : null}
			<ConfirmDialog
				open={removing}
				onOpenChange={setRemoving}
				title="Remove the Cloudflare token?"
				danger
				confirmLabel="Remove token"
				message="Public names stop being managed: neod cannot change DNS records, the tunnel or Access applications until you save a token again. Existing records stay in Cloudflare."
				onConfirm={remove}
			/>
		</section>
	);
}
