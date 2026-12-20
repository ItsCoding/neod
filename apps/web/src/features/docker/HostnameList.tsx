import type { PublicHostname } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Kebab } from "@/components/ui/menu";
import { Table, Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatAgo } from "@/features/docker/format";
import { cloudflareKey } from "@/features/docker/queries";
import {
	loginText,
	policyText,
	useTunnelStatus,
} from "@/features/docker/tunnel";
import { useWideLayout } from "@/features/native/app-host";
import { HealthBadge } from "@/features/settings/cloudflare/HealthBadge";
import { copyText } from "@/lib/hooks";

/** The calls the list makes on a name. A stack and a machine have their own routers; the rows and their actions are the same. */
export type HostnameApi = {
	test: (id: string) => Promise<{
		ok: boolean;
		status: number | null;
		ms: number | null;
		error: string | null;
	}>;
	setEnabled: (id: string, enabled: boolean) => Promise<unknown>;
	remove: (id: string) => Promise<unknown>;
	takeOver: (id: string) => Promise<unknown>;
};

function DnsCell({ h }: { h: PublicHostname }) {
	return h.dns === "pending" ? (
		<span className="dkr-dns is-wait">
			<Icon name="loader" size="sm" spin />
			Creating…
		</span>
	) : h.dns === "ok" ? (
		<span className="dkr-dns is-ok">
			<Icon name="check-circle" size="sm" />
			CNAME → tunnel
		</span>
	) : (
		<span className="dkr-dns is-bad">
			<Icon name="alert-circle" size="sm" />
			{h.dns === "missing" ? "Not found" : h.dns}
		</span>
	);
}

/** The reason an enabled name answers nothing right now (the machine is stopped, or reports another address). */
function NotServed({ text }: { text: string | null | undefined }) {
	return text ? (
		<span className="dim t12">
			<Icon name="alert-circle" size="sm" /> {text}
		</span>
	) : null;
}

/**
 * The public names of a stack or a machine: a table on desktop, rows on a phone, with test, enable, edit, take over and delete.
 * `targetOf` is what the name points at (the service and port of a stack, the port and scheme of a machine's name).
 */
