import type { SignInAddress } from "@neo/shared";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import {
	Checkbox,
	CopyField,
	Field,
	Input,
	RadioCards,
	Select,
	Switch,
} from "@/components/ui/fields";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import {
	checkReport,
	findDirectPort,
	guestsReturn,
	openingLines,
	PHONE_LABELS,
	type Phones,
	pathError,
	pathsOf,
	reachedBy,
	showDirectPort,
} from "./model";
import { useSignInList } from "./queries";
import { type SignInDraft, STALE } from "./useSignInDraft";
import "./app-access.css";

/** A sentence of the warning with its first words in bold, where they say what happens to the app. */
function Lead({ line, app }: { line: string; app: string }) {
	const lead = [`${app} becomes open`, `${app} opens without sign-in`].find(
		(words) => line.startsWith(words),
	);
	if (!lead) return line;
	return (
		<>
			<strong>{lead}</strong>
			{line.slice(lead.length)}
		</>
	);
}

const CHOICES: {
	value: string;
	title: string;
	desc: string;
	icon: IconName;
}[] = [
	{
		value: "none",
		title: "No sign-in at neod",
		desc: "Anyone who can reach this address opens the app. Use this when the app has its own login.",
		icon: "globe",
	},
	{
		value: "login",
		title: "Sign in with neod",
		desc: "neod’s sign-in page guards the app. For you and the guests you choose.",
		icon: "fingerprint",
	},
	{
		value: "neo",
		title: "Only in the neod desktop",
		desc: "The app opens only inside neod’s desktop window.",
		icon: "monitor",
	},
];

/** Who may open one address: the choice, what the sign-in asks, and a look from outside. */
export function SignInPanel({
	sign,
	onClose,
}: {
	sign: SignInDraft;
	/** Closes the dialog the panel is in, to show something on the page behind it. */
	onClose: () => void;
}) {
	const { address, draft, set } = sign;
	const name = useId();
	const root = useRef<HTMLDivElement>(null);
	const problem = useRef<HTMLDivElement>(null);
	// the reason a save failed is put where it can be read, however far the dialog is scrolled
	useEffect(() => {
		if (sign.error) problem.current?.scrollIntoView?.({ block: "nearest" });
	}, [sign.error]);

	if (!address)
		return sign.loadError ? (
			<Banner kind="error" title="Not loaded">
				{sign.loadError}
			</Banner>
		) : (
			<p className="al-note" role="status">
				Loading…
			</p>
		);

	const app = address.label;
	const login = draft.auth === "login";
	const lines = openingLines(address, draft, { app, guests: sign.guestNames });
	// a choice that lets more people in without a switch or a box of its own to say it under
	const opensByChoice =
		(draft.auth !== address.auth && !login) || guestsReturn(address, draft);
	const passkeyDropped =
		login && address.policy?.require === "passkey" && !draft.passkeyOnly;

	return (
		<div className="al-tab" ref={root}>
			{sign.error ? (
				<div ref={problem} className="al-first">
					<Banner
						kind={sign.error === STALE ? "warn" : "error"}
						title={sign.errorTitle}
					>
						{sign.error}
					</Banner>
				</div>
			) : null}
			{address.live ? null : <NotLive address={address} sign={sign} />}
			{draft.auth !== "none" && address.publicName ? (
				<div className="al-first">
					<Banner
						kind="warn"
						title={
							address.publicNameBeside
								? "A public address beside it"
								: "Still open to anyone"
						}
					>
						{address.publicNameBeside
							? `${address.publicName} is a public address that anyone on the Internet can open. It reaches the same ${reachedBy(address)} as ${app} without this sign-in. Change or remove it under Publishing.`
							: `${address.publicName} is a public address of ${app} without this sign-in: anyone on the Internet gets in there. Change or remove it under Publishing.`}
					</Banner>
				</div>
			) : null}
			<RadioCards
				name={`al-auth-${name}`}
				label="Sign-in"
				value={draft.auth}
				onValueChange={(value) => set({ auth: value as SignInAddress["auth"] })}
				options={CHOICES}
			/>
			{opensByChoice && lines.length > 0 ? (
				<div className="al-block">
					<Banner kind="warn" title="This opens things up">
						{lines.map((line) => (
							<span className="al-line" key={line}>
								<Lead line={line} app={app} />
							</span>
						))}
					</Banner>
					<p className="al-note al-gap">Saving asks for your password.</p>
				</div>
			) : null}
			{login ? (
				<>
					<div className="al-block">
						<h3 className="al-h3">Who gets in</h3>
						<div className="al-box">
							<div>
								<Checkbox
									label="You"
									desc="The owner of this server, always."
									checked
									disabled
									readOnly
								/>
							</div>
							<Switch
								label="Only after a passkey"
								desc="For you: if you signed in with a password, neod asks for your passkey. Guests always use a passkey."
								checked={draft.passkeyOnly}
								onChange={(e) => set({ passkeyOnly: e.target.checked })}
							/>
						</div>
						{passkeyDropped ? (
							<p className="al-note al-gap">
								A sign-in with your password is enough for you again. Saving
								asks for your password.
							</p>
						) : null}
						<Guests sign={sign} onClose={onClose} />
					</div>
					<TellBlock
						address={address}
						sign={sign}
						root={root}
						onClose={onClose}
					/>
					<HomeBlock address={address} sign={sign} />
					<PhonesBlock sign={sign} />
					{address.ports.seen || draft.tell ? null : (
						<p className="al-note al-gap">
							neod guards this address only. It can’t know whether the{" "}
							{address.owner.kind === "machine" ? "virtual machine" : "device"}{" "}
							offers {app} another way.
						</p>
					)}
				</>
			) : null}
			<CheckBlock
				// a saved change makes an earlier answer about something else
				key={JSON.stringify([address.auth, address.policy, address.live])}
				address={address}
				sign={sign}
			/>
		</div>
	);
}

