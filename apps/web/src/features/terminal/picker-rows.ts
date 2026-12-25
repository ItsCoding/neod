/** The rows of the picker under the arrow of "+" (card 14, 3.5). Pure. */
import type { Color, QuickStart, TerminalTarget } from "@neo/shared";
import type { IconName } from "@/components/icons";
import { NO_NETWORK_REASON, STOPPED_REASON } from "./new-session";
import { PLACES, placeOf } from "./places";

/** The search field shows from this many rows on. */
export const PICKER_SEARCH_FROM = 6;

export type PickerRow = {
	key: string;
	icon: IconName;
	label: string;
	/** Under the label. */
	sub?: string | undefined;
	/** Why nothing starts there; the row is greyed. */
	reason?: string | undefined;
	/** "Same as this tab" or "Last used". */
	mark?: string | undefined;
	colour?: Color | undefined;
	warning?: string | undefined;
	/** The group heading that stands over this row. */
	heading?: string | undefined;
} & (
	| { kind: "target"; target: string; openMachine?: boolean | undefined }
	| { kind: "quick"; quick: QuickStart }
	| { kind: "containers" | "back" | "start" | "options" }
);

export type PickerInput = {
	view: "main" | "containers";
	query: string;
	targets: readonly TerminalTarget[];
	quickStarts: readonly QuickStart[];
	/** What "+" would take. */
	plus: { target: string; from: "tab" | "last" };
	blockedOf(id: string): string | undefined;
};

const matches = (query: string, ...texts: (string | undefined)[]) =>
	query === "" ||
	texts.some((text) => text?.toLowerCase().includes(query) === true);

const targetRow = (
	target: TerminalTarget,
	input: PickerInput,
): PickerRow & { kind: "target" } => {
	const reason = input.blockedOf(target.id);
	return {
		kind: "target",
		key: `target:${target.id}`,
		target: target.id,
		icon: placeOf(target).icon,
		label: target.label,
		sub: target.stack ? `Stack ${target.stack}` : undefined,
		reason,
		colour: target.colour,
		warning: target.warning,
		// a stopped machine is started on its own page
		openMachine: reason === STOPPED_REASON && target.kind === "vm",
	};
};

export function pickerRows(input: PickerInput): PickerRow[] {
	const query = input.query.trim().toLowerCase();
	const found = (t: TerminalTarget) => matches(query, t.label, t.stack);
	const containers = input.targets.filter((t) => t.kind === "container");

	if (input.view === "containers") {
		return [
			{ kind: "back", key: "back", icon: "chevron-left", label: "Back" },
			...containers.filter(found).map((t) => targetRow(t, input)),
		];
	}

	const rows: PickerRow[] = [];
	const first = input.targets.find((t) => t.id === input.plus.target);
	if (first && found(first))
		rows.push({
			...targetRow(first, input),
			key: "plus",
			mark: input.plus.from === "tab" ? "Same as this tab" : "Last used",
		});

	const others = PLACES.flatMap((place) =>
		place.kind === "container"
			? []
			: input.targets.filter((t) => t.kind === place.kind),
	).filter((t) => t.id !== input.plus.target && found(t));
	// a search looks into the containers too
	const searched = query
		? containers.filter((t) => t.id !== input.plus.target && found(t))
		: [];
	others.concat(searched).forEach((t, i) => {
		rows.push({
			...targetRow(t, input),
			...(i === 0 ? { heading: "Other targets" } : {}),
		});
	});
	if (!query && containers.length > 0)
		rows.push({
			kind: "containers",
			key: "containers",
			icon: "container",
			label: "Containers…",
			sub: `${containers.length} running`,
		});

	input.quickStarts
		.filter((q) => matches(query, q.name, q.command, q.cwd))
		.forEach((quick, i) => {
			const known = input.targets.find((t) => t.id === quick.target);
			const blocked = input.blockedOf(quick.target);
			rows.push({
				kind: "quick",
				key: `quick:${quick.id}`,
				quick,
				icon: "zap",
				label: quick.name,
				sub: [known?.label ?? quick.target, quick.command ?? quick.cwd]
					.filter(Boolean)
					.join(" · "),
				reason:
					blocked && blocked !== NO_NETWORK_REASON && !known
						? "Machine not available"
						: blocked,
				...(i === 0 ? { heading: "Quick starts" } : {}),
			});
		});

	if (matches(query, "Start screen"))
		rows.push({
			kind: "start",
			key: "start",
			icon: "list",
			label: "Start screen",
		});
	if (matches(query, "New session with options"))
		rows.push({
			kind: "options",
			key: "options",
			icon: "sliders",
			label: "New session with options…",
		});
	return rows;
}
