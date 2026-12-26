import {
	CODE_WITH_PASSKEY_GOES,
	NETWORK_TEXT,
	type TotpBeginResult,
	TotpDisableInput,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { SectionHead } from "@/components/ui/page-header";
import { useAccess } from "@/features/access/useAccess";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { totpStatusQueryKey } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "./format";
import { PASSKEYS_QUERY_KEY } from "./PasskeysCard";
import { TotpSetupDialog } from "./TotpSetupDialog";

/** Settings > Security & keys: turns the authenticator app second step on and off. */
export function TotpCard() {
	const status = useQuery({
		queryKey: totpStatusQueryKey,
		queryFn: () => trpcClient.totp.status.query(),
	});
	const [begin, setBegin] = useState<TotpBeginResult>();
	const [starting, setStarting] = useState(false);
	const [disabling, setDisabling] = useState(false);
	const [error, setError] = useState<string>();
	const retryAfterConfirm = useRetryAfterConfirm();

	const startSetup = async () => {
		setStarting(true);
		setError(undefined);
		try {
			// Kept in state only, not in the query cache: the secret is shown in the dialog and nowhere else.
			setBegin(await retryAfterConfirm(() => trpcClient.totp.begin.mutate()));
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setStarting(false);
		}
	};

	let body: ReactNode = null;
	if (status.isLoadingError) {
		body = (
			<Banner kind="error" title="Could not load two-factor status">
				{errorText(status.error)}
			</Banner>
		);
	} else if (status.data?.enabled) {
		body = (
			<div className="card card-b flex items-center justify-between gap-4">
				<div className="min0">
					<b>Authenticator app is on</b>
					<p className="muted t13">
						{status.data.recoveryCodesRemaining} of 10 recovery codes left
					</p>
				</div>
				<Button variant="danger" onClick={() => setDisabling(true)}>
					Turn off…
				</Button>
			</div>
		);
	} else if (status.data) {
		body = (
			<Banner
				kind="warn"
				title="Two-factor is off"
				action={
					<Button
						size="sm"
						variant="primary"
						loading={starting}
						disabled={starting}
						onClick={() => void startSetup()}
					>
						Set up two-factor
					</Button>
				}
			>
				Anyone with your password can sign in. Set up an authenticator app, it
				takes a minute.
			</Banner>
		);
	}

	return (
		<section>
			<SectionHead
				title="Two-factor sign-in"
				desc="A second step at sign-in, after the password. Strongly recommended, because the panel can control every machine."
			/>
			{body}
			{error ? (
				<Banner kind="error" title="Could not start set-up">
					{error}
				</Banner>
			) : null}
			{begin ? (
				<TotpSetupDialog begin={begin} onClose={() => setBegin(undefined)} />
			) : null}
			{disabling ? (
				<TotpDisableDialog onClose={() => setDisabling(false)} />
			) : null}
		</section>
	);
}

/**
 * Turns TOTP off. Needs the password and a current code, or, where the password path is off, a passkey confirmation; a refusal
 * keeps the dialog open with the server's message.
 */
function TotpDisableDialog({ onClose }: { onClose: () => void }) {
	// Off the LAN, turning two-factor off ends the way back in from here: a sign-in off the LAN needs it (NEED_2FA).
	const network = useAccess()?.network;
	const away =
		network === "tailscale" || network === "internet" ? network : undefined;
	// "Ask for the code with a passkey" goes with 2FA (spec 3.2): the dialog says so before it happens.
	const passkeys = useQuery({
		queryKey: PASSKEYS_QUERY_KEY,
		queryFn: () => trpcClient.passkeys.list.query(),
	});
	const codeWithPasskey = passkeys.data?.account.codeWithPasskey === true;
	// Where the password path is off (passwordless, or this network takes passkeys only) neither password nor code turns it off: the
	// server wants the passkey confirmation that every critical call takes there (the same status the confirm dialog reads).
	const auth = useQuery({
		queryKey: ["auth", "status"],
		queryFn: () => trpcClient.auth.status.query(),
	});
	const passwordOff = auth.data?.passkeys?.passwordOff === true;
	const retryAfterConfirm = useRetryAfterConfirm();
	const queryClient = useQueryClient();
	const [password, setPassword] = useState("");
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const input = TotpDisableInput.safeParse({
		password,
		code: code.replace(/\s/g, ""),
	});

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!passwordOff && !input.success) return;
		setBusy(true);
		setError(undefined);
		try {
			// A server that asks for the confirmation (the passkey tap) gets it, then the call runs again.
			await retryAfterConfirm(() =>
				trpcClient.totp.disable.mutate(
					passwordOff || !input.success ? {} : input.data,
				),
			);
			await queryClient.invalidateQueries({ queryKey: totpStatusQueryKey });
			// The panel's "code with a passkey" went off with it, and the card says so once.
			await queryClient.invalidateQueries({ queryKey: PASSKEYS_QUERY_KEY });
			onClose();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
			setCode("");
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Turn off two-factor?"
			subtitle="Sign-in needs only your password from now on. The recovery codes stop working."
			icon="alert-triangle"
			tone="bad"
			size="sm"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						type="submit"
						form="totp-disable-form"
						variant="danger"
						solid
						disabled={busy || (!passwordOff && !input.success)}
					>
						Turn off two-factor
					</Button>
				</>
			}
		>
			<form
				id="totp-disable-form"
				className="flex flex-col gap-4"
				onSubmit={(event) => void submit(event)}
			>
				{passwordOff ? (
					<p className="muted t13" role="note">
						Password and code do not sign in here, so they cannot turn this off
						either. neod asks you to confirm with a passkey.
					</p>
				) : (
					<>
						<Field label="Password" htmlFor="totp-disable-password">
							<Input
								id="totp-disable-password"
								type="password"
								autoComplete="current-password"
								value={password}
								onChange={(event) => setPassword(event.target.value)}
							/>
						</Field>
						<Field label="6-digit code" htmlFor="totp-disable-code">
							<Input
								id="totp-disable-code"
								mono
								autoComplete="one-time-code"
								value={code}
								onChange={(event) => setCode(event.target.value)}
							/>
						</Field>
					</>
				)}
				{codeWithPasskey ? (
					<p className="muted t13" role="note">
						{CODE_WITH_PASSKEY_GOES}
					</p>
				) : null}
				{away ? (
					<Banner kind="warn" title="Turn this off from your LAN if you can">
						You are on {NETWORK_TEXT[away]}. Without two-factor, signing in from
						Tailscale and the Internet is refused until you set it up again on
						your LAN.
					</Banner>
				) : null}
				{error ? (
					<Banner kind="error" title="Not turned off">
						{error}
					</Banner>
				) : null}
			</form>
		</Dialog>
	);
}
