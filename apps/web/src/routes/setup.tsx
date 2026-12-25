import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createRoute, useNavigate, useSearch } from "@tanstack/react-router";
import { type FormEvent, useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/fields";
import { PasswordField, UsernameHint } from "@/features/auth/AuthFields";
import { AuthScreen } from "@/features/auth/AuthScreen";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { ApprovalWait, type SignedIn } from "@/features/auth/SignInFlow";
import { NamesStep } from "@/features/setup/NamesStep";
import { setupGuard } from "@/lib/first-run";
import { meQueryKey, setCsrfToken } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import { HOST_NOUN } from "@/lib/words";
import { rootRoute } from "@/routes/__root";

/** The server's rule for the admin password (`MIN_PASSWORD_LENGTH`). */
const MIN_PASSWORD = 12;

/** One line of the checklist under a field: a tick once it holds. */
function Check({ ok, children }: { ok: boolean; children: string }) {
	return (
		<span className={ok ? "auth-check is-ok" : "auth-check"}>
			<Icon name={ok ? "check" : "circle"} size="xs" />
			{children}
		</span>
	);
}

function SetupPage() {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	// The startup link is /setup?token=<token>, so the token is prefilled from it.
	const { token: linkToken } = useSearch({ from: setupRoute.id });
	const [token, setToken] = useState(linkToken ?? "");
	// The token is read into the form; it does not stay in the address bar and in the history after that.
	useEffect(() => {
		if (linkToken !== undefined)
			void navigate({ to: "/setup", search: {}, replace: true });
	}, [linkToken, navigate]);
	const [password, setPassword] = useState("");
	const [confirm, setConfirm] = useState("");
	const [mismatch, setMismatch] = useState(false);
	const [step, setStep] = useState<"password" | "approval" | "names">(
		"password",
	);
	// The first browser is a new device like any other: the host approves it (its power button, or `sudo neo device approve <code>`).
	const [approval, setApproval] = useState<{
		challenge: string;
		via: "button" | "cli";
		code: string;
		expiresAt: number;
	}>();

	/** The owner is signed in: with the gateway built the next step is the names and the certificate, else setup is finished. */
	const signedIn = async (me: SignedIn) => {
		setCsrfToken(me.csrfToken);
		queryClient.setQueryData(meQueryKey, { csrfToken: me.csrfToken });
		// When the features cannot be read, setup is finished.
		const features: readonly string[] = await trpcClient.features.list
			.query()
			.catch(() => []);
		if (features.includes("gateway")) {
			setStep("names");
			return;
		}
		await navigate({ to: "/" });
	};
	const setup = useMutation({
		mutationFn: (input: { token: string; password: string }) =>
			trpcClient.auth.setup.mutate(input),
		// Setup creates the owner but starts no session, so sign in with the password just set. It is only in this
		// form's state, nothing keeps it. If that sign-in fails, the login page takes over.
		onSuccess: async (_owner, input) => {
			try {
				const me = await trpcClient.auth.login.mutate({
					password: input.password,
				});
				if (me.kind === "approval") {
					setApproval(me);
					setStep("approval");
					return;
				}
				if (me.kind !== "session") {
					await navigate({ to: "/login" });
					return;
				}
				await signedIn(me);
			} catch {
				await navigate({ to: "/login" });
			}
		},
	});

	function onSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setMismatch(password !== confirm);
		if (password !== confirm) return;
		setup.mutate({ token, password });
	}

	const error = mismatch ? "Passwords do not match." : setup.error?.message;

	if (step === "approval" && approval) {
		return (
			<ApprovalWait
				challenge={approval.challenge}
				via={approval.via}
				code={approval.code}
				expiresAt={approval.expiresAt}
				onSignedIn={(me) => void signedIn(me)}
				onExpired={() => void navigate({ to: "/login" })}
				onBack={() => void navigate({ to: "/login" })}
			/>
		);
	}

	if (step === "names") {
		return (
			<AuthScreen
				title="Names and certificate"
				host="idle"
				caption={location.hostname}
				facts={[{ label: "Step", value: "Names (last)" }]}
			>
				<div style={{ marginTop: 28 }}>
					<ConfirmProvider>
						<NamesStep onDone={() => void navigate({ to: "/" })} />
					</ConfirmProvider>
				</div>
			</AuthScreen>
		);
	}

	const longEnough = password.length >= MIN_PASSWORD;
	return (
		<AuthScreen
			title={`Claim this ${HOST_NOUN}`}
			subtitle="Create the admin account. This browser is approved next."
			caption="no owner yet"
			facts={[
				{ label: "Step", value: "Account" },
				{ label: "Next", value: "Approve this browser" },
			]}
		>
			<form className="auth-stack" onSubmit={onSubmit}>
				<UsernameHint />
				<div>
					<label htmlFor="setup-token" className="auth-label">
						Setup token
					</label>
					<Input
						id="setup-token"
						mono
						autoComplete="off"
						// The first empty field: the token, unless the setup link brought it.
						autoFocus={!linkToken}
						required
						value={token}
						onChange={(event) => setToken(event.target.value)}
					/>
					<p className="auth-hint">
						Run <code>sudo neo setup-token</code> on the {HOST_NOUN}: it prints
						the token and a setup link. It works for 30 minutes.
					</p>
				</div>
				<PasswordField
					id="setup-password"
					label="Admin password"
					autoComplete="new-password"
					autoFocus={Boolean(linkToken)}
					value={password}
					onChange={setPassword}
					hint={
						<Check ok={longEnough}>
							{`At least ${MIN_PASSWORD} characters`}
						</Check>
					}
				/>
				<PasswordField
					id="setup-confirm"
					label="Confirm password"
					autoComplete="new-password"
					value={confirm}
					onChange={setConfirm}
					hint={
						confirm === "" ? undefined : (
							<Check ok={password === confirm}>
								{password === confirm
									? "The passwords match"
									: "The passwords do not match yet"}
							</Check>
						)
					}
				/>
				{error ? (
					<p role="alert" className="auth-err">
						{error}
					</p>
				) : null}
				<Button
					type="submit"
					variant="primary"
					block
					loading={setup.isPending}
					disabledReason={
						password !== "" && !longEnough
							? `The password needs at least ${MIN_PASSWORD} characters.`
							: undefined
					}
				>
					Create admin
				</Button>
			</form>
		</AuthScreen>
	);
}

export const setupRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/setup",
	validateSearch: (search): { token?: string } => ({
		token: typeof search.token === "string" ? search.token : undefined,
	}),
	beforeLoad: setupGuard,
	component: SetupPage,
});
