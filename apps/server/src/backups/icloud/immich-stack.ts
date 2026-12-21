import type { ContainerRecord } from "@neo/host";
import type { ICloudMoveStack } from "@neo/shared";
import { importPathOf, volumeLine } from "./immich.js";

// When Photos move, the folder Immich reads moves with them, so the stack that runs Immich has to mount the new place. Only the host
// side of its bind changes: the path the container sees stays, so Immich's library and its database stay right. This finds the line,
// shows the change before it is made (the owner agrees), and says how to do it by hand for a stack that is edited elsewhere.

const regexSafe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// a bind that needs quotes in YAML (a space is fine in a plain scalar; these are not)
const needsQuotes = (path: string) => /[#:'"{}[\],&*!|>%@`]/.test(path);

export interface VolumeChange {
	text: string;
	oldLine: string;
	newLine: string;
}

/**
 * Replaces the host side of the one bind of `oldHost` in a compose file with `newHost` (short syntax `- old:/in/container[:ro]` or long
 * syntax `source: old`). Null when there is not exactly one such line: it is then done by hand.
 */
export function changeVolume(
	text: string,
	oldHost: string,
	newHost: string,
): VolumeChange | null {
	// a path with a quote, a backslash or a line break cannot be written into the file safely: the owner does that by hand
	if (/["\\\r\n\0]/.test(newHost)) return null;
	const old = regexSafe(oldHost);
	const short = new RegExp(
		`^(\\s*-\\s*)(["']?)${old}(:[^"'\\s#]+)\\2(\\s*(?:#.*)?)$`,
	);
	const long = new RegExp(`^(\\s*source:\\s*)(["']?)${old}\\2(\\s*(?:#.*)?)$`);
	const lines = text.split("\n");
	const hits: { index: number; kind: "short" | "long"; m: RegExpMatchArray }[] =
		[];
	lines.forEach((line, index) => {
		const trimmed = line.replace(/\r$/, "");
		const s = trimmed.match(short);
		if (s) hits.push({ index, kind: "short", m: s });
		const l = trimmed.match(long);
		if (l) hits.push({ index, kind: "long", m: l });
	});
	if (hits.length !== 1) return null;
	const hit = hits[0] as (typeof hits)[number];
	const quote = hit.m[2] || (needsQuotes(newHost) ? '"' : "");
	const before = lines[hit.index] as string;
	const after =
		hit.kind === "short"
			? `${hit.m[1]}${quote}${newHost}${hit.m[3]}${quote}${hit.m[4]}`
			: `${hit.m[1]}${quote}${newHost}${quote}${hit.m[3]}`;
	lines[hit.index] = after + (before.endsWith("\r") ? "\r" : "");
	return {
		text: lines.join("\n"),
		oldLine: before.trim(),
		newLine: after.trim(),
	};
}

/** Whether the compose file has exactly one bind with `host` as its host side (a change made by hand, or saved before but not deployed). */
export const hasOneBind = (text: string, host: string): boolean =>
	changeVolume(text, host, host) !== null;

export type StackKind = "inline" | "directory" | "git";

export interface StackLook {
	name: string;
	kind: StackKind;
	deployedRev: number | null;
	/** Only for an inline stack: the file as it is, to make the new line from. */
	text: string | null;
}

/**
 * What the move does to Immich's stack: nothing when the container sees the new folder already, else the new line of the file (made
 * by neod for an inline stack whose file has one bind of the old folder, by hand for every other stack).
 */
export function planStack(o: {
	container: ContainerRecord;
	oldHost: string;
	newHost: string;
	stack: StackLook | null;
}): { change: ICloudMoveStack | null; auto: VolumeChange | null } {
	const { container, oldHost, newHost, stack } = o;
	const oldImportPath = importPathOf(container, oldHost);
	const newLine = volumeLine(newHost);
	const base = {
		container: container.name,
		stack: stack?.name ?? null,
		newLine,
		oldImportPath,
	};
	const seen = importPathOf(container, newHost);
	if (seen !== null)
		return {
			auto: null,
			change: {
				...base,
				mode: "none",
				why: "Immich sees the new folder already; its file stays as it is.",
				oldLine: null,
				newImportPath: seen,
			},
		};
	if (stack?.kind === "inline" && stack.text !== null) {
		// the file was changed (here before, or by hand) and not deployed yet: only the deploy is left
		if (hasOneBind(stack.text, newHost) && !hasOneBind(stack.text, oldHost))
			return {
				auto: { text: stack.text, oldLine: volumeLine(oldHost), newLine },
				change: {
					...base,
					mode: "auto",
					why: "The file has the new line already; it is deployed.",
					oldLine: null,
					newImportPath: null,
				},
			};
		const auto = changeVolume(stack.text, oldHost, newHost);
		if (auto) {
			const moved: ContainerRecord = {
				...container,
				mounts: (container.mounts ?? []).map((m) =>
					m.type === "bind" && m.source === oldHost
						? { ...m, source: newHost }
						: m,
				),
			};
			return {
				auto,
				change: {
					...base,
					mode: "auto",
					why: null,
					oldLine: auto.oldLine,
					newLine: auto.newLine,
					newImportPath: importPathOf(moved, newHost),
				},
			};
		}
	}
	const why = !stack
		? "Immich is not a stack of this panel, so the file is changed by hand."
		: stack.kind !== "inline"
			? "This stack's file lives in a folder or repository, so it is changed there, by hand."
			: "The file has no single line for the old folder, so the line is added by hand.";
	return {
		auto: null,
		change: {
			...base,
			mode: "manual",
			why,
			oldLine: null,
			newImportPath: null,
		},
	};
}
