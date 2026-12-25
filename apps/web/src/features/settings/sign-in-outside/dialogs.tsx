import {
	type CfMethodStatus,
	CLOUDFLARE_DECIDES,
	DnsLabel,
	RedirectUri,
} from "@neo/shared";
import { type ReactNode, useId, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Textarea } from "@/components/ui/fields";
import { ConfirmCancelledError } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/lib/errors";
import { copyText } from "@/lib/hooks";
import { type Fate, MethodFate, useFate } from "./method-fate";
import { lines } from "./model";
import type { OutsideApp } from "./queries";

/**
 * One question with its fields. The button runs `go`; what the server says stays in the dialog, and a password step that
 * was closed leaves everything as it was.
 */
export function Ask({
	title,
	subtitle,
	icon,
	tone,
	size = "sm",
	action,
	danger,
	disabled,
	go,
	onClose,
	children,
}: {
	title: string;
	subtitle?: string;
	icon: IconName;
	tone?: "bad";
	size?: "sm" | "md";
	action: string;
	danger?: boolean;
	disabled?: boolean;
	go: () => Promise<void>;
	onClose: () => void;
	children: ReactNode;
}) {
	const form = useId();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const submit = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await go();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={title}
			subtitle={subtitle}
			icon={icon}
			tone={tone}
			size={size}
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						type="submit"
						form={form}
						variant={danger ? "danger" : "primary"}
						solid={danger}
						disabled={busy || disabled}
					>
						{action}
					</Button>
				</>
			}
		>
			<form
				id={form}
				className="so-form"
				onSubmit={(event) => {
					event.preventDefault();
					if (!busy && !disabled) void submit();
				}}
			>
				{children}
				{error ? <Banner kind="error">{error}</Banner> : null}
			</form>
		</Dialog>
	);
}

export function PublishDialog({
	base,
	publish,
	onClose,
}: {
	base: string;
	publish: (label: string) => Promise<void>;
	onClose: () => void;
}) {
	const [label, setLabel] = useState("signin");
	const valid = DnsLabel.safeParse(label).success;
	return (
		<Ask
			title="Put the sign-in page online"
			subtitle="Only this page. neod itself stays at home and on Tailscale."
			icon="lock"
			action="Continue"
			disabled={!valid}
			go={() => publish(label)}
			onClose={onClose}
		>
			<Field
				label="Name"
				htmlFor="so-label"
				help="neod adds the name to your Cloudflare tunnel. Choose one that is free."
				error={
					valid || label === ""
						? undefined
						: "Use lowercase letters, digits and dashes."
				}
			>
				<Input
					id="so-label"
					value={label}
					suffix={`.${base}`}
					autoCapitalize="none"
					onChange={(event) => setLabel(event.target.value)}
				/>
			</Field>
			<p className="so-p">
				Anybody on the Internet can then see this page. Only people with a
				passkey get further.
			</p>
		</Ask>
	);
}

export function CloudflareDialog({
	add,
	onClose,
}: {
	add: (team: string) => Promise<void>;
	onClose: () => void;
}) {
	const [team, setTeam] = useState("");
	const valid = DnsLabel.safeParse(team).success;
	return (
		<Ask
			title="Add Cloudflare"
			subtitle="Cloudflare Access then asks neod who somebody is."
			icon="shield"
			action="Continue"
			disabled={!valid}
			go={() => add(team)}
			onClose={onClose}
		>
			<Field
				label="Team name"
				htmlFor="so-team"
				help="You find it in Cloudflare under Zero Trust, Settings."
				error={
					valid || team === ""
						? undefined
						: "Only the first part of the address: lowercase letters, digits and dashes."
				}
			>
				<Input
					id="so-team"
					value={team}
					placeholder="your-team"
					suffix=".cloudflareaccess.com"
					autoCapitalize="none"
					onChange={(event) => setTeam(event.target.value)}
				/>
			</Field>
			<p className="so-p">
				You get a secret and the addresses to copy into Cloudflare.{" "}
				{CLOUDFLARE_DECIDES}
			</p>
		</Ask>
	);
}

