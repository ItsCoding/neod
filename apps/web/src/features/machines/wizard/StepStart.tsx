import type { IsoImage } from "@neo/shared";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import {
	Checkbox,
	Field,
	Input,
	SecretField,
	Select,
	Switch,
	Textarea,
} from "@/components/ui/fields";
import { IdentityChoice } from "@/features/machines/IdentityChoice";
import {
	chosenKey,
	givesUser,
	type KnownKey,
	keyChoice,
	keyError,
	NO_KEY,
	PASSWORD_AGAIN,
	PASTE,
	passwordError,
	signInText,
	userError,
} from "@/features/machines/wizard/first-start";
import type { WizardState } from "@/features/machines/wizard/state";

type Props = {
	state: WizardState;
	/** The image the machine is made from. */
	image: IsoImage | undefined;
	/** The keys neod keeps; empty while its key vault is not set up. */
	keys: readonly KnownKey[];
	/** Held by the wizard, apart from its state. */
	password: string;
	onPassword: (password: string) => void;
	/** A job that failed took the password with it, and it has not been typed again. */
	passwordLost: boolean;
	/** The owner goes on without the password there was. */
	onNoPassword: () => void;
	/** Whether the copy gets an identity of its own; undefined for a ready system, which is new anyway. */
	identity: boolean | undefined;
	onChange: (patch: Partial<WizardState>) => void;
};

/** Step "First start": the user of the new system, how they sign in, and for an image whether it gets an identity of its own. */
export function StepStart({
	state,
	image,
	keys,
	password,
	onPassword,
	passwordLost,
	onNoPassword,
	identity,
	onChange,
}: Props) {
	const user = givesUser(state, image);
	const choice = keyChoice(state, keys);
	const key = chosenKey(state, keys);
	const pasted = choice === PASTE && key ? keyError(key) : null;
	const wrongUser = state.user ? userError(state.user) : null;
	const wrongPassword = password ? passwordError(password) : null;
	return (
		<div className="stack-16">
			{/* first of all: at the password itself the footer of a small window would hide it */}
			{user && passwordLost && password === "" ? (
				<Banner
					kind="warn"
					title={PASSWORD_AGAIN}
					action={
						key ? (
							<Button size="sm" onClick={onNoPassword}>
								Use only the key
							</Button>
						) : undefined
					}
				>
					neod sends a password once and keeps none, so the one you set is gone.
				</Banner>
			) : null}
			{state.source === "import" ? (
				<div className="fgroup">
					<div className="fgroup-b">
						<Switch
							label="Set up a user at the first start"
							desc="Only images that are made for it can do this; their makers call them cloud images. Leave it off for the disk of a machine that already has its users."
							checked={user}
							onChange={(event) => onChange({ withUser: event.target.checked })}
						/>
					</div>
				</div>
			) : (
				<p className="t2">
					The system has no user yet. It makes this one at its first start.
				</p>
			)}
			{user ? (
				<>
					<Field
						label="Name to sign in with"
						htmlFor="wiz-user"
						error={wrongUser ?? undefined}
						help="The user can do everything with sudo."
					>
						<Input
							id="wiz-user"
							mono
							autoComplete="off"
							autoCapitalize="none"
							spellCheck={false}
							value={state.user}
							invalid={wrongUser !== null}
							onChange={(event) => onChange({ user: event.target.value })}
						/>
					</Field>
					<Field
						label="SSH key"
						htmlFor="wiz-key"
						help={
							choice === PASTE || choice === NO_KEY
								? undefined
								: "neod keeps this key, so you can sign in from neod. To sign in from your own computer, paste its key instead."
						}
					>
						<Select
							id="wiz-key"
							value={choice}
							onChange={(event) => onChange({ keyFrom: event.target.value })}
							options={[
								...keys.map((k) => ({
									value: k.name,
									label: `${k.name}${k.isDefault ? " (neod's default key)" : ""}`,
								})),
								{ value: PASTE, label: "Paste a public key" },
								{ value: NO_KEY, label: "No key, only a password" },
							]}
						/>
					</Field>
					{choice === PASTE ? (
						<Field
							label="Public key"
							htmlFor="wiz-key-text"
							error={pasted ?? undefined}
							help="One line from your computer, for example the file .ssh/id_ed25519.pub in your home folder."
						>
							<Textarea
								id="wiz-key-text"
								mono
								rows={3}
								autoComplete="off"
								autoCapitalize="none"
								spellCheck={false}
								placeholder="ssh-ed25519 AAAA… you@laptop"
								value={state.pastedKey}
								aria-invalid={pasted !== null}
								onChange={(event) =>
									// it is the choice from now on, also when neod's keys arrive later
									onChange({ pastedKey: event.target.value, keyFrom: PASTE })
								}
							/>
						</Field>
					) : null}
					<Field
						label="Password"
						htmlFor="wiz-password"
						optional={key !== ""}
						error={wrongPassword ?? undefined}
						help="At least 8 characters. neod sends it once, keeps only what the machine needs to check it, and deletes that after the first start."
					>
						<SecretField
							id="wiz-password"
							label="Password"
							copy={false}
							autoComplete="new-password"
							value={password}
							aria-invalid={wrongPassword !== null}
							onChange={(event) => onPassword(event.target.value)}
						/>
					</Field>
					<div className="mch-note">
						<Icon name="key" size="sm" />
						<p>{signInText(state.user, key !== "", password !== "")}</p>
					</div>
					<Checkbox
						label="Install the guest agent"
						desc="It tells neod the address of the machine and when the first start is done, and shuts it down cleanly. The machine gets it from the servers of its maker, so it needs the internet."
						checked={state.guestAgent}
						onChange={(event) => onChange({ guestAgent: event.target.checked })}
					/>
				</>
			) : null}
			{identity === undefined ? null : (
				<IdentityChoice
					source={
						image?.origin?.kind === "machine" && image.origin.ref
							? image.origin.ref
							: "the first machine"
					}
					family="linux"
					checked={identity}
					onChange={(ownIdentity) => onChange({ ownIdentity })}
				/>
			)}
		</div>
	);
}
