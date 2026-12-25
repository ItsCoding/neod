import type { SshServerView } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useVsCodeFeature } from "../vscode";
import { serversKey, useRefreshServers } from "./queries";
import { namesList } from "./words";

/** Removes a saved server; a jump host that others go through is not removed. */
export function RemoveServerDialog({
	server,
	servers,
	onClose,
	onRemoved,
}: {
	server: SshServerView;
	servers: readonly SshServerView[];
	onClose: () => void;
	onRemoved: () => void;
}) {
	const retry = useRetryAfterConfirm();
	const refresh = useRefreshServers();
	const toast = useToast();
	const [takeKey, setTakeKey] = useState(false);
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	const behind = servers
		.filter((s) => server.usedAsJumpBy.includes(s.id))
		.map((s) => s.name);
	// removing a server takes nothing of the "Claude Code" plugin off it. The switch alone says so: no look at the server, which
	// would sign in to it and hold the sentence back while it sleeps
	const claude = useQuery({
		queryKey: [...serversKey, "claude", server.id, "switch"],
		queryFn: () =>
			trpcClient.sshServers.claude.query({ id: server.id, look: false }),
		enabled: behind.length === 0,
		retry: false,
	});

	// "VS Code" is taken off with the server, and needs the server for that
	const vscodeFeature = useVsCodeFeature();
	const vscode = useQuery({
		queryKey: [...serversKey, "vscode", server.id],
		queryFn: () => trpcClient.sshServers.vscode.query({ id: server.id }),
		enabled: vscodeFeature && behind.length === 0,
		retry: false,
	});

	const remove = async () => {
		setBusy(true);
		setFailure(undefined);
		try {
			const result = await retry(
				() =>
					trpcClient.sshServers.remove.mutate({
						id: server.id,
						removeKeyFromServer: takeKey,
					}),
				{ summary: [`Remove the server ${server.name}`] },
			);
			toast(`Removed “${server.name}”`, {
				kind: result.message ? "warn" : "success",
				...(result.message ? { sub: result.message } : {}),
			});
			onRemoved();
			void refresh();
		} catch (error) {
			if (!isConfirmCancelled(error)) setFailure(errorText(error));
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
			title={`Remove “${server.name}”?`}
			icon="alert-triangle"
			tone="bad"
			size="sm"
			footer={
				behind.length > 0 ? (
					<Button onClick={onClose}>OK</Button>
				) : (
					<>
						<Button disabled={busy} onClick={onClose}>
							Cancel
						</Button>
						<Button
							variant="danger"
							solid
							loading={busy}
							disabled={busy}
							onClick={() => void remove()}
						>
							Remove server
						</Button>
					</>
				)
			}
		>
			{behind.length > 0 ? (
				<p>
					{server.name} is the jump host of {namesList(behind)}. Change those
					first.
				</p>
			) : (
				<div className="srv-remove">
					<p>
						neod forgets the server, its key or saved password and its host key.
						Sessions neod keeps itself end. Sessions kept in tmux on{" "}
						{server.name} keep running there; neod no longer lists them.
					</p>
					{claude.data?.on || claude.data?.left ? (
						<p>
							neod's Claude Code plugin stays on {server.name} for the user “
							{server.user}”: removing the server does not take it off.
						</p>
					) : null}
					{vscode.data?.on || vscode.data?.left ? (
						<p>
							neod first stops the VS Code it has open on {server.name}. It
							removes its folders there only when nothing else that uses the
							account of “{server.user}” needs them; otherwise, and when{" "}
							{server.name} does not answer, they stay.
						</p>
					) : null}
					{server.signIn.kind === "key" ? (
						<Checkbox
							label={`Also remove neod's key from ${server.name}`}
							checked={takeKey}
							onChange={(event) => setTakeKey(event.target.checked)}
						/>
					) : null}
					{failure ? (
						<Banner kind="error" title="Not done">
							{failure}
						</Banner>
					) : null}
				</div>
			)}
		</Dialog>
	);
}
