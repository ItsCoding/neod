import {
	type ApprovalState,
	BUTTON_QUIET,
	browserNetworkName,
	NETWORK_LABELS,
	type Network,
	PASSKEY_NO_BROWSER_SUPPORT,
	PASSKEY_ONLY,
	PASSKEY_RECOVERY,
	PASSKEY_WRONG_ADDRESS,
	PASSWORDLESS_ON,
	PASSWORDLESS_RECOVERY,
	PRESS_BUTTON,
	RUN_CLI,
	SIGNIN_OFF,
} from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type FormEvent,
	type ReactNode,
	useEffect,
	useRef,
	useState,
} from "react";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { HOST_NOUN } from "@/lib/words";
import {
	CodeField,
	CommandLine,
	MethodSwitch,
	PasswordField,
	UsernameHint,
} from "./AuthFields";
import { type AuthFact, AuthScreen } from "./AuthScreen";
import { justLoggedOut } from "./logout";
import {
	type PasskeyTry,
	passkeyBlockedReason,
	passkeyErrorText,
	passkeyWorksHere,
	type SignInAnswer,
	signInWithPasskey,
} from "./passkey";

/**
 * The challenge of step two is gone (expired, already used, or unknown). The server answers those with
 * UNAUTHENTICATED; a wrong code gets another error code and keeps the challenge.
 */
const CHALLENGE_GONE = "Your sign-in expired. Enter your password again.";

/** How long the page waits for `auth.status` before it offers the password without it. */
export const SLOW_STATUS_MS = 3000;

/** How often `auth.status` is asked again while this screen has no answer of its own. */
export const STATUS_RETRY_MS = 3000;

const STATUS_KEY = ["auth", "status"] as const;

/** How often the page asks whether the host approved this device. */
export const APPROVAL_POLL_MS = 2000;

/** The sentence of the signed-out cover: the session is gone, the desktop below is kept. */
export const SESSION_ENDED = "Your session ended. Sign in to continue.";

/** The command that approves a waiting device (the server prints the same one). */
export const APPROVE_COMMAND = "sudo neo device approve";

/** While more than one browser waits, a press of the button would approve none. */
export const BUTTON_OFF =
	"The power button is off while more than one browser waits.";

type Step =
	| { kind: "password" }
	| { kind: "code"; challenge: string }
	| {
			kind: "approval";
			challenge: string;
			via: "button" | "cli";
			code: string;
			expiresAt: number;
			/** The network lets the owner's devices approve: the page shows the code large. */
			devices: boolean;
	  };

/** What a finished sign-in hands to the page: the CSRF token it keeps in memory. */
export type SignedIn = { csrfToken: string };

/** What a sign-in step answers (`auth.login`, `auth.loginTotp`, `auth.loginPasskey`): the next step, or the session. */
type Answer = SignInAnswer;

