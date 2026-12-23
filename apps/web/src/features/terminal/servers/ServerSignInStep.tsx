import { CopyField, Field, Input, Select } from "@/components/ui/fields";
import { authorizeCommand } from "./words";

export type SignInChoice = "own" | "vault" | "password";
export type KeyHow = "install" | "myself";

/** What the server offers, from the Check: an empty list says nothing, so everything is offered then. */
export function offers(authMethods: readonly string[]) {
	const known = authMethods.length > 0;
	return {
		keys: !known || authMethods.includes("publickey"),
		passwords:
			!known ||
			authMethods.includes("password") ||
			authMethods.includes("keyboard-interactive"),
	};
}

/** The one password field of the screens: never remembered by the browser, held by whoever renders it. */
export function PasswordField({
	id,
	label,
	help,
	error,
	value,
	onChange,
}: {
	id: string;
	label: string;
	help?: string;
	error?: string;
	value: string;
	onChange: (value: string) => void;
}) {
	return (
		<Field label={label} htmlFor={id} help={help} error={error}>
			<Input
				id={id}
				type="password"
				autoComplete="off"
				value={value}
				invalid={!!error}
				onChange={(event) => onChange(event.target.value)}
			/>
		</Field>
	);
}

/** The line for `authorized_keys`, with the command that adds it (design section 4, "I'll add it myself"). */
export function KeyLine({ line }: { line: string }) {
	return (
		<>
			<Field label="Line for authorized_keys">
				<CopyField value={line} label="key line" />
			</Field>
			<Field label="Run this on the server">
				<CopyField value={authorizeCommand(line)} label="command" />
			</Field>
		</>
	);
}

/** What the server holds afterwards (design D9, threat T13): said before anything is put there. */
function Leaves({ name, password }: { name: string; password: boolean }) {
	const tmux = <code>~/.config/neo/tmux.conf</code>;
	const pasted = (
		<>
			pasted files in <code>~/.neo/uploads</code>; those older than a day go at
			the next paste.
		</>
	);
	const title = `What neod leaves on ${name}`;
	return (
		<div className="srv-leaves" role="note" aria-label={title}>
			<b>{title}</b>
			<span>
				{password ? (
					<>
						nothing about the login: the password stays in neod · {tmux} and its
						own tmux socket (when tmux is installed) · {pasted}
					</>
				) : (
					<>
						the key line in <code>~/.ssh/authorized_keys</code> · {tmux} and its
						own tmux socket · {pasted} Remove can take the key line out again.
					</>
				)}
			</span>
		</div>
	);
}

/** Step 3 of Add a server: a key neod makes, one of the owner's keys, or a saved password. */
export function ServerSignInStep({
	name,
	user,
	authMethods,
	saved,
	choice,
	onChoice,
	vaultKeys,
	vaultKey,
	onVaultKey,
	how,
	onHow,
	password,
	onPassword,
	passwordError,
	publicLine,
}: {
	name: string;
	user: string;
	authMethods: readonly string[];
	/** The server is saved already: its way of signing in is not chosen again here. */
	saved: boolean;
	choice: SignInChoice;
	onChoice: (choice: SignInChoice) => void;
	/** The names of the keys in Security & keys; undefined while they load. */
	vaultKeys: readonly string[] | undefined;
	vaultKey: string;
	onVaultKey: (name: string) => void;
	how: KeyHow;
	onHow: (how: KeyHow) => void;
	password: string;
	onPassword: (value: string) => void;
	passwordError?: string;
	/** The line for `authorized_keys`, once the server is saved. */
	publicLine: string | null;
}) {
	const can = offers(authMethods);
	const noKeys = `${name} does not accept keys for ${user}`;
	const options: {
		value: SignInChoice;
		title: string;
		desc: string;
		off: boolean;
		tag?: string;
	}[] = [
		{
			value: "own",
			title: "A key neod makes for this server",
			desc: can.keys ? "The private key stays in neod." : noKeys,
			off: !can.keys,
			tag: "recommended",
		},
		{
			value: "vault",
			title: "One of your keys",
			desc: !can.keys
				? noKeys
				: vaultKeys?.length === 0
					? "No key in Security & keys yet."
					: "From Security & keys.",
			off: !can.keys || !vaultKeys?.length,
		},
		...(can.passwords
			? [
					{
						value: "password" as const,
						title: "A saved password",
						desc: "For a server that takes no keys.",
						off: false,
					},
				]
			: []),
	];
	return (
		<div className="srv-step">
			<fieldset className="srv-choices" disabled={saved}>
				<legend>Sign in with</legend>
				{options.map((option) => (
					<label
						key={option.value}
						className={`srv-choice${choice === option.value ? " is-on" : ""}${option.off ? " is-off" : ""}`}
					>
						<input
							type="radio"
							name="srv-sign-in"
							value={option.value}
							checked={choice === option.value}
							disabled={option.off}
							onChange={() => onChoice(option.value)}
						/>
						<span>
							<b>{option.title}</b>
							{option.tag ? <em className="srv-tag">{option.tag}</em> : null}
							<small>{option.desc}</small>
						</span>
					</label>
				))}
			</fieldset>
			{choice === "password" ? (
				saved ? null : (
					<PasswordField
						id="srv-add-password"
						label={`Password of ${user}`}
						help="neod keeps it sealed and gives it only to this server, after its host key matched. One wrong try stops neod from using it until you enter it again."
						error={passwordError}
						value={password}
						onChange={onPassword}
					/>
				)
			) : (
				<>
					<p className="srv-safer">
						A key is safer: it only works from neod. A password opens the
						account from anywhere.
					</p>
					{choice === "vault" ? (
						<Field
							label="Key"
							htmlFor="srv-add-key"
							help="neod keeps this key sealed. It can log in wherever this key can."
						>
							<Select
								id="srv-add-key"
								value={vaultKey}
								disabled={saved}
								options={[...(vaultKeys ?? [])]}
								onChange={(event) => onVaultKey(event.target.value)}
							/>
						</Field>
					) : null}
					<fieldset className="srv-how">
						<legend>How the key gets there</legend>
						<label>
							<input
								type="radio"
								name="srv-how"
								checked={how === "install"}
								onChange={() => onHow("install")}
							/>
							Set it up with the password
						</label>
						<label>
							<input
								type="radio"
								name="srv-how"
								checked={how === "myself"}
								onChange={() => onHow("myself")}
							/>
							I'll add it myself
						</label>
					</fieldset>
					{how === "install" ? (
						<PasswordField
							id="srv-add-password"
							label={`Password of ${user}`}
							help="Used once to add the key, not stored."
							error={passwordError}
							value={password}
							onChange={onPassword}
						/>
					) : publicLine ? (
						<KeyLine line={publicLine} />
					) : (
						<p className="dim">
							The line to add is shown once the server is saved.
						</p>
					)}
				</>
			)}
			<Leaves name={name} password={choice === "password"} />
		</div>
	);
}
