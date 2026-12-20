import { ImportKeyInput } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, SecretField, Textarea } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { errorText, KEY_NAME_HINT, keyNameError } from "./format";
import { SSH_KEYS_QUERY_KEY } from "./KeyTable";

type FormField = "name" | "privateKey" | "passphrase";

/**
 * Imports a private key into the vault. The key and the passphrase are sent once and dropped from the form the
 * moment the request goes out; they are never shown again. The call is made directly (not through useMutation)
 * so that React Query does not keep the key in its mutation cache.
 */
export function ImportKeyDialog({ onClose }: { onClose: () => void }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [name, setName] = useState("");
	const [privateKey, setPrivateKey] = useState("");
	const [passphrase, setPassphrase] = useState("");
	const [errors, setErrors] = useState<Partial<Record<FormField, string>>>({});
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const submit = async () => {
		const parsed = ImportKeyInput.safeParse({
			name,
			privateKey,
			passphrase: passphrase || undefined,
		});
		const found: Partial<Record<FormField, string>> = {};
		if (keyNameError(name)) found.name = KEY_NAME_HINT;
		if (!parsed.success) {
			for (const issue of parsed.error.issues) {
				const field = issue.path[0] as FormField;
				found[field] ??= issue.message;
			}
		}
		if (!privateKey.trim())
			found.privateKey = "Paste the private key or choose a file.";
		setErrors(found);
		if (Object.keys(found).length || !parsed.success) return;

		setPrivateKey("");
		setPassphrase("");
		setBusy(true);
		setError(undefined);
		try {
			const key = await retryAfterConfirm(() =>
				trpcClient.sshKeys.import.mutate(parsed.data),
			);
			await queryClient.invalidateQueries({ queryKey: SSH_KEYS_QUERY_KEY });
			toast(`Key ${key.name} imported`, {
				kind: "success",
				sub: `${key.type} · ${key.fingerprint.slice(0, 20)}…`,
			});
			onClose();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Import a private key"
			subtitle="neod stores it encrypted in the vault"
			icon="upload"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						icon="upload"
						disabled={busy}
						onClick={() => void submit()}
					>
						Import key
					</Button>
				</>
			}
		>
			<Field label="Name" htmlFor="ki-name" error={errors.name}>
				<Input
					id="ki-name"
					mono
					value={name}
					invalid={Boolean(errors.name)}
					onChange={(event) => setName(event.target.value)}
				/>
			</Field>
			<Field
				label="Private key"
				htmlFor="ki-pem"
				className="mt16"
				error={errors.privateKey}
				help="Paste the contents of the key file, or choose the file below."
			>
				<Textarea
					id="ki-pem"
					mono
					rows={6}
					placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
					value={privateKey}
					aria-invalid={Boolean(errors.privateKey) || undefined}
					onChange={(event) => setPrivateKey(event.target.value)}
				/>
				<input
					type="file"
					aria-label="Key file"
					className="mt8"
					onChange={(event) => {
						const file = event.target.files?.[0];
						event.target.value = "";
						if (file) void file.text().then(setPrivateKey);
					}}
				/>
			</Field>
			<Field
				label="Passphrase"
				optional
				className="mt16"
				help="Only needed if the key file is encrypted."
				error={errors.passphrase}
			>
				<SecretField
					label="Passphrase"
					copy={false}
					value={passphrase}
					onChange={(event) => setPassphrase(event.target.value)}
				/>
			</Field>
			{error ? (
				<Banner kind="error" title="Not imported">
					{error}
				</Banner>
			) : null}
		</Dialog>
	);
}
