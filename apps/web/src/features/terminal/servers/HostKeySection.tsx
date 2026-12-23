import {
	hostKeyChangedText,
	type SshServerProbeResult,
	type SshServerView,
} from "@neo/shared";
import { useCallback, useEffect, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { formatDate } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { HostKeyCard } from "./HostKeyCard";
import { useRefreshServers } from "./queries";

/**
 * The host key in a server's details. When it changed, or none is trusted, the server is asked for the key it shows now,
 * and only that shown fingerprint can be trusted.
 */
export function HostKeySection({
	server,
	changed,
}: {
	server: SshServerView;
	/** A connection met another key than the trusted one (this server's, seen by itself or by one behind it). */
	changed: boolean;
}) {
	const retry = useRetryAfterConfirm();
	const refresh = useRefreshServers();
	const toast = useToast();
	const [offered, setOffered] = useState<SshServerProbeResult>();
	const [failure, setFailure] = useState<string>();
	const [busy, setBusy] = useState(false);
	const trusted = server.hostKey;
	const ask = changed || trusted === null;
	const { address, port, user, jumpId } = server;

	const probe = useCallback(() => {
		setFailure(undefined);
		setOffered(undefined);
		trpcClient.sshServers.probe
			.mutate({ address, port, user, ...(jumpId ? { jumpId } : {}) })
			.then(setOffered, (error: unknown) => setFailure(errorText(error)));
	}, [address, port, user, jumpId]);
	useEffect(() => {
		if (ask) probe();
	}, [ask, probe]);

	const key = offered?.hostKey;
	const another = key && key.fingerprint !== trusted?.fingerprint;

	const trust = async () => {
		if (!key) return;
		setBusy(true);
		setFailure(undefined);
		try {
			await retry(
				() =>
					trpcClient.sshServers.trustHostKey.mutate({
						id: server.id,
						fingerprint: key.fingerprint,
					}),
				{ summary: [`Trust the host key of ${server.name}`] },
			);
			toast(`Host key of ${server.name} trusted`, { kind: "success" });
			await refresh();
		} catch (error) {
			if (!isConfirmCancelled(error)) setFailure(errorText(error));
		} finally {
			setBusy(false);
		}
	};

	return (
		<section className="srv-sec" aria-label="Host key">
			<h3>Host key</h3>
			{changed ? (
				<Banner kind="error" title="The host key changed">
					{hostKeyChangedText(server.name)}
				</Banner>
			) : null}
			{failure ? (
				<Banner kind="error" title="Not done">
					{failure}
				</Banner>
			) : null}
			{offered && !key ? (
				<Banner kind="error" title={`${server.name} was not reached`}>
					{offered.error ?? "The server showed no host key."}
				</Banner>
			) : null}
			{changed && trusted ? (
				<>
					<div className="srv-keys">
						<div>
							<b>Trusted on {formatDate(trusted.trustedAt)}</b>
							<code className="srv-fp">{trusted.fingerprint}</code>
						</div>
						<div>
							<b>Answered now</b>
							<code className="srv-fp">
								{key ? key.fingerprint : offered || failure ? "—" : "Asking…"}
							</code>
						</div>
					</div>
					{offered && key && !another ? (
						<p className="dim">
							The server answers with the trusted key again.
						</p>
					) : null}
					{server.signIn.kind === "password" ? (
						<p>The saved password is sent to this server at the next login.</p>
					) : null}
				</>
			) : trusted ? (
				<p className="srv-trusted">
					<span className="dim">{trusted.type}</span>
					<code className="srv-fp">{trusted.fingerprint}</code>
					<span className="dim">
						Trusted on {formatDate(trusted.trustedAt)}
					</span>
				</p>
			) : key ? (
				<HostKeyCard name={server.name} {...key} />
			) : offered || failure ? null : (
				<p className="dim">Asking {server.name} for its host key…</p>
			)}
			{ask ? (
				<div className="srv-actions">
					<Button
						variant="primary"
						disabled={busy || !key || !another}
						loading={busy}
						onClick={() => void trust()}
					>
						{changed ? "Trust the new key" : "Trust this key"}
					</Button>
					<Button disabled={busy} onClick={probe}>
						Check again
					</Button>
				</div>
			) : null}
		</section>
	);
}
