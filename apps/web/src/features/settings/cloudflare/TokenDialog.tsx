import { SetTokenInput } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { refreshCloudflare } from "./queries";
import { TokenKinds } from "./TokenKinds";

/** The scopes the management token needs, as the owner picks them in the Cloudflare dashboard. */
export const TOKEN_SCOPE_HELP = [
	"Account > Cloudflare Tunnel: Edit",
	"Account > Access: Apps and Policies: Edit",
	"Account > Access: Organizations, Identity Providers, and Groups: Read",
	"Zone > DNS: Edit",
	"Zone > Zone: Read",
];

/**
 * Pastes a new management token (first one or a rotation). The field is write-only: it starts empty, is a password input, and
 * the text is dropped from the page state as soon as the server has answered. The server verifies the token before it
 * replaces the old one; an old login asks for the password first.
 */
export function TokenDialog({
	rotate,
	onClose,
}: {
	rotate: boolean;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [token, setToken] = useState("");
	const [attempted, setAttempted] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const invalid = !SetTokenInput.safeParse({ token: token.trim() }).success;

	const save = async () => {
		setAttempted(true);
		if (invalid) return;
		setBusy(true);
		setError(undefined);
		const pasted = token.trim();
		try {
			await retryAfterConfirm(() =>
				trpcClient.cloudflare.setToken.mutate({ token: pasted }),
			);
			setToken("");
			await refreshCloudflare(queryClient);
			toast(rotate ? "New token verified and saved" : "Token verified", {
				kind: "success",
			});
			onClose();
		} catch (cause) {
			setToken("");
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={rotate ? "Rotate API token" : "Add the Cloudflare API token"}
			subtitle="neod uses it for the tunnel, DNS records and Access applications"
			icon="key"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						icon="check"
						loading={busy}
						onClick={() => void save()}
					>
						Verify and save
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<ol className="set-ol">
					<li>
						In the Cloudflare dashboard create <TokenKinds />. This is a second
						token; the one the gateway uses for its certificate stays as it is.
					</li>
					<li>
						Grant these permissions:
						<ul className="set-ul">
							{TOKEN_SCOPE_HELP.map((scope) => (
								<li key={scope}>{scope}</li>
							))}
						</ul>
					</li>
					<li>
						Paste the token below. neod checks it before it replaces the old
						one.
					</li>
				</ol>
				<Field
					label="New API token"
					htmlFor="cf-token"
					error={
						attempted && invalid
							? "Paste the whole token (20 to 200 characters)."
							: undefined
					}
					help={
						rotate
							? "The old token keeps working until you revoke it in the dashboard. neod never shows a saved token again."
							: "neod never shows a saved token again, only its last four characters."
					}
				>
					<input
						id="cf-token"
						className="control mono"
						type="password"
						autoComplete="off"
						spellCheck={false}
						placeholder="Paste the token"
						value={token}
						disabled={busy}
						onChange={(event) => setToken(event.target.value)}
					/>
				</Field>
				{error ? (
					<Banner kind="error" title="The token was not saved">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