export function AppDialog({
	add,
	onClose,
}: {
	add: (input: { name: string; redirectUris: string[] }) => Promise<void>;
	onClose: () => void;
}) {
	const [name, setName] = useState("");
	const [where, setWhere] = useState("");
	const redirectUris = lines(where);
	const wrong =
		redirectUris.length > 5
			? "Five addresses at most."
			: redirectUris.some((uri) => !RedirectUri.safeParse(uri).success)
				? "Each address starts with https://, is written as the browser shows it and has no # or *."
				: undefined;
	return (
		<Ask
			title="Add app"
			subtitle="For an app with its own OpenID Connect sign-in."
			icon="plus"
			size="md"
			action="Continue"
			disabled={!name.trim() || redirectUris.length === 0 || !!wrong}
			go={() => add({ name: name.trim(), redirectUris })}
			onClose={onClose}
		>
			<Field
				label="Name"
				htmlFor="so-name"
				help="People see it on the sign-in page: “Sign in to continue to Photos”."
			>
				<Input
					id="so-name"
					value={name}
					maxLength={60}
					onChange={(event) => setName(event.target.value)}
				/>
			</Field>
			<Field
				label="Where the app wants people back"
				htmlFor="so-where"
				help="The app calls it redirect or callback address. It must match exactly. Up to five, one a line."
				error={wrong}
			>
				<Textarea
					id="so-where"
					rows={2}
					spellCheck={false}
					autoCapitalize="none"
					inputMode="url"
					autoComplete="off"
					value={where}
					onChange={(event) => setWhere(event.target.value)}
				/>
			</Field>
			<p className="so-p">
				At first only you may use it. You add guests afterwards.
			</p>
		</Ask>
	);
}

/** A value to carry into another app, with its copy button. */
export function CopyBox({
	label,
	what,
	text,
}: {
	label: string;
	/** For the button: "Copy the secret". */
	what: string;
	text: string;
}) {
	const [copied, setCopied] = useState<boolean>();
	return (
		<div className="field">
			<span className="label">{label}</span>
			<div className="so-copy">
				<code>{text}</code>
				<button
					type="button"
					className="icon-btn"
					aria-label={`Copy ${what}`}
					onClick={async () => setCopied(await copyText(text))}
				>
					<Icon name={copied ? "check" : "copy"} />
				</button>
			</div>
			{/* the button says it with its icon alone */}
			<span className="sr-only" role="status">
				{copied ? "Copied" : ""}
			</span>
			{copied === false ? (
				<p className="help" role="status">
					Could not copy it. Select it and copy it yourself.
				</p>
			) : null}
		</div>
	);
}

/**
 * A new secret, shown this one time. It lives in the state of the page that opened this and nowhere else: no query
 * cache, no toast, no log, no address.
 */
export function SecretDialog({
	name,
	id,
	secret,
	issuer,
	note,
	onClose,
}: {
	name: string;
	id: string;
	secret: string;
	issuer: string | null;
	/** What the other side needs to be told besides these values. */
	note?: string;
	onClose: () => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`Copy this into ${name}`}
			subtitle="neod shows the secret only now."
			icon="key"
			footer={
				<Button variant="primary" onClick={onClose}>
					Done
				</Button>
			}
		>
			<div className="so-form">
				<CopyBox label="App ID" what="the app ID" text={id} />
				<CopyBox label="Secret" what="the secret" text={secret} />
				{issuer ? (
					<CopyBox label="Issuer" what="the issuer" text={issuer} />
				) : null}
				{note ? <p className="so-p">{note}</p> : null}
				<Banner kind="info">
					Lost it? Make a new secret. The old one stops working then.
				</Banner>
			</div>
		</Dialog>
	);
}