/** The guests who can open this address: the whole set goes with the next save. */
function Guests({ sign, onClose }: { sign: SignInDraft; onClose: () => void }) {
	const { draft, set, guests } = sign;
	const go = useGo();
	return (
		<>
			<h3 className="al-h3 al-h3-next">Guests you choose</h3>
			{guests.length > 0 ? (
				<div className="al-box">
					{guests.map((guest) => (
						<div key={guest.id}>
							<Checkbox
								label={guest.displayName}
								desc={`${guest.email}${
									guest.state === "invited"
										? " · invited, not set up yet"
										: guest.state === "off"
											? " · switched off"
											: ""
								}`}
								checked={draft.guests.includes(guest.id)}
								onChange={(e) =>
									set({
										guests: e.target.checked
											? [...draft.guests, guest.id]
											: draft.guests.filter((id) => id !== guest.id),
									})
								}
							/>
						</div>
					))}
				</div>
			) : sign.guestsUnread ? (
				<p className="al-note" role="status">
					{sign.guestsUnread}
				</p>
			) : (
				<p className="al-note">
					No guests yet. Add them under{" "}
					<button
						type="button"
						className="al-link"
						onClick={() => {
							onClose();
							go("/settings/guests");
						}}
					>
						Settings, Guests
					</button>
					.
				</p>
			)}
		</>
	);
}

function NotLive({
	address,
	sign,
}: {
	address: SignInAddress;
	sign: SignInDraft;
}) {
	return (
		<div className="al-first">
			<Banner
				kind="warn"
				title="Saved but not live yet"
				action={
					<Button
						size="sm"
						variant="primary"
						loading={sign.applying}
						disabled={sign.applying}
						onClick={() => void sign.applyAgain()}
					>
						Apply again
					</Button>
				}
			>
				{address.runs === null ? (
					// it serves the address not at all, or has taken nothing since neod started: nothing is promised
					`The gateway did not take the change. neod has not loaded ${address.host} into it, so it can’t say how the address opens right now.`
				) : (
					<>
						The gateway did not take the change. Until it does, {address.host}{" "}
						opens as before
						{address.runs === "none" && address.auth !== "none" ? (
							<>
								: <strong>without neod’s sign-in</strong>.
							</>
						) : (
							"."
						)}
					</>
				)}
			</Banner>
		</div>
	);
}

