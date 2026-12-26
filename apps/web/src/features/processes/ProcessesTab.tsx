import type { ProcessUse } from "@neo/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { Segmented } from "@/components/ui/segmented";
import { useShownBox } from "@/features/activity/box-context";
import { useActivityChrome } from "@/features/activity/chrome";
import { useSystemFacts } from "@/features/activity/useActivity";
import { DetailsPanel } from "./DetailsPanel";
import { focusBack, rowsOf } from "./focus-back";
import { HistoryView } from "./HistoryView";
import { FIRST_VIEW, type ListView, LiveList } from "./LiveList";
import { NasLine } from "./NasLine";
import { NasView } from "./NasView";
import { filesNotLookedAt, notAllRead, TICKS_PER_SECOND } from "./texts";
import { FIRST_LOOK_AT_HISTORY, type HistoryLook } from "./useHistory";
import { useOverview } from "./useOverview";
import "./processes.css";

type Part = "processes" | "nas" | "history";

/** The parts of the tab. */
const PARTS: { value: Part; label: string }[] = [
	{ value: "processes", label: "Processes" },
	{ value: "nas", label: "NAS" },
	{ value: "history", label: "History" },
];

/**
 * The Processes tab of the Activity app: every process of the host with what it reads, writes, sends and holds open on the
 * NAS, and the NAS part with who causes its traffic, updated every few seconds while the tab is in front; and the history
 * of the last 7 days. Read-only: nothing here can stop or change a process. The server sends every process; search,
 * filter, order and grouping happen here.
 */
export function ProcessesTab({
	away = false,
}: {
	/** A second box without a live list: only its saved history. */
	away?: boolean;
}) {
	const box = useShownBox();
	const [chosenPart, setPart] = useState<Part>("processes");
	// a second box has no NAS part
	const part: Part = away
		? "history"
		: box && chosenPart === "nas"
			? "processes"
			: chosenPart;
	const parts = box ? PARTS.filter((p) => p.value !== "nas") : PARTS;
	// one subscription for the part on the screen: the list and the line above it are the same events
	const live = useOverview(part === "history" ? null : part);
	const [history, setHistory] = useState<HistoryLook>(() =>
		// what is opened on the history ends now
		away ? { ...FIRST_LOOK_AT_HISTORY, at: Date.now() } : FIRST_LOOK_AT_HISTORY,
	);
	const { phone } = useActivityChrome();
	const [view, setView] = useState<ListView>(FIRST_VIEW);
	const [selected, setSelected] = useState<{
		id: string;
		process: ProcessUse;
	} | null>(null);
	// The row the details belong to and its place. It outlives `selected` until the focus is back on the list: only then
	// may the list be ordered again.
	const [returnTo, setReturnTo] = useState<{ id: string; at: number } | null>(
		null,
	);
	const section = useRef<HTMLElement>(null);
	const { sample } = live;

	// `row` is the entry that was chosen: in the list its id is the process's, a card's is the program's.
	const open = useCallback((row: string, process: ProcessUse) => {
		const rows = section.current ? rowsOf(section.current) : [];
		setReturnTo({
			id: row,
			at: rows.findIndex((r) => r.dataset.row === row),
		});
		setSelected({ id: `${process.pid}:${process.startTime}`, process });
	}, []);

	const show = (next: Part) => {
		// the history ends now, unless a time in it was chosen: then it stays as it was left
		if (next === "history" && part !== "history")
			setHistory((look) => (look.chosen ? look : { ...look, at: Date.now() }));
		setPart(next);
	};
	// What opened another part (the NAS line, "Look at the History") is gone with the part it was on: the focus goes to
	// the part that is now chosen.
	const jumped = useRef(false);
	const jumpTo = (next: Part) => {
		jumped.current = true;
		show(next);
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: the change of part is what moves the focus
	useEffect(() => {
		if (!jumped.current) return;
		jumped.current = false;
		section.current
			?.querySelector<HTMLElement>('.prc-parts [aria-pressed="true"]')
			?.focus();
	}, [part]);

	// The dialog is gone by now, and with it its hold on the focus. An app window's body is still inert, though, until the
	// window has drawn again: an inert element takes no focus.
	useEffect(() => {
		if (selected || !returnTo) return;
		let timer: ReturnType<typeof setTimeout>;
		const back = () => {
			const root = section.current;
			if (root?.closest("[inert]")) {
				timer = setTimeout(back, 30);
				return;
			}
			if (root) focusBack(root, returnTo.id, returnTo.at);
			setReturnTo(null);
		};
		timer = setTimeout(back);
		return () => clearTimeout(timer);
	}, [selected, returnTo]);

	// The chosen process as it is now, else as it was last.
	const current = selected
		? sample?.processes.find((p) => `${p.pid}:${p.startTime}` === selected.id)
		: undefined;
	const seen = useRef<ProcessUse>(undefined);
	if (current) seen.current = current;
	const details =
		current ??
		(selected &&
		seen.current &&
		`${seen.current.pid}:${seen.current.startTime}` === selected.id
			? seen.current
			: selected?.process);
	const facts = useSystemFacts(selected !== null).data;
	const startedAt =
		facts && details
			? facts.at -
				facts.uptimeSeconds * 1000 +
				(details.startTime * 1000) / TICKS_PER_SECOND
			: null;
	// Not in the list: ended, unless the list does not have every process, or has only who holds something on a share.
	const missing =
		sample === null || current
			? null
			: sample.truncated
				? "unlisted"
				: part === "nas"
					? "unheld"
					: "ended";

	return (
		<section ref={section} className="prc" aria-label="Processes">
			{away ? null : (
				<div className="prc-parts">
					<Segmented
						size="md"
						block={phone}
						label="Part"
						value={part}
						options={parts}
						onValueChange={(value) => show(value as Part)}
					/>
				</div>
			)}
			{part === "history" ? (
				<HistoryView look={history} onChange={setHistory} />
			) : part === "nas" ? (
				<NasView
					live={live}
					holding={returnTo?.id ?? null}
					onSelect={open}
					onHistory={() => jumpTo("history")}
				/>
			) : (
				<>
					{live.refused || box ? null : (
						<NasLine
							answer={(sample ?? live.unavailable)?.answer ?? null}
							stale={sample?.stale ?? false}
							onOpen={() => jumpTo("nas")}
						/>
					)}
					<LiveList
						live={live}
						view={view}
						onView={setView}
						selected={selected?.id ?? null}
						holding={returnTo?.id ?? null}
						onSelect={open}
					/>
				</>
			)}
			{selected && details ? (
				<DetailsPanel
					process={details}
					missing={missing}
					old={live.conn !== "live" || sample === null || sample.stale}
					partial={notAllRead(sample?.shares ?? live.unavailable?.shares ?? [])}
					unlooked={filesNotLookedAt(live.first, sample)}
					startedAt={startedAt}
					onClose={() => setSelected(null)}
				/>
			) : null}
		</section>
	);
}
