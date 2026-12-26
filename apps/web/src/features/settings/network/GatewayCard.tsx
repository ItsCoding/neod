import type { GatewayStatus } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Field, Input } from "@/components/ui/fields";
import { Kv, type KvItem } from "@/components/ui/kv";
import { SectionHead } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { TokenKinds } from "../cloudflare/TokenKinds";
import { errorText } from "../format";
import { DisableGatewayDialog } from "./DisableGatewayDialog";
import { gatewayKey } from "./queries";
import { TokenField } from "./TokenField";
import { useNamesForm } from "./useNamesForm";

const DAY = 86_400_000;
const LOCKED_NAMES_HELP =
	"The names cannot change while the panel is closed on the plain address. Open it again first: run sudo neo gateway unlock on this host.";

/** "Certificate valid · 71 days left" and friends, from the status. */
export function certificateLabel(
	certificate: GatewayStatus["certificate"],
	now = Date.now(),
): { text: string; kind: "running" | "warn" | "error" | "stopped" } {
	const days =
		certificate.notAfter === null
			? null
			: Math.max(0, Math.ceil((certificate.notAfter - now) / DAY));
	switch (certificate.state) {
		case "valid":
			return {
				text: `Certificate valid${days === null ? "" : ` · ${days} day${days === 1 ? "" : "s"} left`}`,
				kind: "running",
			};
		case "expiring":
			return {
				text: `Certificate expires soon${days === null ? "" : ` · ${days} day${days === 1 ? "" : "s"} left`}`,
				kind: "warn",
			};
		case "pending":
			return { text: "Certificate requested, waiting", kind: "warn" };
		case "failed":
			return { text: "Certificate failed", kind: "error" };
		default:
			return { text: "No certificate", kind: "stopped" };
	}
}

/** The listen addresses as one line; "not listening" when neither is set. */
export function listenLabel(listen: GatewayStatus["listen"]): string {
	const parts = [
		listen.lan ? `LAN ${listen.lan}` : null,
		listen.tailscale ? `Tailscale ${listen.tailscale}` : null,
	].filter((part): part is string => part !== null);
	return parts.length > 0 ? parts.join(" · ") : "Not listening";
}

/** The read-only rows. The ACME CA row exists only when the certificate comes from ACME (NEO_GATEWAY_ISSUER). */
export function gatewayInfoRows(status: GatewayStatus): KvItem[] {
	const rows: KvItem[] = [
		{
			k: "Certificate issuer",
			value: status.certificate.issuer ?? "None yet",
		},
	];
	if (status.issuer === "acme")
		rows.push({
			k: "ACME CA",
			value:
				status.acmeCa === "production"
					? "Let's Encrypt (production)"
					: "Let's Encrypt staging (test certificates, not trusted by browsers)",
		});
	rows.push(
		{
			k: "Panel origins",
			value:
				status.panelOrigins.length > 0
					? status.panelOrigins.join(", ")
					: "None",
			mono: true,
		},
		{
			k: "Listen address",
			value: listenLabel(status.listen),
			mono: true,
		},
	);
	return rows;
}