function TellBlock({
	address,
	sign,
	root,
	onClose,
}: {
	address: SignInAddress;
	sign: SignInDraft;
	root: { current: HTMLDivElement | null };
	onClose: () => void;
}) {
	const { draft, set } = sign;
	const keysUrl = useSignInList()?.keysUrl ?? null;
	const [noSwitch, setNoSwitch] = useState(false);
	const app = address.label;
	const ports = address.ports.seen ? address.ports.direct : [];
	const byPort = ports.length > 0;
	// another neod is told no name, whatever the address was set to before
	const neod = address.otherNeod === true;
	// switching it off is always possible; on only where the app could be told the truth
	const locked = !draft.tell && (neod || byPort || draft.skipLan);
	const held =
		draft.tell && address.identity.startsWith("held-")
			? ` Until then neod refuses ${app} to whoever signs in.`
			: "";

	const showPort = () => {
		const target = findDirectPort(root.current);
		if (!target) {
			setNoSwitch(true);
			return;
		}
		onClose();
		// after the dialog has given the focus back to what opened it
		setTimeout(() => showDirectPort(target), 50);
	};

	return (
		<div className="al-block">
			<div className="al-box">
				<Switch
					label="Tell the app who signed in"
					desc="For apps that can take the signed-in person from neod."
					checked={draft.tell}
					disabled={locked}
					onChange={(e) => set({ tell: e.target.checked })}
				/>
			</div>
			{address.auth === "login" && address.policy?.tellApp && !draft.tell ? (
				<p className="al-note al-gap" role="status">
					Told no name, the app may treat a visitor as its owner. Saving asks
					for your password.
				</p>
			) : null}
			{neod ? (
				<p className="al-note al-gap">
					{`${app} is marked as another neod, which is told no name. It is unmarked on the server: sudo neo gateway other-neod ${app} off`}
				</p>
			) : byPort ? (
				<div className="al-gap-l">
					<Banner
						kind="error"
						title="neod can’t tell this app yet"
						action={
							<Button size="sm" onClick={showPort}>
								Show the direct port
							</Button>
						}
					>
						{`${app} also has a direct port (${ports.join(", ")}). Anyone on your network can open it there and claim to be someone else. It also skips neod’s sign-in. Remove the direct port first.${held}`}
					</Banner>
					{noSwitch ? (
						<p className="al-note al-gap" role="status">
							It is under Publishing of the stack, Direct port access
							(advanced).
						</p>
					) : null}
				</div>
			) : draft.skipLan ? (
				<p className="al-note al-gap">
					Not possible while “No sign-in from your home network” is on: at home
					the app could not know who it is talking to.
				</p>
			) : null}
			{draft.tell && !byPort && !neod ? (
				<>
					<div className="al-box al-gap-l">
						<div>
							<p className="al-note">What the app gets, for example:</p>
							<dl className="al-kv al-gap-l">
								<dt>E-mail</dt>
								<dd>{sign.guests[0]?.email ?? "robin@example.com"}</dd>
								<dt>Short name</dt>
								<dd>{sign.guests[0]?.shortName ?? "robin"}</dd>
								<dt>Group</dt>
								<dd>guest or owner</dd>
								<dt>Signed pass</dt>
								<dd>
									A proof from neod that the app can check. It works for this
									app only, for a few minutes.
								</dd>
							</dl>
						</div>
						{keysUrl && address.clientId ? (
							<details className="al-fold">
								<summary>
									For people building an app
									<span className="al-chev">
										<Icon name="chevron-right" size="sm" />
									</span>
								</summary>
								<div>
									<p className="al-note">Address of the public keys</p>
									<CopyField
										value={keysUrl}
										label="the address of the public keys"
									/>
									<p className="al-note al-gap-l">This app’s id</p>
									<CopyField value={address.clientId} label="the app id" />
								</div>
							</details>
						) : null}
					</div>
					{address.ports.seen ? null : (
						<div className="al-gap-l">
							<Banner
								kind="warn"
								title={`neod can’t know who else reaches ${app}`}
							>
								{address.owner.kind === "machine"
									? "It runs in a virtual machine. If it also listens on another port on your network, anyone there can claim to be someone else."
									: "neod does not see its ports. If it also listens on another port on your network, anyone there can claim to be someone else."}
								{held}
								<span className="al-tick">
									<Checkbox
										label={`I have checked that ${app} is reachable only through this address`}
										checked={draft.vmOk}
										disabled={address.portsConfirmed}
										onChange={(e) => set({ vmOk: e.target.checked })}
									/>
								</span>
							</Banner>
						</div>
					)}
				</>
			) : null}
		</div>
	);
}

function HomeBlock({
	address,
	sign,
}: {
	address: SignInAddress;
	sign: SignInDraft;
}) {
	const { draft, set } = sign;
	const locked = draft.tell && !draft.skipLan;
	return (
		<div className="al-block">
			<div className="al-box">
				<Switch
					label="No sign-in from your home network"
					desc="Devices at home open the app directly. Tailscale still asks."
					checked={draft.skipLan}
					disabled={locked}
					onChange={(e) => set({ skipLan: e.target.checked })}
				/>
			</div>
			{locked ? (
				<p className="al-note al-gap">
					Not possible while “Tell the app who signed in” is on: at home the app
					could not know who it is talking to.
				</p>
			) : null}
			{draft.skipLan ? (
				<div className="al-gap-l">
					<Banner
						kind="warn"
						title="At home, the guests you chose don’t matter"
					>
						Anyone on your home network opens {address.label} without signing
						in.
					</Banner>
				</div>
			) : null}
		</div>
	);
}

