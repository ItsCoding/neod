import { PASSWORD_CHANGE_PASSKEY } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/fields";
import { SectionHead } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import { useAccess } from "@/features/access/useAccess";
import { UsernameHint } from "@/features/auth/AuthFields";
import { totpStatusQueryKey } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "./format";

/**
 * Settings > Sign-in security > Password: the password now (and the code with two-factor on), the new one twice. The server
 * keeps this session and ends the others. Where the password cannot be changed, the card says what to do instead.
 */
export function PasswordCard() {
	const access = useAccess();
	const totp = useQuery({
		queryKey: totpStatusQueryKey,
		queryFn: () => trpcClient.totp.status.query(),
	});
	// What this network and this account ask for: the same public status the sign-in page reads.
	const auth = useQuery({
		queryKey: ["auth", "status"],
		queryFn: () => trpcClient.auth.status.query(),
	});
	const queryClient = useQueryClient();
	const toast = useToast();
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [again, setAgain] = useState("");
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const passwordOff = auth.data?.passkeys?.passwordOff === true;
	const settings = access?.levels?.settings;
	const viewOnly = settings !== undefined && settings !== "full";
	const needsCode = totp.data?.enabled === true;
	const filled =
		current !== "" &&
		next !== "" &&
		again !== "" &&
		(!needsCode || code.trim() !== "");

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!filled) return;
		setBusy(true);
		setError(undefined);
		try {
			await trpcClient.auth.changePassword.mutate({
				currentPassword: current,
				newPassword: next,
				newPasswordAgain: again,
				...(needsCode ? { code: code.replace(/\s/g, "") } : {}),
			});
			setCurrent("");
			setNext("");
			setAgain("");
			// what a new password ended: waiting browsers, sign-ins from outside
			void queryClient.invalidateQueries();
			toast("Password changed", { sub: "Every other session is signed out." });
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setCode("");
			setBusy(false);
		}
	};

	return (
		<section>
			<SectionHead
				title="Password"
				desc="Change it here. Every other session is signed out, and known browsers stay."
			/>
			{passwordOff ? (
				<Banner kind="info" title="The password is switched off here">
					{PASSWORD_CHANGE_PASSKEY}
				</Banner>
			) : viewOnly ? (
				<Banner kind="info" title="Not from this network">
					Change it on your home network, under Settings, Sign-in security.
				</Banner>
			) : (
				<form
					className="card card-b flex flex-col gap-3 set-password"
					onSubmit={(event) => void submit(event)}
				>
					<UsernameHint />
					<Field label="Password now" htmlFor="password-now">
						<Input
							id="password-now"
							type="password"
							autoComplete="current-password"
							value={current}
							onChange={(event) => setCurrent(event.target.value)}
						/>
					</Field>
					{needsCode ? (
						<Field
							label="Code"
							htmlFor="password-code"
							help="6 digits from your authenticator app."
						>
							<Input
								id="password-code"
								mono
								autoComplete="one-time-code"
								value={code}
								onChange={(event) => setCode(event.target.value)}
							/>
						</Field>
					) : null}
					<Field
						label="New password"
						htmlFor="password-new"
						help="At least 12 characters."
					>
						<Input
							id="password-new"
							type="password"
							autoComplete="new-password"
							value={next}
							onChange={(event) => setNext(event.target.value)}
						/>
					</Field>
					<Field label="New password again" htmlFor="password-again">
						<Input
							id="password-again"
							type="password"
							autoComplete="new-password"
							value={again}
							onChange={(event) => setAgain(event.target.value)}
						/>
					</Field>
					{error ? (
						<Banner kind="error" title="Not changed">
							{error}
						</Banner>
					) : null}
					<div>
						<Button type="submit" variant="primary" disabled={busy || !filled}>
							Change password
						</Button>
					</div>
				</form>
			)}
		</section>
	);
}
