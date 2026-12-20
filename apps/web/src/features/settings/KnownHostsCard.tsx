import type { KnownHost } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import type { MenuItem } from "@/components/ui/menu";
import { type Column, ResponsiveTable, Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatDate } from "@/lib/format";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";
import { errorText, shortFingerprint } from "./format";

export const KNOWN_HOSTS_QUERY_KEY = ["knownHosts", "list"] as const;

/** Host keys neo has trusted. Forgetting one makes the next connection ask again. */
export function KnownHostsCard() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [forgetting, setForgetting] = useState<KnownHost>();
	const hosts = useQuery({
		queryKey: KNOWN_HOSTS_QUERY_KEY,
		queryFn: () => trpcClient.knownHosts.list.query(),
	});

	const menu = (host: KnownHost): MenuItem[] => [
		{
			label: "Copy fingerprint",
			icon: "copy",
			onSelect: () =>
				void copyText(host.fingerprint).then(() =>
					toast("Fingerprint copied", { kind: "success", duration: 1500 }),
				),
		},
		{ divider: true },
		{
			label: "Forget host…",
			icon: "trash",
			danger: true,
			onSelect: () => setForgetting(host),
		},
	];

	const columns: Column<KnownHost>[] = [
		{
			key: "host",
			label: "Host",
			render: (host) => (
				<div className="cell-name">
					<Tile icon="monitor" />
					<div className="name-2">
						<b className="mono">{`${host.host}:${host.port}`}</b>
					</div>
				</div>
			),
		},
		{
			key: "keyType",
			label: "Key type",
			width: "120px",
			render: (host) => (
				<Badge kind="outline" sq>
					{host.keyType}
				</Badge>
			),
		},
		{
			key: "fingerprint",
			label: "Fingerprint",
			render: (host) => (
				<span className="mono t12" title={host.fingerprint}>
					{shortFingerprint(host.fingerprint)}
				</span>
			),
		},
		{
			key: "firstSeen",
			label: "First seen",
			width: "120px",
			render: (host) => (
				<span className="t12 muted">{formatDate(host.firstSeenAt)}</span>
			),
		},
	];

	if (hosts.isPending) return <Skeleton kind="rows" lines={1} />;
	if (hosts.isError) {
		return (
			<Banner kind="error" title="Could not load the known hosts">
				{errorText(hosts.error)}
			</Banner>
		);
	}
	return (
		<>
			<ResponsiveTable
				columns={columns}
				rows={hosts.data}
				rowKey={(host) => `${host.host}:${host.port}`}
				menu={menu}
				lead={() => <Tile icon="monitor" />}
				title={(host) => `${host.host}:${host.port}`}
				sub={(host) =>
					`${host.keyType} · ${shortFingerprint(host.fingerprint)}`
				}
				empty={
					<Empty
						icon="monitor"
						title="No known hosts yet"
						text="Hosts appear here the first time the Terminal connects to them."
					/>
				}
			/>
			{forgetting ? (
				<ConfirmDialog
					open
					danger
					title={`Forget ${forgetting.host}?`}
					message="The next connection asks you to trust the host key again. Use this after a machine was reinstalled."
					confirmLabel="Forget host"
					onConfirm={async () => {
						await retryAfterConfirm(() =>
							trpcClient.knownHosts.remove.mutate({
								host: forgetting.host,
								port: forgetting.port,
							}),
						);
						await queryClient.invalidateQueries({
							queryKey: KNOWN_HOSTS_QUERY_KEY,
						});
						toast(`Forgot ${forgetting.host}`, { kind: "success" });
					}}
					onOpenChange={(open) => {
						if (!open) setForgetting(undefined);
					}}
				/>
			) : null}
		</>
	);
}
