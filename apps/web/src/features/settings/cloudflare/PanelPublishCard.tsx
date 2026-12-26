import {
	type CloudflareStatus,
	PANEL_GATE_NO_LOGIN_METHODS,
	PanelPublishInput,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { loginMethodNames } from "@/features/docker/tunnel";
import { trpcClient } from "@/lib/trpc";
import { useFollowing } from "@/lib/use-following";
import { EmailList } from "./EmailList";
import { LoginMethodChoice } from "./ProviderChecklist";
import { refreshCloudflare, useIdentityProviders } from "./queries";

/**
 * Publishing the panel itself. The server decides whether it may (the Access team, a login method and the signing keys
 * must be in place) and says why not; the card shows that reason and does not offer the button until it is gone.
 */
export function PanelPublishCard({ status }: { status: CloudflareStatus }) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const panel = status.panel;
	// A change made elsewhere shows in every field that was not typed in.
	const form = useFollowing({
		label: panel.label ?? "dev-host",
		zone: status.zones[0] ?? "",
		emails:
			panel.emails.length > 0 ? panel.emails : status.access.defaultEmails,
		idpIds: panel.idpIds ?? (null as string[] | null),
	});
	const { label, zone, emails } = form.value;
	const idpIds = form.value.idpIds ?? undefined;
	const set = (patch: Partial<typeof form.value>) =>
		form.set((v) => ({ ...v, ...patch }));
	const [confirm, setConfirm] = useState<"publish" | "unpublish">();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const providers = useIdentityProviders(
		idpIds !== undefined && !panel.enabled,
	);
	const login = loginMethodNames(
		{ access: { mode: "access", emails, idpIds: panel.idpIds ?? undefined } },
		status,
	);

	const input = {
		enabled: true,
		label: label.trim(),
		zone,
		emails,
		...(idpIds ? { idpIds } : {}),
	};
	const parsed = PanelPublishInput.safeParse(input);
	// With no default chosen the gate says "choose login methods"; the panel's own pending selection answers exactly that
	// (the server checks it again when publishing and names anything else that is missing).
	const gateOk =
		panel.gate.ok ||
		(panel.gate.reason === PANEL_GATE_NO_LOGIN_METHODS &&
			(idpIds?.length ?? 0) > 0);
	const canPublish = gateOk && parsed.success;

	const run = async (enabled: boolean) => {
		// the zone of a published name is the rest of its host name; the form's zone may be empty (no token any more)
		const publishedZone =
			panel.hostname &&
			panel.label &&
			panel.hostname.startsWith(`${panel.label}.`)
				? panel.hostname.slice(panel.label.length + 1)
				: zone;
		const payload = enabled
			? input
			: {
					enabled: false,
					label: panel.label ?? label.trim(),
					zone: publishedZone,
					emails,
				};
		const checked = PanelPublishInput.safeParse(payload);
		if (!checked.success) {
			setConfirm(undefined);
			setError(
				enabled
					? "Check the host name, the domain and the allowed emails."
					: "neod could not tell which name is published. Check the host name and the domain, then try again.",
			);
			return;
		}
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.cloudflare.panel.mutate(checked.data),
			);
			form.saved(form.value);
			await refreshCloudflare(queryClient);
			toast(enabled ? "The panel is published" : "The panel is unpublished", {
				kind: "success",
			});
		} finally {
			setBusy(false);
		}
	};

	return (
		<section aria-label="Panel publishing">
			<Card
				title="Publish the panel"
				subtitle="Reach this panel from the internet through Cloudflare Access, for example from your phone on mobile data."
				actions={
					panel.enabled ? (
						<Badge kind="running" dot>
							Published
						</Badge>
					) : (
						<Badge kind="outline">Not published</Badge>
					)
				}
			>
				<div className="stack-16">
					<Banner kind="warn" title="The terminal becomes reachable">
						Anyone who passes Cloudflare Access and then signs in to neod can
						use the terminal and every machine from the internet. Allow only
						addresses you trust.
					</Banner>
					{!gateOk ? (
						<Banner kind="info" title="Not possible yet">
							{panel.gate.reason ?? "Cloudflare Access is not set up."}
						</Banner>
					) : null}
					<div className="form-grid">
						<Field
							label="Host name"
							htmlFor="cf-panel-label"
							help={
								panel.hostname
									? `Published at ${panel.hostname}`
									: "One level under your domain."
							}
						>
							<Input
								id="cf-panel-label"
								mono
								value={label}
								disabled={panel.enabled}
								suffix={zone ? `.${zone}` : undefined}
								onChange={(event) => set({ label: event.target.value })}
							/>
						</Field>
						{status.zones.length > 1 ? (
							<Field label="Zone" htmlFor="cf-panel-zone">
								<Select
									id="cf-panel-zone"
									value={zone}
									disabled={panel.enabled}
									options={status.zones}
									onChange={(event) => set({ zone: event.target.value })}
								/>
							</Field>
						) : null}
					</div>
					<div className="field">
						<div className="label">Allowed emails</div>
						<EmailList
							id="cf-panel-emails"
							label="Add an email allowed to open the panel"
							emails={emails}
							max={20}
							onChange={(next) => set({ emails: next })}
						/>
						<div className="help">
							At least one. These people get the Cloudflare login first, then
							neod&apos;s own sign-in.
						</div>
					</div>
					{panel.enabled ? (
						<div className="field">
							<div className="label">Login methods</div>
							<div className="help">
								{login && login.names.length > 0
									? `${login.names.join(", ")}${login.own ? "" : " (the default)"}. `
									: ""}
								Unpublish the panel to change them.
							</div>
						</div>
					) : (
						<LoginMethodChoice
							idPrefix="cf-panel-idps"
							status={status}
							query={providers}
							value={idpIds}
							onChange={(next) => set({ idpIds: next ?? null })}
						/>
					)}
					<ChangedMeanwhile show={form.meanwhile} onLoad={form.load} />
					{error ? (
						<Banner kind="error" title="The panel was not changed">
							{error}
						</Banner>
					) : null}
					<div className="row g8">
						{panel.enabled ? (
							<Button
								variant="danger"
								loading={busy}
								onClick={() => setConfirm("unpublish")}
							>
								Unpublish the panel…
							</Button>
						) : (
							<Button
								variant="primary"
								loading={busy}
								disabled={!canPublish}
								onClick={() => setConfirm("publish")}
							>
								Publish the panel…
							</Button>
						)}
					</div>
				</div>
			</Card>
			<ConfirmDialog
				open={confirm === "publish"}
				onOpenChange={(open) => !open && setConfirm(undefined)}
				title="Publish the panel?"
				confirmLabel="Publish panel"
				message={`neod creates ${label.trim()}.${zone} and a Cloudflare Access application for ${emails.join(", ")}. The terminal and your machines become reachable from the internet after the Access login and neod's own sign-in.`}
				onConfirm={() => run(true)}
			/>
			<ConfirmDialog
				open={confirm === "unpublish"}
				onOpenChange={(open) => !open && setConfirm(undefined)}
				title="Unpublish the panel?"
				danger
				confirmLabel="Unpublish panel"
				message="The public name and its Access application are removed. The panel stays reachable on your LAN and through Tailscale."
				onConfirm={() => run(false)}
			/>
		</section>
	);
}
