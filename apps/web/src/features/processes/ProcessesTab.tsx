import type { ProcessUse } from "@neo/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { Segmented } from "@/components/ui/segmented";
import { useActivityChrome } from "@/features/activity/chrome";
import { useSystemFacts } from "@/features/activity/useActivity";
import { DetailsPanel } from "./DetailsPanel";
import { focusBack, rowsOf } from "./focus-back";
import { FIRST_VIEW, type ListView, LiveList } from "./LiveList";
import { filesNotLookedAt, notAllRead, TICKS_PER_SECOND } from "./texts";
import { useOverview } from "./useOverview";
import "./processes.css";

/** The parts of the tab. The NAS and History parts join this list when they are built. */
const PARTS = [{ value: "processes", label: "Processes" }];

/**
 * The Processes tab of the Activity app: every process of the host with what it reads, writes, sends and holds open on the
 * NAS, updated every few seconds while the tab is in front. Read-only: nothing here can stop or change a process. The
 * server sends every process; search, filter, order and grouping happen here.
 */
export function ProcessesTab() {
	const live = useOverview();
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

	const open = useCallback((id: string, process: ProcessUse) => {
		const rows = section.current ? rowsOf(section.current) : [];
		setReturnTo({ id, at: rows.findIndex((row) => row.dataset.row === id) });
		setSelected({ id, process });
	}, []);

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
	// Not in the list: ended, unless the list does not have every process.
	const missing =
		sample === null || current ? null : sample.truncated ? "unlisted" : "ended";

	return (
		<section ref={section} className="prc" aria-label="Processes">
			<div className="prc-parts">
				<Segmented
					size="md"
					block={phone}
					label="Part"
					value="processes"
					options={PARTS}
				/>
			</div>
			<LiveList
				live={live}
				view={view}
				onView={setView}
				selected={selected?.id ?? null}
				holding={returnTo?.id ?? null}
				onSelect={open}
			/>
			{selected && details ? (
				<DetailsPanel
					process={details}
					missing={missing}
					old={live.conn !== "live" || sample === null || sample.stale}
					partial={notAllRead(sample?.shares ?? live.unavailable?.shares ?? [])}
					unlooked={filesNotLookedAt(live.first, sample?.processes ?? [])}
					startedAt={startedAt}
					onClose={() => setSelected(null)}
				/>
			) : null}
		</section>
	);
}
