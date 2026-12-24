// A name typed into a field of a menu: saved when the field is left, and kept, never dropped, when it cannot be.
import { useLayoutEffect, useRef, useState } from "react";
import {
	forgetTyped,
	type Kept,
	keepTyped,
	readTyped,
	useUnsaved,
} from "./kept";
import { useSayUnsaved } from "./say-unsaved";
import { checkName } from "./typed";

/** How a popup is left: the call saves, `discard` is what Escape does. */
export type Leave = { (): unknown; discard?(): void };

export function useTypedName({
	keptKey,
	saved,
	of,
	blocked = false,
	gone = false,
	save,
}: {
	keptKey: string;
	/** The name as it is now. */
	saved: string;
	of: Omit<Kept, "text" | "was">;
	blocked?: boolean;
	/** What the name is of was deleted: there is no place to keep it for. */
	gone?: boolean;
	/** Saves a checked name; false when it could not. */
	save(name: string): boolean;
}) {
	const say = useSayUnsaved();
	const [start] = useState(() => {
		const kept = readTyped(keptKey);
		// Saved meanwhile, here or elsewhere: nothing to keep.
		if (kept && kept.text.trim() === saved) forgetTyped(keptKey);
		return readTyped(keptKey);
	});
	const [draft, setDraft] = useState(start?.text ?? saved);
	const [problem, setProblem] = useState<string | null>(() => {
		if (!start) return null;
		const checked = checkName(start.text);
		return checked.ok ? null : checked.message;
	});
	/** Typed in this field; a kept or an untouched name is not saved by leaving. */
	const touched = useRef(false);
	/** Still the kept one, as it was found. */
	const [found, setFound] = useState(start !== undefined);
	/** What is saved, as far as this field knows: a name only looked at is not saved over another device's. */
	const base = useRef(start ? start.was : saved);

	const forget = () => {
		touched.current = false;
		base.current = saved;
		setFound(false);
		forgetTyped(keptKey);
	};
	const submit = (): boolean => {
		const name = draft.trim();
		if (name === saved || (!found && name === base.current)) {
			forget();
			return true;
		}
		if (blocked || gone) return false;
		const checked = checkName(draft);
		if (!checked.ok) {
			setProblem(checked.message);
			return false;
		}
		if (!save(checked.value)) return false;
		forget();
		base.current = name;
		return true;
	};
	/** Leaving the field: false when what was typed is not taken. */
	const leave = (): boolean => !touched.current || submit();
	const unsaved = () => {
		const name = draft.trim();
		return touched.current && name !== saved && name !== base.current;
	};
	useUnsaved(unsaved);
	const latest = useRef(() => {});
	latest.current = () => {
		if (!unsaved() || submit()) return;
		if (gone) return say.lost(of.what, "It was deleted meanwhile.", draft);
		keepTyped(keptKey, { ...of, text: draft, was: base.current });
		say.kept(of.what);
	};
	// However the field goes. Before the page's own effects end: the change is then still sent by the page's store.
	useLayoutEffect(() => () => latest.current(), []);

	return {
		draft,
		problem,
		/** Found again and not saved yet. */
		found,
		/** The name saved meanwhile, for a kept one. */
		now: start && found && start.was !== saved ? saved : null,
		typed: unsaved(),
		type: (text: string) => {
			touched.current = true;
			setFound(false);
			setDraft(text);
			setProblem(null);
		},
		submit,
		leave,
		discard: () => {
			forget();
			setDraft(saved);
			setProblem(null);
		},
	};
}
