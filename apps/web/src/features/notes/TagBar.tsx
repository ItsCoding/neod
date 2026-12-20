import { MAX_TAGS_PER_NOTE, NoteTag, normaliseTag } from "@neo/shared";
import { type FormEvent, useId, useState } from "react";
import { Chip } from "@/components/ui/badge";

/** Every tag in use, as filter chips. Pressing one narrows the sidebar to the notes that have it. */
export function TagFilter({
	tags,
	active,
	onChange,
}: {
	tags: readonly { tag: string; count: number }[];
	active: string | undefined;
	onChange(tag: string | undefined): void;
}) {
	if (tags.length === 0) return null;
	return (
		// biome-ignore lint/a11y/useSemanticElements: a div group avoids the default fieldset styling
		<div aria-label="Filter by tag" className="nt-tagfilter" role="group">
			{tags.map(({ tag, count }) => (
				<Chip
					count={count}
					key={tag}
					onClick={() => onChange(active === tag ? undefined : tag)}
					pressed={active === tag}
				>
					{tag}
				</Chip>
			))}
		</div>
	);
}

/** The tags of the open note: chips that can be removed, and a field that adds one (Enter or the button). */
export function TagEditor({
	tags,
	suggestions,
	onChange,
	disabled,
}: {
	tags: readonly string[];
	/** Tags used elsewhere, offered while typing. */
	suggestions: readonly string[];
	onChange(tags: string[]): Promise<unknown> | undefined;
	disabled?: boolean;
}) {
	const [draft, setDraft] = useState("");
	const [error, setError] = useState<string>();
	const listId = useId();

	const save = async (next: string[]) => {
		setError(undefined);
		try {
			await onChange(next);
			return true;
		} catch (cause) {
			setError(
				cause instanceof Error ? cause.message : "Could not save the tags",
			);
			return false;
		}
	};

	const add = async (event: FormEvent) => {
		event.preventDefault();
		const tag = normaliseTag(draft);
		if (tag === "") return;
		if (!NoteTag.safeParse(tag).success) {
			setError(
				"A tag starts with a letter or digit and has letters, digits, spaces, _ or - (at most 32)",
			);
			return;
		}
		if (tags.includes(tag)) {
			setDraft("");
			return;
		}
		if (tags.length >= MAX_TAGS_PER_NOTE) {
			setError(`At most ${MAX_TAGS_PER_NOTE} tags`);
			return;
		}
		if (await save([...tags, tag])) setDraft("");
	};

	return (
		<div className="nt-tags">
			<ul aria-label="Tags" className="nt-tag-list">
				{tags.map((tag) => (
					<li key={tag}>
						<Chip
							onRemove={
								disabled
									? undefined
									: () => void save(tags.filter((t) => t !== tag))
							}
						>
							{tag}
						</Chip>
					</li>
				))}
			</ul>
			{disabled ? null : (
				<form className="nt-tag-add" onSubmit={add}>
					<input
						aria-label="Add a tag"
						className="nt-tag-input"
						list={listId}
						maxLength={32}
						onChange={(event) => {
							setDraft(event.target.value);
							setError(undefined);
						}}
						placeholder="Add a tag"
						spellCheck={false}
						value={draft}
					/>
					<datalist id={listId}>
						{suggestions
							.filter((tag) => !tags.includes(tag))
							.map((tag) => (
								<option key={tag} value={tag} />
							))}
					</datalist>
				</form>
			)}
			{error ? (
				<div className="err" role="alert">
					{error}
				</div>
			) : null}
		</div>
	);
}
