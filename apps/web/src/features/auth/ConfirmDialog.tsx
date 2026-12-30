import {
	CONFIRM_MESSAGE,
	CONFIRM_WITH_PASSKEY,
	PASSKEY_NO_BROWSER_SUPPORT,
	PASSKEY_ONLY_CONFIRM,
	PASSKEY_WRONG_ADDRESS,
	PASSWORDLESS_CONFIRM,
	type ReauthInput,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import {
	createContext,
	type FormEvent,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { errorText } from "@/features/settings/format";
import { isConfirmRequired } from "@/lib/errors";
import { LIMIT_MS } from "@/lib/first-run";
import { setCsrfToken, totpStatusQueryKey } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import {
	confirmWithPasskey,
	passkeyBlockedReason,
	passkeyErrorText,
	passkeyWorksHere,
} from "./passkey";

/** A longer list of changes is cut here: the dialog stays a confirmation, not a report. */
const MAX_SUMMARY = 8;

/** The control that starts the confirmation takes the focus when it appears: the status arrives after the dialog opened. */
const focusOnMount = (element: HTMLElement | null) => element?.focus();

/** Rejects `requestConfirm()` when the user cancels the dialog. */
export class ConfirmCancelledError extends Error {
	constructor() {
		super("Sign-in confirmation cancelled");
		this.name = "ConfirmCancelledError";
	}
}

/** What the confirmation is for: the changes it lets through, one sentence each, listed in the dialog. */
export type ConfirmOptions = {
	summary?: readonly string[];
	/** The call takes a passkey: no password is offered. */
	passkeyOnly?: boolean;
	/** Ends when whoever asked is gone: then the prompt goes too, and nothing is sent. */
	signal?: AbortSignal;
};

type ConfirmApi = {
	requestConfirm: (options?: ConfirmOptions) => Promise<void>;
};
type Waiter = {
	options: ConfirmOptions;
	resolve: () => void;
	reject: (cause: Error) => void;
};
/** One dialog and all who wait for it. */
type Prompt = { id: symbol; waiters: readonly Waiter[] };

const ConfirmContext = createContext<ConfirmApi | null>(null);

/** `have` and then the lines of `more` it does not hold yet: each line once, so the list's keys are unique. */
function mergeLines(
	have: readonly string[],
	more: readonly string[] | undefined,
): readonly string[] {
	return [...new Set([...have, ...(more ?? [])])];
}

/**
 * App-level confirmation of a critical call (set up 2FA, save the access policy, create an API token). `requestConfirm()`
 * opens the dialog and resolves once `auth.confirm` accepts the password (and code, when TOTP is on); it rejects with
 * `ConfirmCancelledError` when the user cancels. A call made while the dialog is open is let through with the first, and its changes
 * are added to the list the dialog shows (each line once). One whose `signal` ends leaves, with its lines; the last one takes the
 * dialog with it.
 */
export function ConfirmProvider({ children }: { children: ReactNode }) {
	const asking = useRef<Prompt | null>(null);
	const [prompt, setPrompt] = useState<Prompt | null>(null);
	const show = useCallback((next: Prompt | null) => {
		asking.current = next;
		setPrompt(next);
	}, []);

	const requestConfirm = useCallback(
		(options: ConfirmOptions = {}) =>
			new Promise<void>((resolve, reject) => {
				const { signal } = options;
				if (signal?.aborted) return reject(new ConfirmCancelledError());
				const leave = () => {
					const now = asking.current;
					if (!now?.waiters.includes(waiter)) return;
					const waiters = now.waiters.filter((other) => other !== waiter);
					show(waiters.length > 0 ? { ...now, waiters } : null);
					reject(new ConfirmCancelledError());
				};
				const done = () => signal?.removeEventListener("abort", leave);
				const waiter: Waiter = {
					options,
					resolve: () => {
						done();
						resolve();
					},
					reject: (cause) => {
						done();
						reject(cause);
					},
				};
				signal?.addEventListener("abort", leave, { once: true });
				const now = asking.current;
				show({
					id: now?.id ?? Symbol("confirm"),
					waiters: [...(now?.waiters ?? []), waiter],
				});
			}),
		[show],
	);

	/** `of`: the prompt that was answered. A password that comes back after its prompt has gone answers no other one. */
	const settle = (of: Prompt, cause?: Error) => {
		const now = asking.current;
		if (now?.id !== of.id) return;
		show(null);
		for (const waiter of now.waiters)
			if (cause) waiter.reject(cause);
			else waiter.resolve();
	};

	const api = useMemo(() => ({ requestConfirm }), [requestConfirm]);
	return (
		<ConfirmContext.Provider value={api}>
			{children}
			{prompt ? (
				<ConfirmForm
					summary={prompt.waiters.reduce<readonly string[]>(
						(lines, { options }) => mergeLines(lines, options.summary),
						[],
					)}
					passkeyOnly={prompt.waiters.some((w) => w.options.passkeyOnly)}
					onDone={() => settle(prompt)}
					onCancel={() => settle(prompt, new ConfirmCancelledError())}
				/>
			) : null}
		</ConfirmContext.Provider>
	);
}

export function useConfirm(): ConfirmApi {
	const api = useContext(ConfirmContext);
	if (!api) throw new Error("useConfirm needs a ConfirmProvider above it");
	return api;
}

function ConfirmForm({
	summary,
	passkeyOnly,
	onDone,
	onCancel,
}: {
	summary: readonly string[];
	passkeyOnly: boolean;
	onDone: () => void;
	onCancel: () => void;
}) {
	const status = useQuery({
		queryKey: totpStatusQueryKey,
		queryFn: () => trpcClient.totp.status.query(),
	});
	// What this network and this account ask for (the same public status the sign-in page reads). Without an answer: the password only.
	const auth = useQuery({
		queryKey: ["auth", "status"],
		queryFn: () => trpcClient.auth.status.query(),
	});
	// A status call that hangs must not leave the dialog with no way to confirm: after a while the password field shows.
	const [waited, setWaited] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setWaited(true), LIMIT_MS);
		return () => clearTimeout(timer);
	}, []);
	const passkeys = auth.data?.passkeys;
	const passkeyHere = passkeyWorksHere(passkeys);
	// Password and code are off on the session's network (D4), or this call takes a passkey: only a passkey confirms.
	const passwordOff = passkeys?.passwordOff === true || passkeyOnly;
	const withCode = passkeyHere && passkeys?.withCode === true;
	const [password, setPassword] = useState("");
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const needsCode = status.data?.enabled === true;

	const withPasskey = async () => {
		setBusy(true);
		setError(undefined);
		try {
			const session = await confirmWithPasskey(
				withCode ? code.trim() : undefined,
			);
			setCsrfToken(session.csrfToken);
			onDone();
		} catch (cause) {
			setError(passkeyErrorText(cause));
			setCode("");
			setBusy(false);
		}
	};

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setBusy(true);
		setError(undefined);
		try {
			const input: ReauthInput = needsCode
				? { password, code: code.trim() }
				: { password };
			const session = await trpcClient.auth.confirm.mutate(input);
			setCsrfToken(session.csrfToken);
			onDone();
		} catch (cause) {
			// Wrong password, a wrong code or the rate limit: the server's message, and the dialog stays open.
			setError(errorText(cause));
			setCode("");
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onCancel()}
			title="Confirm it's you"
			subtitle={
				passkeyOnly
					? "This one takes a passkey."
					: passwordOff
						? passkeys?.passwordless
							? PASSWORDLESS_CONFIRM
							: PASSKEY_ONLY_CONFIRM(auth.data?.network ?? "lan")
						: passkeyHere
							? CONFIRM_WITH_PASSKEY
							: needsCode
								? CONFIRM_MESSAGE
								: "Confirm with your password."
			}
			icon="shield"
			size="sm"
			footer={
				<>
					<Button onClick={onCancel}>Cancel</Button>
					{passwordOff ? null : (
						<Button
							type="submit"
							form="confirm-form"
							variant="primary"
							disabled={
								busy ||
								status.isPending ||
								password === "" ||
								(needsCode && code.trim() === "")
							}
						>
							Confirm
						</Button>
					)}
				</>
			}
		>
			{summary.length > 0 ? (
				<div className="flex flex-col gap-1.5">
					<p className="muted" style={{ fontSize: 13 }}>
						This confirms:
					</p>
					<ul
						aria-label="Changes to confirm"
						style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}
					>
						{summary.slice(0, MAX_SUMMARY).map((line) => (
							<li key={line}>{line}</li>
						))}
						{summary.length > MAX_SUMMARY ? (
							<li>{`and ${summary.length - MAX_SUMMARY} more`}</li>
						) : null}
					</ul>
				</div>
			) : null}
			{passkeyHere ? (
				<div className="flex flex-col gap-3">
					{withCode ? (
						<Field
							label="Code"
							htmlFor="confirm-code"
							help="6 digits from your authenticator app."
						>
							<Input
								id="confirm-code"
								autoComplete="one-time-code"
								data-autofocus={passwordOff ? true : undefined}
								ref={passwordOff ? focusOnMount : undefined}
								value={code}
								onChange={(event) => setCode(event.target.value)}
							/>
						</Field>
					) : null}
					<Button
						variant="primary"
						block
						disabled={busy || (withCode && code.trim() === "")}
						data-autofocus={passwordOff && !withCode ? true : undefined}
						ref={passwordOff && !withCode ? focusOnMount : undefined}
						onClick={() => void withPasskey()}
					>
						Use a passkey
					</Button>
				</div>
			) : passwordOff ? (
				<p className="muted" style={{ fontSize: 13 }}>
					{passkeyBlockedReason(passkeys) === "no-browser-support"
						? PASSKEY_NO_BROWSER_SUPPORT
						: PASSKEY_WRONG_ADDRESS}
				</p>
			) : null}
			{passkeyHere && !passwordOff ? (
				<p className="muted" style={{ fontSize: 13, textAlign: "center" }}>
					or
				</p>
			) : null}
			{/* Not before the status says it: where only a passkey confirms, a password field is an offer for a password manager. */}
			{passwordOff || (auth.isPending && !waited) ? null : (
				<form
					id="confirm-form"
					className="flex flex-col gap-4"
					onSubmit={(event) => void submit(event)}
				>
					<Field label="Password" htmlFor="confirm-password">
						<Input
							id="confirm-password"
							type="password"
							autoComplete="current-password"
							// The first thing a password confirm asks for. The field arrives after the dialog opened.
							data-autofocus
							ref={focusOnMount}
							value={password}
							onChange={(event) => setPassword(event.target.value)}
						/>
					</Field>
					{/* With a passkey that also asks for the code, one Code field above serves both ways. */}
					{needsCode && !withCode ? (
						<Field
							label="Code"
							htmlFor="confirm-code"
							help="6 digits from your authenticator app."
						>
							<Input
								id="confirm-code"
								autoComplete="one-time-code"
								value={code}
								onChange={(event) => setCode(event.target.value)}
							/>
						</Field>
					) : null}
				</form>
			)}
			{error ? (
				<Banner kind="error" title="Not confirmed">
					{error}
				</Banner>
			) : null}
		</Dialog>
	);
}

/**
 * Runs a call that may need a confirmation. When the server says so (`CONFIRM_MESSAGE`), the confirm dialog opens and the
 * call runs once more after a good password and code; cancelling rejects with `ConfirmCancelledError`. Any other failure goes
 * to the caller as it is. `options.summary` lists in the dialog what the confirmation is for.
 */
export function useRetryAfterConfirm() {
	const { requestConfirm } = useConfirm();
	return useCallback(
		async <T,>(run: () => Promise<T>, options?: ConfirmOptions): Promise<T> => {
			try {
				return await run();
			} catch (cause) {
				if (!isConfirmRequired(cause)) throw cause;
				await requestConfirm(options);
				if (options?.signal?.aborted) throw new ConfirmCancelledError();
				return run();
			}
		},
		[requestConfirm],
	);
}
