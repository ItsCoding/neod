import type { PublicHostname } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty } from "@/components/ui/empty";
import { SectionHead } from "@/components/ui/page-header";
import { NameCell, ResponsiveTable, Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import {
	policyText,
	usePublicHostnames,
	useTunnelStatus,
} from "@/features/docker/tunnel";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { refreshCloudflare } from "./queries";

const DNS_LABEL: Record<PublicHostname["dns"], string> = {
	ok: "DNS ok",
	pending: "DNS pending",
	missing: "DNS missing",
	conflict: "DNS conflict",
	error: "DNS error",
};

/** Where the name is edited. A machine name whose machine is not found has no such place. */
const stackHref = (h: PublicHostname) =>
	h.orphan
		? undefined
		: h.stack
			? `/docker/${h.stack}/publishing`
			: `/machines/${encodeURIComponent(h.machine ?? "")}/publishing`;

/** What the name points at: a stack's service, or the pinned address, port and scheme of a machine's name. */
const targetText = (h: PublicHostname) =>
	h.orphan
		? "address of a machine that is gone"
		: h.stack
			? `${h.service}:${h.port}`
			: h.target
				? `${h.target.host}:${h.target.port} ${h.target.scheme}`
				: `no target on ${h.machine}`;

const ownerText = (h: PublicHostname) =>
	h.orphan
		? "Machine not found"
		: h.stack
			? `Stack ${h.stack}`
			: `Machine ${h.machine}`;

/**
 * A mirror of every public name. Changes are made in the Publishing tab of each stack or machine. The one exception is a
 * machine name whose machine neo does not know (deleted outside neo): it has no tab any more, so it is removed here.
 */
export function HostnamesMirror() {
	const go = useGo();
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const hostnames = usePublicHostnames(true);
	const tunnel = useTunnelStatus(true);
	const [removing, setRemoving] = useState<PublicHostname | null>(null);
	const rows = hostnames.data ?? [];

	const removeOrphan = async (h: PublicHostname) => {
		// A refusal reaches the confirm dialog, which stays open and shows it.
		await retryAfterConfirm(() =>
			trpcClient.cloudflare.removeOrphanHostname.mutate({ id: h.id }),
		);
		await refreshCloudflare(queryClient);
		toast(`${h.hostname} removed`, { kind: "success" });
	};
	const removeButton = (h: PublicHostname) => (
		<Button
			size="sm"
			variant="danger"
			icon="trash"
			onClick={() => setRemoving(h)}
		>
			Remove
		</Button>
	);

	return (
		<section aria-label="Public hostnames">
			<SectionHead
				title="Public hostnames"
				count={hostnames.data?.length}
				desc="Add, change or remove hostnames in the Publishing tab of each stack or machine. A name whose machine is not found can be removed here."
				actions={
					<Badge kind="outline" icon="lock">
						Read-only
					</Badge>
				}
			/>
			{hostnames.isError ? (
				<Banner kind="error" title="Could not read the public hostnames">
					{errorText(hostnames.error)}
				</Banner>
			) : (
				<ResponsiveTable
					rows={rows}
					rowKey={(h) => h.id}
					rowHref={stackHref}
					onNavigate={go}
					empty={
						<Empty
							icon="globe"
							title="No public hostnames"
							text="Publish a stack or a machine from its Publishing tab and it appears here."
						/>
					}
					columns={[
						{
							key: "hostname",
							label: "Hostname",
							render: (h) => (
								<NameCell icon="globe" title={h.hostname} sub={ownerText(h)} />
							),
						},
						{
							key: "service",
							label: "Service",
							render: (h) => (
								<span className={h.stack ? "mono t12" : "t12"}>
									{targetText(h)}
								</span>
							),
						},
						{
							key: "policy",
							label: "Policy",
							render: (h) =>
								h.access.mode === "access" ? (
									<>
										<Badge kind="info" icon="shield">
											Access
										</Badge>{" "}
										<span className="dim t12">
											{policyText(h, tunnel.data)}
										</span>
									</>
								) : (
									<>
										<Badge icon="globe">Public</Badge>{" "}
										<span className="dim t12">no login</span>
									</>
								),
						},
						{
							key: "status",
							label: "Status",
							render: (h) =>
								h.orphan ? (
									<>
										<Badge kind="warn" dot>
											machine not found
										</Badge>{" "}
										{removeButton(h)}
									</>
								) : (
									<Badge
										kind={h.enabled && h.dns === "ok" ? "running" : "warn"}
										dot
									>
										{h.enabled ? DNS_LABEL[h.dns] : "Off"}
									</Badge>
								),
						},
					]}
					menu={(h) =>
						h.orphan
							? [
									{
										label: "Remove…",
										icon: "trash",
										danger: true,
										onSelect: () => setRemoving(h),
									},
								]
							: [
									{
										label: h.stack ? "Edit in Docker" : "Edit in Machines",
										icon: "arrow-up-right",
										href: stackHref(h),
									},
									{
										label: `Open https://${h.hostname}`,
										icon: "external-link",
										href: `https://${h.hostname}`,
									},
								]
					}
					lead={() => <Tile icon="globe" />}
					title={(h) => h.hostname}
					sub={(h) =>
						`${h.orphan ? "machine not found" : (h.stack ?? h.machine)} · ${h.access.mode === "access" ? "Access protected" : "Public"}`
					}
					trail={(h) =>
						h.orphan ? (
							<Badge kind="warn" dot>
								machine not found
							</Badge>
						) : (
							<Badge
								kind={h.enabled && h.dns === "ok" ? "running" : "warn"}
								dot
							>
								{h.enabled ? DNS_LABEL[h.dns] : "Off"}
							</Badge>
						)
					}
				/>
			)}
			{removing ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setRemoving(null)}
					title={`Remove ${removing.hostname}?`}
					danger
					confirmLabel="Remove address"
					message={`neod does not find the machine this name belonged to. Removing it deletes the name's DNS record, its Access application and its tunnel entry in Cloudflare. Nothing else is touched.`}
					onConfirm={() => removeOrphan(removing)}
				/>
			) : null}
		</section>
	);
}