const mmss = (ms: number) => {
	const total = Math.max(0, Math.ceil(ms / 1000));
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

/** The left panel's facts: the network this browser is on. */
const networkFacts = (network: Network | undefined): AuthFact[] =>
	network
		? [{ label: "Network", value: NETWORK_LABELS[network], dot: "ok" }]
		: [];

/**
 * The steps of a sign-in, shared by `/login` and the signed-out cover of the desktop: password (or a passkey), then (2FA on) the
 * code, then (a device the host does not know yet) the wait for its approval. What this network asks for is read first
 * (`auth.status`): with sign-in switched off there is only that sentence. The server's refusals are shown as it words them.
 * No password field is in the page before that answer, nor beside the passkey panel; where the panel is what the page opens
 * with, neod asks for the passkey without a click.
 * The layout is `AuthScreen`'s; this component owns the steps and the calls.
 */
export function SignInFlow({
	onSignedIn,
	notice: outerNotice,
	variant = "page",
}: {
	onSignedIn: (me: SignedIn) => void;
	/** Why the screen is there (the signed-out cover says why the session ended). */
	notice?: string;
	/** `signed-out`: over a desktop whose session ended, so the page is not left. */
	variant?: "page" | "signed-out";
}) {
	// When the answer that was cached as this screen opened was read (0: none).
	const queryClient = useQueryClient();
	const [cachedAt] = useState(
		() => queryClient.getQueryState(STATUS_KEY)?.dataUpdatedAt ?? 0,
	);
	// Over the signed-out cover the query library thinks the page is not in focus (`useCoverGuards`) and holds its own retries, so
	// this screen asks again by itself until it has an answer: without one there may be no way in (passkey only).
	const status = useQuery({
		queryKey: STATUS_KEY,
		queryFn: () => trpcClient.auth.status.query(),
		refetchOnMount: "always",
		retry: false,
		refetchInterval: (query) =>
			query.state.dataUpdatedAt === cachedAt ? STATUS_RETRY_MS : false,
		refetchIntervalInBackground: true,
		// A browser that thinks it is offline would hold the read, and covered it would not go on when back online.
		networkMode: "always",
	});
	const [step, setStep] = useState<Step>({ kind: "password" });
	const [password, setPassword] = useState("");
	const [code, setCode] = useState("");
	const [notice, setNotice] = useState<string>();
	// The owner's pick of the switch; until then the passkey is first where one works here.
	const [picked, setPicked] = useState<"passkey" | "password">();
	// Only an answer read by this screen counts: a cached one may be from before the session ended, or from another network.
	// (`isFetchedAfterMount` is also true after a failed read.)
	const answer = status.dataUpdatedAt === cachedAt ? undefined : status.data;
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setSlow(true), SLOW_STATUS_MS);
		return () => clearTimeout(timer);
	}, []);

	const next = (answer: Answer) => {
		setNotice(undefined);
		// The password was accepted (or the call went on to a code or an approval): nothing needs it any more, so it does not stay
		// in the page's state through the next steps. A wrong password never gets here.
		setPassword("");
		if (answer.kind === "session") return onSignedIn(answer);
		if (answer.kind === "code") {
			setCode("");
			return setStep({ kind: "code", challenge: answer.challenge });
		}
		setStep({
			kind: "approval",
			challenge: answer.challenge,
			via: answer.via,
			code: answer.code,
			expiresAt: answer.expiresAt,
			devices: answer.devices,
		});
	};

	const login = useMutation({
		mutationFn: (input: { password: string }) =>
			trpcClient.auth.login.mutate(input) as Promise<Answer>,
		onSuccess: next,
	});

	const passkeys = answer?.passkeys;
	const passwordOff = passkeys?.passwordOff === true;

	// The one passkey try there is at a time; aborting it closes its prompt and makes its answer count for nothing.
	const attempt = useRef<AbortController>(null);
	// The owner answered the prompt of the current try.
	const [confirmed, setConfirmed] = useState(false);
	// A try was made, or is not to be made without a click any more.
	const asked = useRef(false);
	const passkey = useMutation({
		mutationFn: (tried: PasskeyTry) => signInWithPasskey(tried),
		onSuccess: (answered, tried) => {
			// A session is taken also from an ended try: its cookie is set, so the page must not look signed out.
			if (answered.kind === "session" || !tried.signal.aborted) next(answered);
		},
	});
	const endPasskey = () => {
		attempt.current?.abort();
		attempt.current = null;
		passkey.reset();
	};
	// A try that ended with nothing leaves the focus on the page (or on the cover): Enter would do nothing there.
	const passkeyButton = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		const button = passkeyButton.current;
		if (!passkey.isError || !button) return;
		if (document.activeElement?.contains(button)) button.focus();
	}, [passkey.isError]);
	/** The owner's pick of a way in: an open passkey prompt ends. */
	const choose = (value: "passkey" | "password") => {
		endPasskey();
		login.reset();
		setPicked(value);
	};
	const askPasskey = (auto: boolean) => {
		endPasskey();
		asked.current = true;
		const controller = new AbortController();
		attempt.current = controller;
		setConfirmed(false);
		passkey.mutate({
			signal: controller.signal,
			auto,
			onConfirmed: () => setConfirmed(true),
		});
	};
	useEffect(() => () => attempt.current?.abort(), []);

	// Where the page opens with the passkey panel, neod asks by itself, once: not after the owner chose a way, and not right
	// after they logged out.
	const opensWithPasskey =
		step.kind === "password" &&
		picked === undefined &&
		answer?.signin?.allowed !== false &&
		passkeyWorksHere(passkeys);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `askPasskey` is new at every render; this runs when the panel opens.
	useEffect(() => {
		if (!opensWithPasskey || asked.current) return;
		asked.current = true;
		// Waits for the page to be visible and in focus (`signInWithPasskey`).
		if (!justLoggedOut()) askPasskey(true);
	}, [opensWithPasskey]);

	const totp = useMutation({
		mutationFn: (input: { challenge: string; code: string }) =>
			trpcClient.auth.loginTotp.mutate(input) as Promise<Answer>,
		onSuccess: next,
		onError: (error) => {
			if (neoCode(error) === "UNAUTHENTICATED") {
				setStep({ kind: "password" });
				setNotice(
					passwordOff
						? "Your sign-in expired. Use your passkey again."
						: CHALLENGE_GONE,
				);
			}
		},
	});

	const back = (message?: string) => {
		login.reset();
		totp.reset();
		endPasskey();
		setStep({ kind: "password" });
		setNotice(message);
	};

	const signedOut = variant === "signed-out";
	const network = answer?.network;
	const facts: AuthFact[] = [
		...networkFacts(network),
		...(signedOut ? [{ label: "Session", value: "Ended" }] : []),
	];
	const screen = {
		overlay: signedOut,
		caption: location.hostname,
		facts,
	};
	const title = signedOut ? "Signed out" : "Welcome back";
	const subtitle = signedOut
		? SESSION_ENDED
		: `Sign in to manage this ${HOST_NOUN}.`;

	if (answer?.signin?.allowed === false) {
		return (
			<AuthScreen title={title} subtitle={subtitle} {...screen}>
				<p role="alert" className="auth-err" style={{ marginTop: 28 }}>
					{SIGNIN_OFF(answer.network)}
				</p>
			</AuthScreen>
		);
	}

	if (step.kind === "approval") {
		return (
			<ApprovalWait
				challenge={step.challenge}
				via={step.via}
				code={step.code}
				expiresAt={step.expiresAt}
				devices={step.devices}
				network={network}
				overlay={signedOut}
				onSignedIn={onSignedIn}
				onBack={() => back()}
			/>
		);
	}

	if (step.kind === "code") {
		const { challenge } = step;
		return (
			<AuthScreen
				title="Enter your code"
				subtitle="Two-step sign-in is on for this account."
				{...screen}
			>
				<form
					className="auth-stack"
					onSubmit={(event: FormEvent<HTMLFormElement>) => {
						event.preventDefault();
						totp.mutate({ challenge, code: code.trim() });
					}}
				>
					<div>
						<label htmlFor="code" className="auth-label">
							Code
						</label>
						<CodeField id="code" value={code} onChange={setCode} autoFocus />
						<p className="auth-hint">
							6 digits from your authenticator app, or a recovery code. Just set
							up two-step sign-in? A code can be used once: wait for the next
							one (up to 30 seconds).
						</p>
					</div>
					{totp.error ? (
						<p role="alert" className="auth-err">
							{totp.error.message}
						</p>
					) : null}
					<Button
						type="submit"
						variant="primary"
						block
						loading={totp.isPending}
					>
						Sign in
					</Button>
					<Button variant="ghost" block onClick={() => back()}>
						Back
					</Button>
				</form>
			</AuthScreen>
		);
	}

	// The first child of the block that every first-step state shares, so the one element stays while the states change: a screen
	// reader reads what appears in a status it knows, rarely one that arrives together with its text.
	const live = (content: ReactNode) => <div role="status">{content}</div>;
	const announced = live(
		<span className="sr-only">The passkey sign-in is ready.</span>,
	);

	// No answer yet: the frame alone, so no password manager takes a field that may be gone a moment later. The owner can ask
	// for the password when the answer takes long or does not come.
	if (!answer && picked !== "password") {
		const late = slow || status.isError || status.failureCount > 0;
		return (
			<AuthScreen title={title} subtitle={subtitle} {...screen}>
				{outerNotice ? <SessionNote text={outerNotice} /> : null}
				<div className="auth-first">
					{live(
						late ? (
							<p className="auth-hint auth-late">neod has not answered yet.</p>
						) : null,
					)}
					{late ? (
						<div className="auth-stack is-after-seg">
							<Button variant="ghost" block onClick={() => choose("password")}>
								Use password
							</Button>
						</div>
					) : null}
				</div>
			</AuthScreen>
		);
	}

	const works = passkeyWorksHere(passkeys);
	const message = login.error?.message ?? notice;
	const reason = outerNotice ? <SessionNote text={outerNotice} /> : null;
	// What the browser refuses or the owner closes before answering an automatic try says nothing: the button is there.
	const passkeyError =
		passkey.variables?.auto && !confirmed ? null : passkey.error;

	const passkeyPanel = (
		<>
			{works ? (
				<div className="auth-pk">
					<div className="auth-ring">
						<Icon name="key" size="lg" />
					</div>
					<div>
						<p style={{ fontWeight: 500 }}>Use your passkey</p>
						<p className="auth-hint">
							Your browser asks you to confirm with a fingerprint, your face or
							a security key.
						</p>
					</div>
					<Button
						ref={passkeyButton}
						variant="primary"
						block
						// An open automatic prompt can be replaced: a browser may never show it.
						loading={
							passkey.isPending && (!passkey.variables?.auto || confirmed)
						}
						onClick={() => askPasskey(false)}
					>
						Sign in with passkey
					</Button>
				</div>
			) : null}
			{passkeyError ? (
				<p role="alert" className="auth-err">
					{passkeyErrorText(passkeyError)}
				</p>
			) : null}
		</>
	);

	if (passwordOff && passkeys) {
		const blocked = passkeyBlockedReason(passkeys);
		return (
			<AuthScreen title={title} subtitle={subtitle} {...screen}>
				{reason}
				<div className="auth-first">
					{works ? announced : live(null)}
					<div className="auth-stack">
						{passkeyPanel}
						{blocked === "no-browser-support" ? (
							<p className="auth-hint">{PASSKEY_NO_BROWSER_SUPPORT}</p>
						) : blocked === "wrong-address" ? (
							<p className="auth-hint">{PASSKEY_WRONG_ADDRESS}</p>
						) : null}
						<p className="auth-sub" style={{ margin: 0 }}>
							{passkeys.passwordless
								? PASSWORDLESS_ON
								: PASSKEY_ONLY(answer?.network ?? "lan")}
						</p>
						<p className="auth-hint" style={{ margin: 0 }}>
							{passkeys.passwordless ? PASSWORDLESS_RECOVERY : PASSKEY_RECOVERY}
						</p>
						{message ? (
							<p role="alert" className="auth-err">
								{message}
							</p>
						) : null}
					</div>
				</div>
			</AuthScreen>
		);
	}

	const mode = works ? (picked ?? "passkey") : "password";
	const withCode = answer?.totp === true;
	const methodSwitch = works ? (
		<MethodSwitch
			value={mode}
			onChange={(value) => {
				if (value !== mode) choose(value);
			}}
			options={[
				{ value: "passkey", label: "Passkey", icon: "key" },
				{
					value: "password",
					label: withCode ? "Password + code" : "Password",
					icon: "lock",
				},
			]}
		/>
	) : null;

	if (mode === "passkey") {
		return (
			<AuthScreen title={title} subtitle={subtitle} {...screen}>
				{reason}
				<div className="auth-first">
					{announced}
					{methodSwitch}
					<div className="auth-stack is-after-seg">
						{passkeyPanel}
						{notice ? (
							<p role="alert" className="auth-err">
								{notice}
							</p>
						) : null}
						<Button variant="ghost" block onClick={() => choose("password")}>
							{withCode
								? "Use password and code instead"
								: "Use password instead"}
						</Button>
					</div>
				</div>
			</AuthScreen>
		);
	}

	return (
		<AuthScreen title={title} subtitle={subtitle} {...screen}>
			{reason}
			<div className="auth-first">
				{live(null)}
				{methodSwitch}
				<form
					className={works ? "auth-stack is-after-seg" : "auth-stack"}
					onSubmit={(event: FormEvent<HTMLFormElement>) => {
						event.preventDefault();
						login.mutate({ password });
					}}
				>
					<UsernameHint />
					<PasswordField
						id="password"
						label="Password"
						value={password}
						onChange={setPassword}
						autoFocus
					/>
					{message ? (
						<p role="alert" className="auth-err">
							{message}
						</p>
					) : null}
					<Button
						type="submit"
						variant="primary"
						block
						loading={login.isPending}
					>
						Sign in
					</Button>
				</form>
			</div>
		</AuthScreen>
	);
}

