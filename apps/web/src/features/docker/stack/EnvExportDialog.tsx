import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { downloadText } from "@/features/docker/StackMenu";
import { messageOf } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";

/** `.env` text of the stack. Secrets are masked; including them asks for a signed-in session and warns about plain text. */
export function EnvExportDialog({
	name,
	onClose,
}: {
	name: string;
	onClose: () => void;
}) {
	const retry = useRetryAfterConfirm();
	const [include, setInclude] = useState(false);
	const [text, setText] = useState<string>();
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);

	const load = async (withSecrets: boolean) => {
		setBusy(true);
		setError(undefined);
		try {
			const result = await retry(() =>
				trpcClient.stacks.env.export.mutate({
					name,
					includeSecrets: withSecrets,
				}),
			);
			setText(result.text);
			setInclude(withSecrets);
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				setError(messageOf(cause, "The export failed."));
		} finally {
			setBusy(false);
		}
	};

	// The masked export is read once when the dialog opens.
	const [started, setStarted] = useState(false);
	if (!started) {
		setStarted(true);
		void load(false);
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Export .env"
			subtitle="Secrets are masked unless you include them"
			icon="download"
			size="md"
			footer={
				<>
					<Button onClick={onClose}>Close</Button>
					<Button
						variant="primary"
						icon="download"
						disabled={text === undefined}
						onClick={() => downloadText(`${name}.env`, text ?? "")}
					>
						Download .env
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<CodeBlock
					code={text ?? "# reading…"}
					lang="env"
					title={`${name}.env`}
				/>
				<Checkbox
					name="export-secrets"
					label="Include secret values"
					desc="Requires your password. The file will contain plain text secrets."
					checked={include}
					disabled={busy}
					onChange={(e) => void load(e.target.checked)}
				/>
				{error ? (
					<Banner kind="error" title="Could not export">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
