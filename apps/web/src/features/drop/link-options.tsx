import type { DropLinkCreated, DropSettings } from "@neo/shared";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { CopyField, Field, Input, Select } from "@/components/ui/fields";
import { formatDateTime } from "@/lib/format";

/** What the person chose for a link: the lifetime and an optional password. Texts, so a half typed value is not rewritten. */
export interface LinkChoices {
	expiresDays: string;
	password: string;
}

const EXPIRY_CHOICES = [1, 3, 7, 14, 30];

export function initialChoices(
	settings: DropSettings | undefined,
): LinkChoices {
	return {
		expiresDays: String(settings?.defaultExpiryDays ?? 7),
		password: "",
	};
}

/** The choices as the options of the call, or the first thing wrong with them. */
export function checkChoices(
	choices: LinkChoices,
):
	| { ok: true; options: { expiresDays: number; password?: string } }
	| { ok: false; error: string } {
	const expiresDays = Number(choices.expiresDays);
	if (!Number.isInteger(expiresDays) || expiresDays < 1 || expiresDays > 30) {
		return { ok: false, error: "A link lasts 1 to 30 days." };
	}
	const password = choices.password;
	if (password !== "" && (password.length < 12 || password.length > 512)) {
		return { ok: false, error: "A password has 12 to 512 characters." };
	}
	return {
		ok: true,
		options: { expiresDays, ...(password === "" ? {} : { password }) },
	};
}

/** The fields every link has: how long it lasts and a password. */
export function LinkOptionsFields({
	choices,
	onChange,
	error,
	idPrefix,
}: {
	choices: LinkChoices;
	onChange: (next: LinkChoices) => void;
	error?: string;
	idPrefix: string;
}) {
	const days = EXPIRY_CHOICES.includes(Number(choices.expiresDays))
		? EXPIRY_CHOICES
		: [...EXPIRY_CHOICES, Number(choices.expiresDays)].sort((a, b) => a - b);
	return (
		<>
			<Field label="Expires after" htmlFor={`${idPrefix}-days`}>
				<Select
					id={`${idPrefix}-days`}
					value={choices.expiresDays}
					onChange={(event) =>
						onChange({ ...choices, expiresDays: event.target.value })
					}
					options={days.map((n) => ({
						value: String(n),
						label: n === 1 ? "1 day" : `${n} days`,
					}))}
				/>
			</Field>
			<Field
				label="Password"
				htmlFor={`${idPrefix}-password`}
				optional
				help="At least 12 characters. Anyone with the link and the password gets in."
				error={error}
			>
				<Input
					id={`${idPrefix}-password`}
					type="password"
					autoComplete="new-password"
					value={choices.password}
					onChange={(event) =>
						onChange({ ...choices, password: event.target.value })
					}
				/>
			</Field>
		</>
	);
}

/** The link as made. The address has the token in it and is shown only here. */
export function LinkCreatedPanel({
	created,
	note,
}: {
	created: DropLinkCreated;
	note?: string;
}) {
	return (
		<>
			<Banner kind="warn" title="Anyone with this link can open it.">
				neod keeps only a fingerprint of the link. Copy it now; it is not shown
				again. You can revoke it any time in Drop, Links.
			</Banner>
			<Field label="Link" className="mt16">
				<CopyField value={created.url} label="Link" />
			</Field>
			<p className="muted mt8">
				{created.link.hasPassword ? "With a password. " : "No password. "}
				Expires {formatDateTime(created.link.expiresAt)}.
				{note ? ` ${note}` : ""}
			</p>
		</>
	);
}

/** Why "New" is off while Drop has no public address (the text of its tooltip, rule 7). */
export const noAddressReason = (what: "links" | "rooms") =>
	`Set up a public address in Drop › Settings first. ${what === "links" ? "Links" : "Rooms"} are opened through it.`;

/**
 * Said where a link or a room cannot be made yet. `link` adds the button to Drop › Settings; a dialog leaves it out (the button
 * would leave the form behind).
 */
export function NoHostnameNote({
	what,
	link = false,
}: {
	what: "links" | "rooms";
	link?: boolean;
}) {
	return (
		<Banner
			kind="info"
			title="Set up a public address first"
			action={
				link ? (
					<Button size="sm" variant="primary" asChild>
						<NavLink href="/drop/settings">Set up public address</NavLink>
					</Button>
				) : undefined
			}
		>
			{what === "links" ? "Links" : "Rooms"} are opened through a public
			address. Set it in Drop › Settings › Public address.
		</Banner>
	);
}