export function HostnameList({
	hostnames,
	api,
	refresh,
	onEdit,
	canEdit = true,
	notServed,
	targetLabel,
	targetOf,
	ownerKeeps,
}: {
	hostnames: PublicHostname[];
	api: HostnameApi;
	refresh: () => void;
	onEdit: (h: PublicHostname) => void;
	/** False: the name can be tested, disabled and removed but not edited (a machine without a web address). */
	canEdit?: boolean;
	/** Why an enabled name is not served right now (shown under the name), or null when it is. */
	notServed?: (h: PublicHostname) => string | null;
	targetLabel: string;
	targetOf: (h: PublicHostname) => string;
	/** "The stack keeps running." */
	ownerKeeps: string;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retry = useRetryAfterConfirm();
	const wide = useWideLayout();
	const status = useTunnelStatus(true);
	const [deleting, setDeleting] = useState<PublicHostname | null>(null);
	const [takingOver, setTakingOver] = useState<PublicHostname | null>(null);
	const health = status.data?.health?.findings;

	const test = async (h: PublicHostname) => {
		try {
			const r = await api.test(h.id);
			toast(r.ok ? `${h.hostname} answers` : `${h.hostname} does not answer`, {
				kind: r.ok ? "success" : "error",
				sub: r.ok
					? `${r.status ?? "OK"} · ${r.ms ?? "?"} ms`
					: (r.error ?? undefined),
			});
			refresh();
		} catch (error) {
			toast.error(`Could not test ${h.hostname}`, error);
		}
	};
	const toggle = async (h: PublicHostname) => {
		try {
			await retry(() => api.setEnabled(h.id, !h.enabled));
			refresh();
		} catch (error) {
			toast.error(
				`Could not turn ${h.hostname} ${h.enabled ? "off" : "on"}`,
				error,
			);
		}
	};
	const remove = async (h: PublicHostname) => {
		await api.remove(h.id);
		refresh();
		toast(`${h.hostname} removed`, { kind: "success" });
	};
	/** The owner confirmed: the foreign CNAME now points at the tunnel and carries neo's tag (the server checks the rest). */
	const takeOver = async (h: PublicHostname) => {
		// A refusal stays in the dialog (design rule 2): the caller is the confirm dialog, which shows it.
		await retry(() => api.takeOver(h.id));
		refresh();
		void queryClient.invalidateQueries({ queryKey: cloudflareKey });
		toast(`${h.hostname} now points at the tunnel`, { kind: "success" });
	};
	const menu = (h: PublicHostname) => [
		{
			label: "Test address",
			icon: "zap" as const,
			onSelect: () => void test(h),
		},
		{
			label: "Open",
			icon: "external-link" as const,
			onSelect: () =>
				window.open(`https://${h.hostname}`, "_blank", "noopener"),
		},
		{
			label: "Copy address",
			icon: "copy" as const,
			onSelect: () => void copyText(`https://${h.hostname}`),
		},
		{ divider: true as const },
		...(h.dns === "conflict"
			? [
					{
						label: "Take over the DNS record…",
						icon: "tunnel" as const,
						onSelect: () => setTakingOver(h),
					},
				]
			: []),
		...(canEdit
			? [{ label: "Edit…", icon: "edit" as const, onSelect: () => onEdit(h) }]
			: []),
		{
			label: h.enabled ? "Disable" : "Enable",
			icon: h.enabled ? ("pause" as const) : ("play" as const),
			onSelect: () => void toggle(h),
		},
		{ divider: true as const },
		{
			label: "Remove address…",
			icon: "trash" as const,
			danger: true,
			onSelect: () => setDeleting(h),
		},
	];

	return (
		<>
			{wide ? (
				<Table
					rows={hostnames}
					rowKey={(h) => h.id}
					rowAttrs={(h) => ({ "data-off": !h.enabled })}
					columns={[
						{
							key: "host",
							label: "Address",
							render: (h) => (
								<div className="cell-name">
									<Tile
										icon={h.access.mode === "access" ? "shield" : "globe"}
									/>
									<div className="name-2">
										<b className="mono dkr-hn">{h.hostname}</b>
										<HealthBadge findings={health} hostnameId={h.id} />
										<NotServed text={h.enabled ? notServed?.(h) : null} />
									</div>
									{h.enabled ? null : (
										<Badge kind="stopped" sq>
											Disabled
										</Badge>
									)}
								</div>
							),
						},
						{
							key: "service",
							label: targetLabel,
							width: "150px",
							render: (h) => <span className="mono t12">{targetOf(h)}</span>,
						},
						{
							key: "access",
							label: "Access",
							width: "230px",
							render: (h) => (
								<div className="dkr-acc">
									<Badge kind={h.access.mode === "access" ? "info" : "warn"} sq>
										{h.access.mode === "access"
											? "Cloudflare Access"
											: "Public"}
									</Badge>
									{h.access.mode === "access" ? (
										<div className="dkr-acc-m">
											{h.access.emails.map((e) => (
												<span key={e} className="dkr-mail is-sm">
													{e}
												</span>
											))}
										</div>
									) : null}
									{h.access.mode === "access" ? (
										<span className="dim t12">{loginText(h, status.data)}</span>
									) : null}
								</div>
							),
						},
						{
							key: "dns",
							label: "DNS",
							width: "140px",
							render: (h) => <DnsCell h={h} />,
						},
						{
							key: "check",
							label: "Last check",
							width: "130px",
							render: (h) =>
								h.lastCheck ? (
									<div className="dkr-ld">
										<b>{formatAgo(h.lastCheck.at)}</b>
										<span>
											{h.lastCheck.ok
												? `${h.lastCheck.ms ?? "?"} ms · ${h.lastCheck.status ?? "OK"}`
												: (h.lastCheck.error ?? "failed")}
										</span>
									</div>
								) : (
									<span className="dim">never</span>
								),
						},
						{
							key: "actions",
							srLabel: "Actions",
							width: "128px",
							align: "r" as const,
							render: (h) => (
								<div className="cell-actions">
									<Button
										size="sm"
										variant="ghost"
										icon="zap"
										onClick={() => void test(h)}
									>
										Test
									</Button>
									<Kebab items={menu(h)} label={`Actions for ${h.hostname}`} />
								</div>
							),
						},
					]}
				/>
			) : (
				<div className="card tbl-card">
					<div className="list">
						{hostnames.map((h) => (
							<div
								key={h.id}
								className={`lrow dkr-hrow${h.enabled ? "" : " is-off"}`}
							>
								<Tile icon={h.access.mode === "access" ? "shield" : "globe"} />
								<div className="name-2">
									<b className="mono" style={{ fontSize: 12.5 }}>
										{h.hostname}
									</b>
									<span>{policyText(h, status.data)}</span>
									<span className="mono">
										{targetOf(h)} · {h.dns === "ok" ? "DNS ok" : "DNS pending"}
										{h.enabled ? "" : " · disabled"}
									</span>
									<HealthBadge findings={health} hostnameId={h.id} />
									<NotServed text={h.enabled ? notServed?.(h) : null} />
								</div>
								<Kebab items={menu(h)} label={`Actions for ${h.hostname}`} />
							</div>
						))}
					</div>
				</div>
			)}
			{takingOver ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setTakingOver(null)}
					title={`Take over ${takingOver.hostname}?`}
					danger
					confirmLabel="Take over address"
					message={`${takingOver.hostname} has a DNS record that neod did not create. Taking it over replaces that CNAME with neod's record to the tunnel. Only do it if you no longer need the old target. neod does not touch an Access application that is not its own.`}
					onConfirm={() => takeOver(takingOver)}
				/>
			) : null}
			{deleting ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setDeleting(null)}
					title={`Remove ${deleting.hostname}?`}
					confirmLabel="Remove address"
					danger
					message={`The public address stops working and its DNS record is removed from Cloudflare. ${ownerKeeps}`}
					onConfirm={() => remove(deleting)}
				/>
			) : null}
		</>
	);
}

/** The card of a name with no public hostname: reachable on the private network only, with the button that starts publishing. */
export function PrivateOnlyCard({
	text,
	disabled,
	disabledHint,
	onPublish,
}: {
	text: string;
	disabled: boolean;
	disabledHint?: string;
	onPublish: () => void;
}) {
	const hintId = useId();
	return (
		<section className="card dkr-lan">
			<div className="dkr-lan-h">
				<span className="dkr-lan-ic">
					<Icon name="network" size="lg" />
				</span>
				<div className="grow">
					<h3>Private network only</h3>
					<p>{text}</p>
				</div>
			</div>
			<div className="dkr-lan-a">
				<Button
					variant="primary"
					icon="tunnel"
					disabled={disabled}
					aria-describedby={disabled && disabledHint ? hintId : undefined}
					onClick={onPublish}
				>
					Publish via tunnel
				</Button>
				{disabled && disabledHint ? (
					<span id={hintId} className="dim t12">
						{disabledHint}
					</span>
				) : null}
			</div>
		</section>
	);
}
