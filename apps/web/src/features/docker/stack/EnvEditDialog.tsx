import type { EnvVar } from "@neo/shared";
import { EnvKey, SECRET_KEY_RE } from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, SecretField, Switch } from "@/components/ui/fields";
import { messageOf } from "@/features/docker/useStacks";
import { useWindowCloseGuard } from "@/lib/window";

/** Add or edit one variable. A secret's current value is never sent to the browser, so editing one means entering a new value. */
export function EnvEditDialog({
	variable,
	preset,
	existing,
	onSave,
	onClose,
}: {
	variable: EnvVar | null;
	preset?: { key: string };
	existing: string[];
	onSave: (
		key: string,
		kind: "plain" | "secret",
		value: string,
	) => Promise<void>;
	onClose: () => void;
}) {
	const [key, setKey] = useState(variable?.key ?? preset?.key ?? "");
	const [secret, setSecret] = useState(
		variable
			? variable.kind === "secret"
			: SECRET_KEY_RE.test(preset?.key ?? ""),
	);
	const [touched, setTouched] = useState(false);
	const [value, setValue] = useState(variable?.value ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	// In a desktop window, closing with a half-entered variable asks first (spec 9.1).
	useWindowCloseGuard(
		key !== (variable?.key ?? preset?.key ?? "") ||
			value !== (variable?.value ?? "")
			? "This variable has not been saved."
			: null,
	);
	const keyError = !variable
		? key === ""
			? undefined
			: !EnvKey.safeParse(key).success
				? "Use letters, digits and _ (not starting with a digit)."
				: existing.includes(key)
					? `${key} already exists.`
					: undefined
		: undefined;
	const wasSecret = variable?.kind === "secret";
	const valueMissing = secret && value === "";
	const submit = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await onSave(key, secret ? "secret" : "plain", value);
			onClose();
		} catch (cause) {
			setError(messageOf(cause, "The variable could not be saved."));
		} finally {
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={variable ? `Edit ${variable.key}` : "Add variable"}
			icon={variable ? "edit" : "plus"}
			size="sm"
			phone="full"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={busy || key === "" || Boolean(keyError) || valueMissing}
						onClick={() => void submit()}
					>
						{variable ? "Save" : "Add variable"}
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<Field label="Name" htmlFor="env-key" error={keyError}>
					<Input
						id="env-key"
						mono
						value={key}
						disabled={variable !== null}
						placeholder="DATABASE_URL"
						invalid={Boolean(keyError)}
						onChange={(e) => {
							setKey(e.target.value);
							// A new variable named like a secret starts as one, until the owner decides.
							if (!variable && !touched)
								setSecret(SECRET_KEY_RE.test(e.target.value));
						}}
					/>
				</Field>
				<Field
					label={wasSecret ? "New value" : "Value"}
					htmlFor="env-value"
					help={
						wasSecret
							? "The stored value is never shown here. Enter a new one to replace it."
							: undefined
					}
				>
					{secret ? (
						<SecretField
							id="env-value"
							label="Value"
							copy={false}
							value={value}
							placeholder="secret value"
							onChange={(e) => setValue(e.target.value)}
						/>
					) : (
						<Input
							id="env-value"
							mono
							value={value}
							placeholder="value"
							onChange={(e) => setValue(e.target.value)}
						/>
					)}
				</Field>
				<Switch
					label="Store as secret"
					desc="Encrypted at rest, masked in the panel, injected only at deploy time."
					checked={secret}
					onChange={(e) => {
						setTouched(true);
						setSecret(e.target.checked);
						// A plain value stays; a stored secret has none to carry over.
						if (e.target.checked === false && wasSecret) setValue("");
					}}
				/>
				{error ? (
					<Banner kind="error" title="Could not save">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
