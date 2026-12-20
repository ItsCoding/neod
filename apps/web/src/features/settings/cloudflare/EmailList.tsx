import { AccessDefaultsInput } from "@neo/shared";
import { useState } from "react";
import { Chip } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/fields";

const Email = AccessDefaultsInput.shape.defaultEmails.element;

/** A list of email addresses as removable chips with an input to add one (Enter adds too). */
export function EmailList({
	id,
	label,
	emails,
	onChange,
	max = 50,
}: {
	id: string;
	label: string;
	emails: string[];
	onChange: (emails: string[]) => void;
	max?: number;
}) {
	const [draft, setDraft] = useState("");
	const [error, setError] = useState<string>();

	const add = () => {
		const value = draft.trim().toLowerCase();
		if (!Email.safeParse(value).success) {
			setError(
				value
					? `“${value}” is not a valid email address.`
					: "Type an email address first.",
			);
			return;
		}
		if (emails.includes(value)) {
			setError(`${value} is already on the list.`);
			return;
		}
		if (emails.length >= max) {
			setError(`At most ${max} addresses.`);
			return;
		}
		onChange([...emails, value]);
		setDraft("");
		setError(undefined);
	};

	return (
		<div className="set-emails">
			<div className="row g8 wrap-f set-chiprow">
				{emails.length > 0 ? (
					emails.map((email) => (
						<Chip
							key={email}
							onRemove={() => onChange(emails.filter((e) => e !== email))}
						>
							{email}
						</Chip>
					))
				) : (
					<span className="dim t12">Nobody yet</span>
				)}
			</div>
			<div className="row g8 mt8">
				<Input
					id={id}
					mono
					type="email"
					autoComplete="off"
					spellCheck={false}
					placeholder="name@example.org"
					aria-label={label}
					value={draft}
					invalid={Boolean(error)}
					onChange={(event) => {
						setDraft(event.target.value);
						setError(undefined);
					}}
					onKeyDown={(event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							add();
						}
					}}
				/>
				<Button icon="plus" onClick={add}>
					Add
				</Button>
			</div>
			{error ? (
				<p role="alert" className="err mt8">
					{error}
				</p>
			) : null}
		</div>
	);
}