function PhonesBlock({ sign }: { sign: SignInDraft }) {
	const { draft, set } = sign;
	const id = useId();
	const [open, setOpen] = useState(draft.phones !== "none");
	const paths = pathsOf(draft);
	const wrong = pathError(draft);
	return (
		<div className="al-block">
			<div className="al-box">
				<details
					className="al-fold"
					open={open}
					onToggle={(e) => setOpen(e.currentTarget.open)}
				>
					<summary>
						Apps on phones
						<span className="al-sum">{PHONE_LABELS[draft.phones]}</span>
						<span className="al-chev">
							<Icon name="chevron-right" size="sm" />
						</span>
					</summary>
					<div>
						<p className="al-note">
							An app’s own phone app can’t show neod’s sign-in page. Let it
							through here if you need it.
						</p>
						<div className="al-gap-l">
							<Field label="Let apps through" htmlFor={`${id}-apps`}>
								<Select
									id={`${id}-apps`}
									value={draft.phones}
									options={Object.entries(PHONE_LABELS).map(
										([value, label]) => ({ value, label }),
									)}
									onChange={(e) => set({ phones: e.target.value as Phones })}
								/>
							</Field>
						</div>
						{draft.phones === "custom" ? (
							<div className="al-gap-l">
								<Field
									label="Paths"
									htmlFor={`${id}-paths`}
									help="Separated by commas. Up to 10."
									error={wrong ?? undefined}
								>
									<Input
										id={`${id}-paths`}
										mono
										value={draft.paths}
										placeholder="/api/*, /share/*"
										autoComplete="off"
										invalid={Boolean(wrong)}
										onChange={(e) => set({ paths: e.target.value })}
									/>
								</Field>
							</div>
						) : null}
						{paths.length > 0 && draft.phones !== "custom" ? (
							<p className="al-note al-gap-l">
								Paths:{" "}
								{paths.map((path) => (
									<code className="m al-path" key={path}>
										{path}
									</code>
								))}
							</p>
						) : null}
						{draft.phones !== "none" ? (
							<div className="al-gap-l">
								<Banner kind="warn" title="These paths skip neod’s sign-in">
									Only the app’s own login protects them.
									{draft.tell
										? " On these paths the app is not told who it is."
										: ""}
								</Banner>
							</div>
						) : null}
					</div>
				</details>
			</div>
		</div>
	);
}

const MARKS = { ok: "check", bad: "x", warn: "alert-triangle" } as const;

function CheckBlock({
	address,
	sign,
}: {
	address: SignInAddress;
	sign: SignInDraft;
}) {
	const check = useMutation({
		mutationFn: () =>
			trpcClient.network.gateway.route.check.mutate({ id: address.id }),
	});
	const report = check.data
		? checkReport(address, check.data, address.label)
		: null;
	return (
		<div className="al-block">
			<div className="al-checkrow">
				<Button
					size="sm"
					icon="shield"
					loading={check.isPending}
					disabled={check.isPending}
					onClick={() => check.mutate()}
				>
					{report ? "Check again" : "Check"}
				</Button>
				<span className="al-note">
					Shows what a visitor who is not signed in gets.
				</span>
			</div>
			{sign.dirty ? (
				<p className="al-note al-gap">
					It checks what is saved now, not the changes you have not saved.
				</p>
			) : null}
			{check.isPending ? (
				<p className="al-note al-gap-l" role="status">
					Asking {address.host} as a visitor…
				</p>
			) : null}
			{check.isError ? (
				<div className="al-gap-l">
					<Banner kind="error" title="Not checked">
						{errorText(check.error, "The check did not run. Try again.")}
					</Banner>
				</div>
			) : null}
			{report && !check.isPending ? (
				<div className="al-gap-l">
					<Banner
						kind={report.kind}
						title={report.title}
						action={
							address.live ? undefined : (
								<Button
									size="sm"
									disabled={sign.applying}
									onClick={() => void sign.applyAgain()}
								>
									Apply again
								</Button>
							)
						}
					>
						{report.message}
					</Banner>
					{report.rows.length > 0 ? (
						<ul className="al-box al-checks al-gap-l">
							{report.rows.map((row) => (
								<li className="al-check" key={`${row.from} ${row.got}`}>
									<span className={`al-${row.kind}`}>
										<Icon name={MARKS[row.kind]} size="sm" />
									</span>
									<span>
										{row.from}
										<small>{row.got}</small>
									</span>
								</li>
							))}
						</ul>
					) : null}
				</div>
			) : null}
		</div>
	);
}
