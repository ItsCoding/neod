import type {
	SshServerClaude,
	SshServerClaudeCheck,
	SshServerView,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { serversKey } from "./queries";

/** What is wrong with the plugin there; the ones an install mends have the button. */
const PLUGIN: Partial<
	Record<SshServerClaudeCheck["plugin"], { text: string; update: boolean }>
> = {
	outdated: {
		text: "The plugin there is from another version of neod. Until it is updated, its messages do not count.",
		update: true,
	},
	modified: {
		text: "The plugin's files were changed on the server, so its messages do not count.",
		update: true,
	},
	disabled: {
		text: "The plugin is turned off in Claude Code on the server.",
		update: true,
	},
	"not-installed": {
		text: "The plugin is not on the server any more.",
		update: true,
	},
	"no-cli": { text: "Claude Code is not found there any more.", update: false },
};

function missing(check: SshServerClaudeCheck): string[] {
	return [
		check.claude ? null : "Claude Code is missing on the server.",
		check.perl ? null : "perl is missing on the server: nothing arrives.",
		check.tmux
			? null
			: "tmux is missing on the server: nothing is shown without it.",
		check.jq
			? null
			: "jq is missing on the server: Claude's state comes with less detail.",
	].filter((line) => line !== null);
}

/** "Claude Code" in a saved server's details: the switch, what neod found there and what stays there. */
export function ClaudeSection({ server }: { server: SshServerView }) {
	const { id, name, user } = server;
	const retry = useRetryAfterConfirm();
	const client = useQueryClient();
	const key = [...serversKey, "claude", id];
	// it looks at the server when the switch is on and nothing is known yet: not on every look at the window
	const query = useQuery({
		queryKey: key,
		queryFn: () => trpcClient.sshServers.claude.query({ id }),
		staleTime: 60_000,
		refetchOnWindowFocus: false,
		retry: false,
	});
	const state = query.data;
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();

	const press = async (call: () => Promise<SshServerClaude>, what: string) => {
		setBusy(true);
		setFailure(undefined);
		try {
			client.setQueryData(key, await retry(call, { summary: [what] }));
		} catch (error) {
			if (!isConfirmCancelled(error)) setFailure(errorText(error));
		} finally {
			setBusy(false);
		}
	};
	const off = () =>
		press(
			() => trpcClient.sshServers.claudeOff.mutate({ id }),
			`Switch Claude Code off for ${name}`,
		);

	const plugin = state?.on && state.check ? PLUGIN[state.check.plugin] : null;
	return (
		<section className="srv-sec" aria-label="Claude Code">
			<h3>Claude Code</h3>
			<Switch
				label="Claude Code"
				desc={`Shows when Claude works, needs you or is finished, and sends a message to your devices. In the terminals neod has there, its conversations are shown as a chat you can read and write in, and you can switch on answering its dialogs from neod. Installs neod's plugin for the user “${user}” on this server.`}
				checked={state?.on ?? false}
				disabled={!state || busy}
				onChange={(event) =>
					void (event.target.checked
						? press(
								() => trpcClient.sshServers.claudeOn.mutate({ id }),
								`Install neod's Claude Code plugin on ${name}`,
							)
						: off())
				}
			/>
			{busy ? <p className="dim">Asking {name}…</p> : null}
			{state?.listening ? <p className="dim">neod hears from {name}.</p> : null}
			{state?.note ? <p className="dim">{state.note}</p> : null}
			{state?.on && state.check
				? missing(state.check).map((line) => (
						<p key={line} className="dim">
							{line}
						</p>
					))
				: null}
			{plugin ? (
				<>
					<p>{plugin.text}</p>
					{plugin.update ? (
						<div className="srv-actions">
							<Button
								variant="primary"
								disabled={busy}
								onClick={() =>
									void press(
										() => trpcClient.sshServers.claudeUpdate.mutate({ id }),
										`Update neod's Claude Code plugin on ${name}`,
									)
								}
							>
								Update
							</Button>
						</div>
					) : null}
				</>
			) : null}
			{state?.left ? (
				<>
					<Banner kind="warn" title={`Still on ${name}`}>
						neod is off for this server, but its plugin may still be there for
						the user “{user}”: the Claude Code plugin neo@neo-os,
						~/.config/neo/claude-marketplace and ~/.local/state/neo/claude.
					</Banner>
					<div className="srv-actions">
						<Button disabled={busy} onClick={() => void off()}>
							Remove it from the server
						</Button>
					</div>
				</>
			) : null}
			{failure || query.error ? (
				<p className="err">{failure ?? errorText(query.error)}</p>
			) : null}
		</section>
	);
}