export function WhoDialog({
	app,
	guests,
	save,
	onClose,
}: {
	app: OutsideApp;
	guests: ReadonlyArray<{ id: string; displayName: string; email: string }>;
	save: (change: { added: string[]; removed: string[] }) => Promise<void>;
	onClose: () => void;
}) {
	const [picked, setPicked] = useState<readonly string[]>(app.people);
	const added = picked.filter((id) => !app.people.includes(id));
	const removed = app.people.filter((id) => !picked.includes(id));
	return (
		<Ask
			title={`Who may use ${app.name}`}
			subtitle="You always may."
			icon="users"
			action="Save"
			disabled={added.length === 0 && removed.length === 0}
			go={() => save({ added, removed })}
			onClose={onClose}
		>
			<fieldset className="field so-guests">
				<legend className="label">Guests</legend>
				{guests.length === 0 ? (
					<p className="so-p">
						You have no guests yet. Add them under Settings, Guests.
					</p>
				) : (
					<div className="so-box">
						{guests.map((guest) => (
							<div key={guest.id}>
								<Checkbox
									label={guest.displayName}
									desc={guest.email}
									checked={picked.includes(guest.id)}
									onChange={(event) => {
										// read now: the event is not kept for the updater
										const on = event.currentTarget.checked;
										setPicked((was) =>
											on
												? [...was, guest.id]
												: was.filter((id) => id !== guest.id),
										);
									}}
								/>
							</div>
						))}
					</div>
				)}
				<p className="help">
					{app.cloudflare
						? `A guest also needs a policy at Cloudflare that lets their e-mail in. ${CLOUDFLARE_DECIDES}`
						: "Taking it away stops new sign-ins at once."}
				</p>
			</fieldset>
		</Ask>
	);
}

export function KeyDialog({
	panel,
	add,
	onClose,
}: {
	/** The one address of the panel a passkey for outside can be made at. */
	panel: string | null;
	add: (name: string) => Promise<void>;
	onClose: () => void;
}) {
	const [name, setName] = useState("My phone");
	const elsewhere = panel !== null && panel !== window.location.origin;
	return (
		<Ask
			title="Add a passkey for outside"
			subtitle="Only for the public sign-in page."
			icon="fingerprint"
			action="Continue"
			disabled={!name.trim() || elsewhere}
			go={() => add(name.trim())}
			onClose={onClose}
		>
			{elsewhere ? (
				<Banner kind="warn" title="Not at this address">
					Open neod at <a href={panel}>{panel}</a> and add the passkey there.
					Your browser can’t make it here.
				</Banner>
			) : null}
			<Field
				label="Name"
				htmlFor="so-key"
				help="So you know later which device it is."
			>
				<Input
					id="so-key"
					value={name}
					maxLength={60}
					onChange={(event) => setName(event.target.value)}
				/>
			</Field>
			<p className="so-p">
				After your password, your browser asks where to save it. If somebody
				ever got hold of it, they could sign in to your apps as you, but not to
				neod.
			</p>
		</Ask>
	);
}

export function TakeDownDialog({
	apps,
	name,
	mayBeByHand,
	method,
	takeDown,
	onClose,
}: {
	apps: number;
	/** The page's public name. */
	name: string;
	/** There is an app for Cloudflare, and Cloudflare is not seen to hold no login method for it. */
	mayBeByHand: boolean;
	/** The login method neod made at Cloudflare, when there is one: whether to remove it too. */
	method?: CfMethodStatus;
	takeDown: (fate: Fate) => Promise<void>;
	onClose: () => void;
}) {
	const [chosen, setToo] = useState<boolean>();
	const fate = useFate(method);
	// ticked where neod can remove it
	const too =
		chosen ??
		(!!method &&
			!method.held &&
			method.state !== "unknown" &&
			method.state !== "by-hand");
	return (
		<Ask
			title="Take the sign-in page down?"
			icon="alert-triangle"
			tone="bad"
			action="Take down"
			danger
			disabled={too && fate.pending}
			go={() => takeDown(fate.stays ? "stays" : too ? "remove" : "keep")}
			onClose={onClose}
		>
			<p className="so-p">
				Cloudflare and {apps > 1 ? "your apps" : "the apps"} can’t ask neod any
				more, so nobody can sign in to them with neod. People already signed in
				there stay so until that ends. Passkeys, apps and secrets are kept for
				next time.
			</p>
			{method ? (
				<MethodFate {...fate} held={!!method.held} too={too} setToo={setToo} />
			) : null}
			{method && method.state !== "gone" && (fate.stays || !too) ? (
				<p className="so-p">
					neod keeps {method.keeps.join(", ") || name} while the login method
					stands.
				</p>
			) : null}
			{mayBeByHand && !method ? (
				<p className="so-p">
					Remove the login method at Cloudflare before you take this page down,
					or before you use its name for something else.
				</p>
			) : null}
		</Ask>
	);
}
