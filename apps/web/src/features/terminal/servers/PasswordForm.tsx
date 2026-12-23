import { PASSWORD_MESSAGE, SshServerPassword } from "@neo/shared";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { PasswordField } from "./ServerSignInStep";

/**
 * One password and the button that sends it. The field is emptied as the call starts; the value is held by nothing else
 * than the running call (`send` must not go through a query or a mutation: TanStack keeps their variables).
 */
export function PasswordForm({
	id,
	label,
	action,
	help,
	send,
}: {
	id: string;
	label: string;
	action: string;
	help?: string;
	send: (password: string) => Promise<unknown>;
}) {
	const [value, setValue] = useState("");
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (busy) return;
		if (value === "") return setError("Enter the password.");
		if (!SshServerPassword.safeParse(value).success)
			return setError(PASSWORD_MESSAGE);
		const password = value;
		setValue("");
		setError(undefined);
		setBusy(true);
		try {
			await send(password);
		} catch (failure) {
			if (!isConfirmCancelled(failure)) setError(errorText(failure));
		} finally {
			setBusy(false);
		}
	};

	return (
		<form className="srv-pw" onSubmit={submit} noValidate>
			<PasswordField
				id={id}
				label={label}
				help={help}
				error={error}
				value={value}
				onChange={(next) => {
					setValue(next);
					setError(undefined);
				}}
			/>
			<Button type="submit" loading={busy} disabled={busy}>
				{action}
			</Button>
		</form>
	);
}