/** Why the signed-out cover is there, as the server said it. */
function SessionNote({ text }: { text: string }) {
	return (
		<div className="auth-sess" role="status">
			<Icon name="lock" size="sm" />
			<span>{text}</span>
		</div>
	);
}

/** How a wait can end, in words for the browser that waited. */
const ENDS: Partial<
	Record<
		ApprovalState,
		{
			title: string;
			text: string;
			button?: string;
			icon: IconName;
			tone: "ok" | "bad" | "warn";
		}
	>
> = {
	approved: {
		title: "Approved",
		text: "Opening neod now.",
		icon: "check",
		tone: "ok",
	},
	refused: {
		title: "This browser was not approved",
		text: "It was refused on another device.",
		button: "Back to sign in",
		icon: "x",
		tone: "bad",
	},
	"too-many": {
		title: "Too many wrong codes",
		text: "Nothing was approved.",
		button: "Sign in again",
		icon: "alert-triangle",
		tone: "warn",
	},
	expired: {
		title: "The code ran out",
		text: "Sign in again to get a new one.",
		button: "Sign in again",
		icon: "clock",
		tone: "warn",
	},
};

const stillWaits = (state: ApprovalState) =>
	state === "waiting" || state === "waiting-several";

/** Gives the place up as the page goes: `keepalive` lets the request outlive the page. */
function withdrawOnLeave(challenge: string) {
	void fetch("/trpc/auth.approval", {
		method: "POST",
		keepalive: true,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ challenge, withdraw: true }),
	}).catch(() => {});
}

