import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, Field, Textarea } from "@/components/ui/fields";
import { messageOf } from "@/features/docker/useStacks";
import { parseEnvText } from "@/features/docker/wizard/state";

/**
 * Paste the contents of an `.env` file. The preview counts what is new, what overwrites an existing variable and
 * what will be stored as a secret. `onImport` receives the text and the "mark secrets by name" choice.
 */
export function EnvImportDialog({
	open,
	onOpenChange,
	existingKeys,
	onImport,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	existingKeys: string[];
	onImport: (text: string, secretsByName: boolean) => Promise<void> | void;
}) {
	const [text, setText] = useState("");
	const [secretsByName, setSecretsByName] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const rows = parseEnvText(text, secretsByName);
	const fresh = rows.filter((r) => !existingKeys.includes(r.key)).length;
	const secrets = rows.filter((r) => r.kind === "secret").length;

	const submit = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await onImport(text, secretsByName);
			setText("");
			onOpenChange(false);
		} catch (cause) {
			setError(messageOf(cause, "The import failed."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			title="Import .env"
			subtitle="Paste text; existing names are overwritten"
			icon="upload"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={() => onOpenChange(false)}>Cancel</Button>
					<Button
						variant="primary"
						disabled={rows.length === 0 || busy}
						loading={busy}
						onClick={() => void submit()}
					>
						Import
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<Field
					label="Contents"
					htmlFor="env-text"
					help="KEY=value per line. Quotes are removed."
				>
					<Textarea
						id="env-text"
						mono
						rows={9}
						value={text}
						placeholder={
							"# comments are ignored\nDB_HOST=db\nDB_PASSWORD=change-me\nAPI_TOKEN=abc123"
						}
						onChange={(e) => setText(e.target.value)}
					/>
				</Field>
				<Checkbox
					name="secrets-by-name"
					label="Mark PASSWORD, SECRET, TOKEN and KEY variables as secrets"
					checked={secretsByName}
					onChange={(e) => setSecretsByName(e.target.checked)}
				/>
				<div className="dkr-impprev" aria-live="polite">
					{rows.length ? (
						<>
							<b>{fresh} new</b>, <b>{rows.length - fresh} overwritten</b>,{" "}
							{secrets} will be encrypted as secrets
						</>
					) : (
						"Paste some lines to preview the import."
					)}
				</div>
				{error ? (
					<Banner kind="error" title="Could not import">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
