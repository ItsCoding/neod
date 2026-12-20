import type { AutoUpdateItemView, VmSudoCheckResult } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, timeAgo } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { autoUpdateKey, useVmSudo, vmSudoKey } from "./queries";

/**
 * Passwordless sudo for the upgrade commands of one VM. neo never keeps a VM password: the owner puts the snippet in the
 * VM, and "Check" asks sudo there whether every command is allowed. `auto` stays off until a check passes.
 */
export function VmSudoCard({ item }: { item: AutoUpdateItemView }) {
	const info = useVmSudo(item.id, true);
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<VmSudoCheckResult | null>(null);

	async function check() {
		setBusy(true);
		try {
			const out = await retryAfterConfirm(() =>
				trpcClient.autoUpdate.checkVmSudo.mutate({ itemId: item.id }),
			);
			setResult(out);
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: vmSudoKey(item.id) }),
				queryClient.invalidateQueries({ queryKey: autoUpdateKey }),
			]);
		} catch (cause) {
			toast("The check did not run", { kind: "error", sub: errorText(cause) });
		} finally {
			setBusy(false);
		}
	}

	if (info.isError)
		return (
			<div className="au-card stack-8" data-testid="au-vmsudo">
				<h3 className="au-h">Passwordless sudo</h3>
				<p className="help bad-t">{errorText(info.error)}</p>
			</div>
		);
	if (!info.data)
		return (
			<div className="au-card" data-testid="au-vmsudo">
				<Skeleton lines={2} />
			</div>
		);
	const stored = item.sudoCheck ?? info.data.check;
	// the newest answer: this session's check, else the stored one (a failed check says nothing about wider rights)
	const wide = result
		? result.ok && result.broad === true
		: stored?.ok === true && stored.broad === true;
	return (
		<div className="au-card stack-8" data-testid="au-vmsudo">
			<h3 className="au-h">Passwordless sudo</h3>
			<p className="help">
				This gives neod root for upgrades in this machine. Put it in
				/etc/sudoers.d/neo-auto-update.
			</p>
			<CodeBlock
				code={info.data.snippet}
				title="/etc/sudoers.d/neo-auto-update"
				lang="text"
			/>
			<div className="row g8 wrap-f">
				<Button loading={busy} disabled={busy} onClick={() => void check()}>
					Check
				</Button>
				{stored ? (
					<span className="row g8">
						<Badge kind={stored.ok ? "success" : "error"}>
							{stored.ok ? "Passed" : "Failed"}
						</Badge>
						<span className="dim">{timeAgo(stored.at)}</span>
					</span>
				) : (
					<span className="dim">Not checked yet</span>
				)}
			</div>
			{wide ? (
				<p className="help warn-t" data-testid="au-vmsudo-broad">
					This account can run any command with sudo without a password, which
					is more than auto-update needs: it only needs the lines above. Auto
					stays allowed; you may want to narrow the account's sudo rights.
				</p>
			) : null}
			{result ? (
				<div className={result.ok ? "help" : "help bad-t"} role="status">
					{result.detail}
					{result.missing.length > 0 ? (
						<ul className="au-missing">
							{result.missing.map((line) => (
								<li key={line} className="mono">
									{line}
								</li>
							))}
						</ul>
					) : null}
				</div>
			) : stored?.detail ? (
				<p className="help">{stored.detail}</p>
			) : null}
		</div>
	);
}
