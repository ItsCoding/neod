import {
	DeepLinkError,
	type VsCodeSessionStatus,
	vscodeRemoteUrl,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";
import { computerHint, defaultSshHost } from "./vscode-model";

const HOST_KEY = (target: string) => `neo-vscode-host:${target}`;

function remembered(target: string): string | null {
	try {
		return localStorage.getItem(HOST_KEY(target));
	} catch {
		return null;
	}
}

/**
 * "On this computer (VS Code)": a `vscode://vscode-remote/ssh-remote+<user>@<host>/<folder>` link that opens the owner's own
 * VS Code (Remote - SSH) on the session's directory. No server work. The address is the one the owner's computer uses:
 * a machine's own, or, for this host, the name this page was reached by (editable, and remembered).
 */
export function VsCodeComputerDialog({
	sessionId,
	status,
	onClose,
}: {
	sessionId: string;
	status: VsCodeSessionStatus;
	onClose: () => void;
}) {
	const toast = useToast();
	const folder = useQuery({
		queryKey: ["vscode", "folder", sessionId],
		queryFn: () => trpcClient.vscode.folder.query({ sessionId }),
		// The directory is where the session is now.
		staleTime: 0,
		gcTime: 0,
	});
	const [host, setHost] = useState(
		() =>
			remembered(status.target) ??
			defaultSshHost(status, window.location.hostname),
	);
	const link = useMemo(() => {
		try {
			return {
				url: vscodeRemoteUrl({
					user: status.user,
					host,
					port: status.ssh.port,
					folder: folder.data?.folder ?? null,
				}),
				error: null,
			};
		} catch (error) {
			return {
				url: null,
				error:
					host.trim() === ""
						? "Enter the name or address your computer uses to reach this machine."
						: error instanceof DeepLinkError
							? error.message
							: "That address cannot be used.",
			};
		}
	}, [host, status.user, status.ssh.port, folder.data?.folder]);

	const copy = () => {
		if (!link.url) return;
		copyText(link.url).then(
			() => toast("Link copied", { kind: "success", duration: 1500 }),
			() => toast("The browser did not allow copying", { kind: "error" }),
		);
	};
	const remember = () => {
		try {
			localStorage.setItem(HOST_KEY(status.target), host.trim());
		} catch {
			// no storage: the address is asked again next time
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Open on this computer"
			subtitle={`${status.machineLabel}, as ${status.user}`}
			icon="monitor"
			size="md"
			footer={
				<>
					<Button onClick={onClose}>Close</Button>
					<Button icon="copy" onClick={copy} disabled={!link.url}>
						Copy link
					</Button>
					{link.url ? (
						<Button asChild variant="primary" icon="external-link">
							<a href={link.url} onClick={remember}>
								Open in VS Code
							</a>
						</Button>
					) : (
						<Button variant="primary" icon="external-link" disabled>
							Open in VS Code
						</Button>
					)}
				</>
			}
		>
			<div className="trm-vsc">
				<Field
					label="Address of the machine"
					htmlFor="vsc-host"
					help={computerHint(host.trim(), status.ssh.port)}
					error={link.error ?? undefined}
				>
					<Input
						id="vsc-host"
						mono
						value={host}
						invalid={link.error !== null}
						onChange={(event) => setHost(event.target.value)}
						onBlur={remember}
					/>
				</Field>
				<Field label="Folder">
					<p className="trm-vsc-folder mono">
						{folder.isPending
							? "Reading the session's directory…"
							: (folder.data?.folder ??
								"Not known: VS Code opens the machine's root folder")}
					</p>
				</Field>
				{link.url ? (
					<Field label="Link">
						<p className="trm-vsc-url mono">{link.url}</p>
					</Field>
				) : null}
			</div>
		</Dialog>
	);
}
