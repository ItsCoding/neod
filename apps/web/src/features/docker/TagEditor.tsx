import { Tag } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";

const MAX_TAGS = 8;

/** Chips with a text box: Enter or comma adds a tag, Backspace in an empty box removes the last one. */
export function TagEditor({
	tags,
	onChange,
	suggestions = [],
	id,
}: {
	tags: string[];
	onChange: (tags: string[]) => void;
	/** Tags that exist on other stacks, offered as "+ tag" buttons. */
	suggestions?: string[];
	id?: string;
}) {
	const [draft, setDraft] = useState("");
	const add = (raw: string) => {
		const value = raw
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9-]/g, "");
		if (!value || tags.includes(value) || tags.length >= MAX_TAGS) return;
		if (!Tag.safeParse(value).success) return;
		onChange([...tags, value]);
	};
	const offered = suggestions.filter((t) => !tags.includes(t)).slice(0, 8);
	return (
		<>
			<div className="dkr-taged">
				{tags.map((t) => (
					<span key={t} className="dkr-tag is-edit">
						{t}
						<button
							type="button"
							aria-label={`Remove ${t}`}
							onClick={() => onChange(tags.filter((x) => x !== t))}
						>
							<Icon name="x" size="xs" />
						</button>
					</span>
				))}
				<input
					id={id}
					value={draft}
					placeholder={tags.length ? "Add another…" : "media, cloud, dev…"}
					autoComplete="off"
					spellCheck={false}
					aria-label="Add tag"
					onChange={(e) => setDraft(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" || e.key === ",") {
							e.preventDefault();
							add(draft);
							setDraft("");
						}
						if (e.key === "Backspace" && draft === "" && tags.length)
							onChange(tags.slice(0, -1));
					}}
				/>
			</div>
			{offered.length ? (
				<div className="dkr-quick">
					<span className="dim">Existing</span>
					{offered.map((t) => (
						<button
							type="button"
							key={t}
							className="chip"
							onClick={() => add(t)}
						>
							+ {t}
						</button>
					))}
				</div>
			) : null}
			<div className="help">
				Tags group stacks in the list. Press Enter to add.
			</div>
		</>
	);
}
