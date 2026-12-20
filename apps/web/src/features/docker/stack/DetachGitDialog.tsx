import type { StackDetail } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { stackDetailKey, stacksKey } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";

/**
 * Detach from git: the stack becomes a directory stack over the files its last checkout left on the host. The dialog says
 * what goes (what only a git source needs) and what stays, and that nothing is redeployed or restarted. The server wants
 * a signed-in session (the confirm dialog opens first when it is older).
 */
export function DetachGitDialog({
	stack,
	open,
	onOpenChange,
}: {
	stack: StackDetail;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retry = useRetryAfterConfirm();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	/** Set once the stack is detached but a clean-up step failed: the dialog then reports it instead of closing. */
	const [leftovers, setLeftovers] = useState<string[] | null>(null);
	const git = stack.sourceSpec.kind === "git" ? stack.sourceSpec : null;
	const folder = stack.projectDir;

	const detach = async () => {
		setBusy(true);
		setError(undefined);
		try {
			const result = await retry(() =>
				trpcClient.stacks.git.detach.mutate({
					name: stack.name,
					opId: crypto.randomUUID(),
				}),
			);
			void queryClient.invalidateQueries({
				queryKey: stackDetailKey(stack.name),
			});
			void queryClient.invalidateQueries({ queryKey: stacksKey });
			const warnings = result.warnings ?? [];
			if (warnings.length > 0) {
				// The stack is detached, but the "Removed" list above would not be true: say what is still there.
				setLeftovers(warnings);
				return;
			}
			toast(`${stack.name} is detached from git`, {
				kind: "success",
				sub: "It is a directory stack now. Nothing was redeployed.",
			});
			onOpenChange(false);
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				setError(messageOf(cause, "The stack could not be detached."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (busy) return;
				onOpenChange(next);
			}}
			title={
				leftovers
					? `${stack.name} is detached, with a warning`
					: `Detach ${stack.name} from git?`
			}
			icon="git"
			size="sm"
			persistent={busy}
			footer={
				leftovers ? (
					<Button variant="primary" onClick={() => onOpenChange(false)}>
						Done
					</Button>
				) : (
					<>
						<Button disabled={busy} onClick={() => onOpenChange(false)}>
							Cancel
						</Button>
						<Button
							variant="primary"
							loading={busy}
							onClick={() => void detach()}
						>
							Detach from git
						</Button>
					</>
				)
			}
		>
			{leftovers ? (
				<div className="stack-16">
					<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
						<b>{stack.name}</b> is a directory stack now and nothing was
						redeployed, but not everything that belonged to git could be
						removed:
					</p>
					<Banner kind="warn" title="Still there">
						<ul className="dkr-bullets">
							{leftovers.map((text) => (
								<li key={text}>{text}</li>
							))}
						</ul>
					</Banner>
				</div>
			) : (
				<div className="stack-16">
					<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
						<b>{stack.name}</b> keeps the files in{" "}
						<code className="m">{folder}</code> and becomes a directory stack.
						From then on you edit the compose file there, and deploy by hand.
					</p>
					<div className="field">
						<span className="label">Removed</span>
						<ul className="dkr-bullets">
							<li>
								The deploy key{git?.auth === "deployKey" ? "" : " (if any)"}:
								its private half is deleted from neod. Take the public key off
								the repository too.
							</li>
							<li>
								The webhook URL and its secret. Remove the webhook in the
								repository's settings.
							</li>
							<li>Polling and automatic deploys on new commits.</li>
							<li>neod's own copy of the git history of this checkout.</li>
						</ul>
					</div>
					<div className="field">
						<span className="label">Kept</span>
						<ul className="dkr-bullets">
							<li>
								The checked-out files, exactly as they are on the host now
								(including any change made there by hand).
							</li>
							<li>
								The deploy history, the deployed revision, the variables and
								secrets, published names and the running containers.
							</li>
						</ul>
					</div>
					<Banner kind="info">
						Nothing is deployed, restarted or stopped.{" "}
						{git ? (
							<>
								The repository <code className="m">{git.url}</code> is not
								contacted or changed.
							</>
						) : null}
					</Banner>
					{error ? (
						<Banner kind="error" title="Not detached">
							{error}
						</Banner>
					) : null}
				</div>
			)}
		</Dialog>
	);
}
