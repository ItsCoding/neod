import { DisplayName } from "@neo/shared";

/** The longest session name the server takes. */
const NAME_MAX = 60;

/** Why a session name is refused. The rules are the shared `DisplayName`; the server checks again. */
export function nameError(name: string): string | undefined {
	if (name.length === 0) return "Give the session a name.";
	if (name.length > NAME_MAX) return "Use at most 60 characters.";
	if (!DisplayName.safeParse(name).success) {
		return "Names cannot contain control characters, such as tabs or line breaks.";
	}
	return undefined;
}

/**
 * The name of a session nobody named (spec 14, 3.5): the target's label, then "<label> 2", "<label> 3"… the first that no
 * running session of that target has. `existing` are those sessions' names.
 */
export function autoName(label: string, existing: Iterable<string>): string {
	const base = label.trim() || "Session";
	const taken = new Set(existing);
	for (let n = 1; ; n += 1) {
		const suffix = n === 1 ? "" : ` ${n}`;
		const name = base.slice(0, NAME_MAX - suffix.length).trimEnd() + suffix;
		if (!taken.has(name)) return name;
	}
}
