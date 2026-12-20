import type { SshKeyInfo } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import type { MenuItem } from "@/components/ui/menu";
import { RetryButton } from "@/components/ui/retry-button";
import { type Column, ResponsiveTable, Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";
import { errorText, shortFingerprint, timeAgo } from "./format";
import { PublicKeyDialog } from "./PublicKeyDialog";

export const SSH_KEYS_QUERY_KEY = ["sshKeys", "list"] as const;

/** The keys of the vault; an error means the vault cannot be read (usually: it is not set up on this host). */
export function useSshKeys() {
	return useQuery({
		queryKey: SSH_KEYS_QUERY_KEY,
		queryFn: () => trpcClient.sshKeys.list.query(),
	});
}

/** Why Import and Generate wait while the vault cannot be read. */
export const SSH_VAULT_UNAVAILABLE_REASON =
	"The key vault is not set up on this host: run sudo neo secrets init there and restart neod.";

/** The SSH key vault: public side of every key, with copy, set default and delete. Private keys never arrive here. */
export function KeyTable() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [removing, setRemoving] = useState<SshKeyInfo>();
	const [defaulting, setDefaulting] = useState<SshKeyInfo>();
	const [showing, setShowing] = useState<SshKeyInfo>();
	const keys = useSshKeys();
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: SSH_KEYS_QUERY_KEY });

	const copy = (value: string, done: string) =>
		void copyText(value).then(() =>
			toast(done, { kind: "success", duration: 1500 }),
		);

	const menu = (key: SshKeyInfo): MenuItem[] => [
		{
			label: "Copy public key",
			icon: "copy",
			onSelect: () => copy(key.publicKey, "Public key copied"),
		},
		{
			label: "Show public key…",
			icon: "key",
			onSelect: () => setShowing(key),
		},
		{
			label: "Copy fingerprint",
			icon: "copy",
			onSelect: () => copy(key.fingerprint, "Fingerprint copied"),
		},
		{ divider: true },
		{
			label: "Set as default",
			icon: "check",
			disabled: key.isDefault,
			onSelect: () => setDefaulting(key),
		},
		{ divider: true },
		{
			label: "Delete…",
			icon: "trash",
			danger: true,
			onSelect: () => setRemoving(key),
		},
	];

	const lastUsed = (key: SshKeyInfo) =>
		key.lastUsedAt === null ? "Never" : timeAgo(key.lastUsedAt);

	const columns: Column<SshKeyInfo>[] = [
		{
			key: "name",
			label: "Key",
			render: (key) => (
				<div className="cell-name">
					<Tile icon="key" />
					<div className="name-2">
						<b>
							{key.name}
							{key.isDefault ? (
								<>
									{" "}
									<Badge kind="info" sq>
										Default
									</Badge>
								</>
							) : null}
						</b>
						<span>{key.comment}</span>
					</div>
				</div>
			),
		},
		{
			key: "type",
			label: "Type",
			width: "88px",
			render: (key) => (
				<Badge kind="outline" sq>
					{key.type}
				</Badge>
			),
		},
		{
			key: "fingerprint",
			label: "Fingerprint",
			render: (key) => (
				<span className="mono t12" title={key.fingerprint}>
					{shortFingerprint(key.fingerprint)}
				</span>
			),
		},
		{
			key: "lastUsed",
			label: "Last used",
			width: "120px",
			render: (key) => <span className="t12 muted">{lastUsed(key)}</span>,
		},
	];

	if (keys.isPending) return <Skeleton kind="rows" lines={2} />;
	if (keys.isError) {
		return (
			<Banner
				kind="error"
				title="Could not load the keys"
				action={
					<RetryButton
						loading={keys.isFetching}
						onClick={() => void keys.refetch()}
					/>
				}
			>
				{errorText(keys.error)} If the key vault is not set up on this host, run{" "}
				<code className="m">sudo neo secrets init</code> there and restart neod.
			</Banner>
		);
	}
	return (
		<>
			<ResponsiveTable
				columns={columns}
				rows={keys.data}
				rowKey={(key) => key.name}
				menu={menu}
				lead={() => <Tile icon="key" />}
				title={(key) => key.name}
				sub={(key) => `${key.type} · ${shortFingerprint(key.fingerprint)}`}
				trail={(key) =>
					key.isDefault ? (
						<Badge kind="info" sq>
							Default
						</Badge>
					) : (
						<span className="t12 muted">{lastUsed(key)}</span>
					)
				}
				empty={
					<Empty
						icon="key"
						title="No SSH keys"
						text="Generate a key so the Terminal can log in to your machines without passwords."
					/>
				}
			/>
			{showing ? (
				<PublicKeyDialog
					name={showing.name}
					onClose={() => setShowing(undefined)}
				/>
			) : null}
			{defaulting ? (
				<ConfirmDialog
					open
					danger
					title={`Make ${defaulting.name} the default key?`}
					message="The Terminal logs in to the host with the default key. If it is not in that user's authorized_keys, terminals stop connecting until you make an authorized key the default again."
					confirmLabel="Make default key"
					onConfirm={async () => {
						await retryAfterConfirm(() =>
							trpcClient.sshKeys.setDefault.mutate({ name: defaulting.name }),
						);
						await refresh();
						toast(`${defaulting.name} is now the default key`, {
							kind: "success",
							sub: "The Terminal offers it first.",
						});
					}}
					onOpenChange={(open) => {
						if (!open) setDefaulting(undefined);
					}}
				/>
			) : null}
			{removing ? (
				<ConfirmDialog
					open
					danger
					title={`Delete ${removing.name}?`}
					message="The default key and the only key cannot be deleted. Make another key the default first. The private key is removed from the vault and cannot be recovered."
					confirmLabel="Delete key"
					onConfirm={async () => {
						await retryAfterConfirm(() =>
							trpcClient.sshKeys.delete.mutate({ name: removing.name }),
						);
						await refresh();
						toast(`Key ${removing.name} deleted`, { kind: "success" });
					}}
					onOpenChange={(open) => {
						if (!open) setRemoving(undefined);
					}}
				/>
			) : null}
		</>
	);
}
