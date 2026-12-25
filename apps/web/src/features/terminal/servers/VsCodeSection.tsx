import type { SshServerView, SshServerVsCode } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { serversKey, useRefreshServers } from "./queries";

/** How neod's VS Code reaches the server, which depends on how neod signs in there. */
function access(server: SshServerView): string {
	const { signIn } = server;
	if (signIn.kind === "password")
		return "connects to that program over the sign-in with your saved password. Nothing in authorized_keys is changed.";
	if (signIn.source === "vault")
		return `connects to that program with your key “${signIn.vaultKeyName ?? "from Keys & tokens"}”. neod changes nothing in authorized_keys.`;
	return "lets neod's key open connections to that program: the key may then forward ports there.";
}

/** "VS Code" in a saved server's details: the switch, and what may still be there after it is off. */
export function VsCodeSection({ server }: { server: SshServerView }) {
	const { id, name, user } = server;
	const retry = useRetryAfterConfirm();
	const client = useQueryClient();
	const refresh = useRefreshServers();
	const key = [...serversKey, "vscode", id];
	const query = useQuery({
		queryKey: key,
		queryFn: () => trpcClient.sshServers.vscode.query({ id }),
		retry: false,
	});
	const state = query.data;
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();

	const press = async (call: () => Promise<SshServerVsCode>, what: string) => {
		setBusy(true);
		setFailure(undefined);
		try {
			const next = await retry(call, { summary: [what] });
			client.setQueryData(key, next);
			// the key line under Sign-in, and what a session's VS Code button says
			void refresh();
			void client.invalidateQueries({ queryKey: ["vscode"] });
		} catch (error) {
			if (!isConfirmCancelled(error)) setFailure(errorText(error));
		} finally {
			setBusy(false);
		}
	};
	const off = () =>
		press(
			() => trpcClient.sshServers.vscodeOff.mutate({ id }),
			`Switch VS Code off for ${name}`,
		);

	return (
		<section className="srv-sec" aria-label="VS Code">
			<h3>VS Code</h3>
			<Switch
				label="VS Code"
				desc={`Open in VS Code for sessions here. Installs a VS Code server for the user “${user}” on this server, runs it only while it is used, and ${access(server)}`}
				checked={state?.on ?? false}
				disabled={!state || busy}
				onChange={(event) =>
					void (event.target.checked
						? press(
								() => trpcClient.sshServers.vscodeOn.mutate({ id }),
								`Switch VS Code on for ${name}`,
							)
						: off())
				}
			/>
			{busy ? <p className="dim">Asking {name}…</p> : null}
			{state?.left ? (
				<>
					<Banner kind="warn" title={`Still on ${name}`}>
						neod is off for this server. {state.note}
					</Banner>
					<div className="srv-actions">
						<Button disabled={busy} onClick={() => void off()}>
							Remove it from the server
						</Button>
					</div>
				</>
			) : state?.note ? (
				<p className="dim">{state.note}</p>
			) : null}
			{failure || query.error ? (
				<p className="err">{failure ?? errorText(query.error)}</p>
			) : null}
		</section>
	);
}
