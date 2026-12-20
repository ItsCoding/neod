import { GenerateKeyInput, type SshKeyInfo } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { CopyField, Field, Input } from "@/components/ui/fields";
import { trpcClient } from "@/lib/trpc";
import { errorText, keyNameError } from "./format";
import { SSH_KEYS_QUERY_KEY } from "./KeyTable";

/** Creates an ed25519 key in the vault. The private key stays on the host; the public key is shown once it exists. */
export function GenerateKeyDialog({ onClose }: { onClose: () => void }) {
	const queryClient = useQueryClient();
	const [name, setName] = useState(
		() =>
			`id_neo_${(queryClient.getQueryData<SshKeyInfo[]>(SSH_KEYS_QUERY_KEY)?.length ?? 0) + 1}`,
	);
	const [comment, setComment] = useState("");
	const [attempted, setAttempted] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [created, setCreated] = useState<SshKeyInfo>();

	const nameError = keyNameError(name);
	const parsed = GenerateKeyInput.safeParse({
		name,
		comment: comment.trim() || undefined,
	});
	const commentError = parsed.success
		? undefined
		: parsed.error.issues.find((issue) => issue.path[0] === "comment")?.message;

	const submit = async () => {
		setAttempted(true);
		if (!parsed.success || nameError) return;
		setBusy(true);
		setError(undefined);
		try {
			const key = await trpcClient.sshKeys.generate.mutate(parsed.data);
			await queryClient.invalidateQueries({ queryKey: SSH_KEYS_QUERY_KEY });
			setCreated(key);
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	if (created) {
		return (
			<Dialog
				open
				onOpenChange={(open) => !open && onClose()}
				title="Key created"
				subtitle={`${created.name} · ${created.type}`}
				icon="check-circle"
				size="md"
				phone="full"
				footer={
					<Button variant="primary" onClick={onClose}>
						Done
					</Button>
				}
			>
				<Banner kind="success" title="The private key stays on this host">
					neod keeps it encrypted in the vault. Only the public key is shown
					here.
				</Banner>
				<Field label="Public key" className="mt16">
					<CopyField value={created.publicKey} label="Public key" />
				</Field>
				<Field label="Fingerprint" className="mt12">
					<CopyField value={created.fingerprint} label="Fingerprint" />
				</Field>
			</Dialog>
		);
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Generate a new SSH key"
			subtitle="Created on this host. The private key never leaves it."
			icon="key"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						icon="zap"
						disabled={busy}
						onClick={() => void submit()}
					>
						Generate key
					</Button>
				</>
			}
		>
			<Field
				label="Name"
				htmlFor="gk-name"
				help="Letters, digits, dots, dashes and underscores. This is the name in the vault."
				error={attempted ? nameError : undefined}
			>
				<Input
					id="gk-name"
					mono
					value={name}
					invalid={attempted && Boolean(nameError)}
					onChange={(event) => setName(event.target.value)}
				/>
			</Field>
			<Field
				label="Comment"
				htmlFor="gk-comment"
				optional
				className="mt16"
				help="Appended to the public key."
				error={attempted ? commentError : undefined}
			>
				<Input
					id="gk-comment"
					mono
					value={comment}
					onChange={(event) => setComment(event.target.value)}
				/>
			</Field>
			{error ? (
				<Banner kind="error" title="Not generated">
					{error}
				</Banner>
			) : null}
		</Dialog>
	);
}