/**
 * The browser is new: the owner lets it in, from a device that is approved (`devices`: the network's rule), with the power
 * button or with `sudo neo device approve <code>`; `via` is the server's word for the last two. The page counts down and asks
 * the server every 2 s; `approved` carries the cookies, then `auth.me` hands over the CSRF token. It says the same whether
 * or not any device heard of it.
 */
export function ApprovalWait({
	challenge,
	via,
	code,
	expiresAt,
	devices = false,
	network,
	overlay = false,
	onSignedIn,
	onBack,
}: {
	challenge: string;
	via: "button" | "cli";
	/** What `neo device approve` takes: it approves this device and no other. */
	code: string;
	expiresAt: number;
	devices?: boolean;
	/** Shown in the host panel when known. */
	network?: Network;
	/** Over a desktop (the signed-out cover) rather than a page of its own. */
	overlay?: boolean;
	onSignedIn: (me: SignedIn) => void;
	onBack: () => void;
}) {
	const [now, setNow] = useState(() => Date.now());
	const [error, setError] = useState<string>();
	const [state, setState] = useState<ApprovalState>("waiting");
	// The bar drains over the time the approval had when this wait began.
	const [total] = useState(() => Math.max(1, expiresAt - Date.now()));
	// The polls run from one effect: the latest callbacks are read at the moment an answer arrives.
	const latest = useRef({ onSignedIn });
	latest.current = { onSignedIn };
	const open = useRef(true);
	open.current = stillWaits(state);
	useEffect(() => {
		const leave = () => {
			if (open.current) withdrawOnLeave(challenge);
		};
		window.addEventListener("pagehide", leave);
		return () => window.removeEventListener("pagehide", leave);
	}, [challenge]);
	/** Back gives the place up, so that the next try is not held up by this one. */
	const back = () => {
		if (open.current)
			void trpcClient.auth.approval
				.mutate({ challenge, withdraw: true })
				.catch(() => {});
		onBack();
	};

	useEffect(() => {
		const tick = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(tick);
	}, []);

	useEffect(() => {
		let stopped = false;
		let busy = false;
		const poll = setInterval(() => {
			if (busy) return;
			busy = true;
			void (async () => {
				try {
					const state = await trpcClient.auth.approval.mutate({ challenge });
					// An approval carries the cookies: it is followed also when the wait was left meanwhile.
					if (stopped && state !== "approved") return;
					setState(state);
					if (!stillWaits(state) && state !== "approved") {
						stopped = true;
						clearInterval(poll);
						return;
					}
					if (state === "approved") {
						stopped = true;
						clearInterval(poll);
						const me = await trpcClient.auth.me.query();
						if (me) return latest.current.onSignedIn(me);
						setError("The sign-in did not finish. Try again.");
					}
				} catch {
					// The server did not answer: the next poll asks again.
				} finally {
					busy = false;
				}
			})();
		}, APPROVAL_POLL_MS);
		return () => {
			stopped = true;
			clearInterval(poll);
		};
	}, [challenge]);

	const left = Math.max(0, expiresAt - now);
	const byButton = via === "button";
	// with a second browser waiting a press of the button cannot tell them apart
	const several = state === "waiting-several";
	const end = ENDS[state];
	const facts: AuthFact[] = [
		// named as the popup on the owner's other device names it
		...(network
			? [
					{
						label: "Network",
						value: browserNetworkName(network),
						dot: "ok" as const,
					},
				]
			: []),
		end
			? {
					label: "Browser",
					value: state === "approved" ? "Approved" : "Not approved",
					dot: state === "approved" ? "ok" : "warn",
				}
			: {
					label: devices ? "Browser" : "This device",
					value: "New",
					dot: "warn",
				},
	];

	if (end)
		return (
			<AuthScreen
				title={end.title}
				subtitle={<span role="status">{end.text}</span>}
				lead={
					<div className={`auth-ring is-${end.tone}`} aria-hidden="true">
						<Icon name={end.icon} />
					</div>
				}
				host="idle"
				caption={location.hostname}
				facts={facts}
				overlay={overlay}
			>
				<div className="auth-stack" style={{ gap: 20 }}>
					{error ? (
						<p role="alert" className="auth-err">
							{error}
						</p>
					) : null}
					{end.button || error ? (
						<Button variant="primary" block autoFocus onClick={onBack}>
							{end.button ?? "Back to sign in"}
						</Button>
					) : null}
				</div>
			</AuthScreen>
		);

	const clock = (
		<div>
			<div className="auth-clock">
				<b data-testid="approval-countdown">{mmss(left)}</b>
				<span>{devices ? "left" : "waiting for approval"}</span>
			</div>
			<div className="auth-bar" aria-hidden="true">
				<i style={{ width: `${Math.min(100, (left / total) * 100)}%` }} />
			</div>
		</div>
	);
	const command = <CommandLine command={`${APPROVE_COMMAND} ${code}`} />;
	const problem = error ? (
		<p role="alert" className="auth-err">
			{error}
		</p>
	) : null;
	const leave = (
		<Button variant="ghost" block onClick={back}>
			Back
		</Button>
	);

	if (devices)
		return (
			<AuthScreen
				title="Approve this browser"
				subtitle="Open neod on a device you already use and type this code."
				host={byButton && !several ? "power" : "idle"}
				caption={location.hostname}
				facts={facts}
				overlay={overlay}
			>
				<div className="auth-stack" style={{ gap: 20 }}>
					<div
						className="auth-bigcode"
						role="img"
						aria-label={`Code ${[...code].join(" ")}`}
					>
						{[...code].map((letter, index) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: six fixed places
							<span key={index}>{letter}</span>
						))}
					</div>
					{clock}
					<div className="auth-rule" />
					<p className="auth-hint" role="status">
						{several
							? `${BUTTON_OFF} Or run this on the server:`
							: byButton
								? "Or press the power button on the server, or run this there:"
								: "Or run this on the server:"}
					</p>
					{command}
					{problem}
					{leave}
				</div>
			</AuthScreen>
		);

	const button = byButton && !several;
	return (
		<AuthScreen
			title="Approve this device"
			subtitle={`This ${HOST_NOUN} does not know this browser yet. Approve it at the ${HOST_NOUN}${button ? ", either way" : ""}.`}
			host={button ? "power" : "idle"}
			caption={button ? "Press once, then let go." : location.hostname}
			facts={facts}
			overlay={overlay}
		>
			<div className="auth-stack" style={{ gap: 20 }}>
				{byButton && several ? (
					<p className="auth-hint" role="status">
						{BUTTON_OFF}
					</p>
				) : null}
				{button ? (
					<>
						<div className="auth-opt">
							<span className="n" aria-hidden="true">
								A
							</span>
							<div className="b">
								<p>{PRESS_BUTTON}</p>
								<p className="auth-hint">{BUTTON_QUIET}</p>
							</div>
						</div>
						<div className="auth-rule" />
					</>
				) : null}
				<div className="auth-opt">
					{button ? (
						<span className="n" aria-hidden="true">
							B
						</span>
					) : null}
					<div className="b">
						<p>{RUN_CLI}</p>
						{command}
					</div>
				</div>
				{clock}
				{problem}
				{leave}
			</div>
		</AuthScreen>
	);
}