/** Settings > Network: the base domain, the sub-domain, the Cloudflare token, Caddy and the wildcard certificate. */
export function GatewayCard({ status }: { status: GatewayStatus }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const form = useNamesForm(status.names);
	const [replacing, setReplacing] = useState(false);
	const [renewing, setRenewing] = useState(false);
	const [renewError, setRenewError] = useState<string>();
	const [applying, setApplying] = useState(false);
	const [applyError, setApplyError] = useState<string>();
	const [disabling, setDisabling] = useState(false);

	const hasToken = status.token.set;
	const showSaved = hasToken && !replacing;
	const cert = certificateLabel(status.certificate);
	const namesChanged =
		status.names?.base !== form.base.trim() ||
		status.names?.sub !== form.sub.trim();

	// A rename would take the HTTPS address away from a panel that is closed on the plain one.
	const namesLocked = status.locked && status.names !== null;
	const panelHost = status.panelUrl?.replace(/^https:\/\//, "") ?? "";

	const save = async () => {
		const next = await form.save();
		if (!next) return;
		setReplacing(false);
		toast("Names and certificate saved", { kind: "success" });
	};

	const applyNow = async () => {
		setApplying(true);
		setApplyError(undefined);
		try {
			const result = await retryAfterConfirm(() =>
				trpcClient.network.gateway.applyNow.mutate(),
			);
			await queryClient.invalidateQueries({ queryKey: gatewayKey });
			if (result.ok)
				toast(result.changed ? "Configuration applied" : "Already up to date", {
					kind: "success",
				});
			else
				setApplyError(
					result.message ?? "Caddy did not take the configuration.",
				);
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				setApplyError(errorText(cause));
		} finally {
			setApplying(false);
		}
	};

	const renew = async () => {
		setRenewing(true);
		setRenewError(undefined);
		try {
			await retryAfterConfirm(() => trpcClient.network.gateway.renew.mutate());
			await queryClient.invalidateQueries({ queryKey: gatewayKey });
			toast("Certificate renewal requested", { kind: "success" });
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				setRenewError(errorText(cause));
		} finally {
			setRenewing(false);
		}
	};

	return (
		<section aria-label="Internal DNS and gateway">
			<SectionHead
				title="Internal DNS & gateway"
				desc="Private names such as jelly.lab.example.org are served by Caddy over HTTPS with one wildcard certificate, and resolved by two small DNS servers on this host."
				actions={
					<div className="set-gw-badges">
						<Badge kind={status.caddy.running ? "running" : "stopped"} dot>
							{status.caddy.running
								? "Gateway · Caddy running"
								: "Caddy not running"}
						</Badge>
						{status.configured ? (
							<Badge kind={cert.kind} dot>
								{cert.text}
							</Badge>
						) : null}
					</div>
				}
			/>
			<div className="card card-b set-gw-form">
				{status.caddy.lastApply && !status.caddy.lastApply.ok ? (
					<Banner kind="error" title="Caddy did not take the configuration">
						{status.caddy.lastApply.message}
					</Banner>
				) : null}
				{status.certificate.state === "failed" && status.certificate.message ? (
					<Banner kind="error" title="No certificate">
						{status.certificate.message}
					</Banner>
				) : null}
				<div className="set-gw-names">
					<Field
						label="Base domain"
						htmlFor="gw-base"
						help={
							namesLocked
								? LOCKED_NAMES_HELP
								: "Your domain. Its public zone stays at Cloudflare."
						}
					>
						<Input
							id="gw-base"
							mono
							placeholder="example.org"
							readOnly={namesLocked}
							value={form.base}
							onChange={(event) => form.setBase(event.target.value)}
						/>
					</Field>
					<Field
						label="Internal sub-domain"
						htmlFor="gw-sub"
						help={
							namesLocked
								? LOCKED_NAMES_HELP
								: `Names look like jelly.${form.sub.trim() || "lab"}.${form.base.trim() || "example.org"}`
						}
					>
						<Input
							id="gw-sub"
							mono
							placeholder="lab"
							readOnly={namesLocked}
							value={form.sub}
							onChange={(event) => form.setSub(event.target.value)}
						/>
					</Field>
				</div>
				<ChangedMeanwhile show={form.meanwhile} onLoad={form.load} />
				<Field
					label="Cloudflare API token"
					htmlFor="gw-token"
					help={
						<>
							Used only for the Let’s Encrypt DNS challenge (and the optional
							public wildcard). Needs Zone:Zone:Read and Zone:DNS:Edit on this
							one zone. Create <TokenKinds />.
						</>
					}
				>
					<TokenField
						id="gw-token"
						value={form.token}
						onChange={form.setToken}
						check={form.check}
						onCheck={() => void form.test()}
						saved={showSaved ? status.token : undefined}
						onReplace={() => setReplacing(true)}
					/>
				</Field>
				{form.error ? (
					<p role="alert" className="text-sm text-bad">
						{form.error}
					</p>
				) : null}
				{renewError ? (
					<p role="alert" className="text-sm text-bad">
						{renewError}
					</p>
				) : null}
				{applyError ? (
					<p role="alert" className="text-sm text-bad">
						{applyError}
					</p>
				) : null}
				<div className="set-gw-acts">
					<Button
						variant="primary"
						loading={form.saving}
						disabled={
							form.saving ||
							(namesLocked && namesChanged) ||
							(hasToken && !replacing && !namesChanged) ||
							(!hasToken && form.token === "")
						}
						onClick={() => void save()}
					>
						{status.configured ? "Save" : "Set up names and certificate"}
					</Button>
					{status.configured ? (
						<Button
							loading={applying}
							disabled={applying}
							onClick={() => void applyNow()}
						>
							Re-apply now
						</Button>
					) : null}
					{status.configured ? (
						<Button
							icon="restart"
							loading={renewing}
							disabled={renewing}
							onClick={() => void renew()}
						>
							Renew certificate now
						</Button>
					) : null}
				</div>
				<Kv compact items={gatewayInfoRows(status)} />
				<p className="muted" style={{ fontSize: 12, lineHeight: 1.5 }}>
					The ACME CA and the certificate issuer are set in /etc/neo/neo.env
					(restart neod after a change). The listen addresses follow the host's
					LAN and Tailscale addresses.
				</p>
				{status.configured ? (
					<Banner kind="warn" title="Danger zone">
						<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
							Turning the gateway off removes the internal names and their
							certificate from the gateway. The panel stays reachable on the
							server's plain address. Public addresses served through the
							Cloudflare Tunnel (published stacks and machines, the webhook
							address of git stacks, the panel's public address) stop too until
							the gateway is set up again.
						</p>
						<div className="set-gw-acts">
							<Button variant="danger" onClick={() => setDisabling(true)}>
								Turn the gateway off…
							</Button>
						</div>
					</Banner>
				) : null}
				<DisableGatewayDialog
					panelHost={panelHost}
					open={disabling}
					onOpenChange={setDisabling}
				/>
			</div>
		</section>
	);
}
