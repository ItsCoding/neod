import { type FilePlace, MOUNT_ROOT } from "@neo/shared";
import { errorText } from "@/features/settings/format";

export interface BatchResult {
	name: string;
	ok: boolean;
	error?: string;
	/** Not done because the saved server refused: offered again with "Try again". */
	refused?: boolean;
}

/**
 * Runs `work` for every name, a few at a time (the server takes eight small calls and four transfers at once, and the panel
 * has other calls to make), and keeps going after a failure. Names that were not started when `signal` fired come back as
 * not done ("Stopped"). Once `refusal` says something (a saved server that refused), no further name is tried.
 */
export async function runBatch(
	names: readonly string[],
	work: (name: string) => Promise<void>,
	options: {
		concurrency?: number;
		signal?: AbortSignal;
		onProgress?: (done: number, total: number) => void;
		refusal?: () => string | undefined;
	} = {},
): Promise<BatchResult[]> {
	const results: BatchResult[] = names.map((name) => ({
		name,
		ok: false,
		error: "Stopped",
	}));
	let next = 0;
	let done = 0;
	const worker = async () => {
		for (;;) {
			if (options.signal?.aborted) return;
			const at = next++;
			if (at >= names.length) return;
			const name = names[at] as string;
			const before = options.refusal?.();
			if (before !== undefined) {
				results[at] = { name, ok: false, error: before, refused: true };
				continue;
			}
			try {
				await work(name);
				results[at] = { name, ok: true };
			} catch (error) {
				results[at] = {
					name,
					ok: false,
					error: errorText(error),
					...(options.refusal?.() === undefined ? {} : { refused: true }),
				};
			}
			done += 1;
			options.onProgress?.(done, names.length);
		}
	};
	await Promise.all(
		Array.from({ length: Math.max(1, options.concurrency ?? 3) }, worker),
	);
	return results;
}

/** One line for a toast: "Moved 3 items", "Moved 2 of 3 items; 1 failed". */
export function summarize(
	past: string,
	results: readonly BatchResult[],
): string {
	const good = results.filter((r) => r.ok).length;
	const noun = (n: number) => (n === 1 ? "1 item" : `${n} items`);
	if (good === results.length) return `${past} ${noun(good)}`;
	const bad = results.length - good;
	return `${past} ${good} of ${noun(results.length)}; ${bad} failed`;
}

/** A name for a copy of `name` in a folder where `taken` names exist: `a.txt` gives `a copy.txt`, then `a copy 2.txt`. */
export function copyName(name: string, taken: ReadonlySet<string>): string {
	const dot = name.lastIndexOf(".");
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const ext = dot > 0 ? name.slice(dot) : "";
	for (let n = 1; ; n++) {
		const candidate = `${stem} copy${n === 1 ? "" : ` ${n}`}${ext}`;
		if (!taken.has(candidate)) return candidate;
	}
}

/**
 * Whose files a path is: the login user's, or the neo user's (shares, stacks and images). A move or a copy cannot cross
 * between the two (two accounts), and the helper says so; the dialogs say so before they try.
 */
export function sideOf(
	path: string,
	places: readonly FilePlace[],
): FilePlace["as"] {
	// the folder of the shares is no place of its own when each share is one
	if (path === MOUNT_ROOT) return "neo";
	// everything below the shares and the drives is the neo user's, also a folder that is no place; a machine and a saved
	// server have no places of that side
	if (
		(path.startsWith(`${MOUNT_ROOT}/`) || path.startsWith("/media/neo/")) &&
		places.some((place) => place.as === "neo")
	)
		return "neo";
	let best: FilePlace | undefined;
	for (const place of places) {
		const inside =
			place.path === "/" ||
			path === place.path ||
			path.startsWith(`${place.path}/`);
		if (inside && (best === undefined || place.path.length > best.path.length))
			best = place;
	}
	return best?.as ?? "login";
}

export const CROSS_SIDE_MESSAGE =
	"The host's own files and the shares, stacks and images belong to two different accounts here, so an item cannot be moved or copied between them. Download it and upload it again.";

/** A drop with Alt where the place cannot copy (a saved server). */
export const NO_COPY_MESSAGE =
	"Copying is not available for files on servers yet.";

/** What the browser says when it is read-only (a `readOnly` prop without a note of its own). */
export const FROZEN_MESSAGE = "Files here cannot be changed.";

/** A file the host page has made read-only (the stack's compose.yaml) is not renamed, moved or deleted here. */
export const pinnedMessage = (name: string) =>
	`${name} cannot be changed here.`;

/** A drag from one machine's files (or the host's) onto another's: the server has no transfer between them. */
export const SAME_MACHINE_MESSAGE =
	"Items can only be moved between folders of the same machine.";

export const SELF_MESSAGE = "A folder cannot go into itself.";
