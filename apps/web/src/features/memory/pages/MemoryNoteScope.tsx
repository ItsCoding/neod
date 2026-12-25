// Around the editor of one note in Notes: finds out whether the note belongs to Memory and, for a page, hands the editor
// what the server says about it. Its shape is the same for every note, so the editor is never mounted anew by it.

import {
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { type MemoryNote, MemoryNoteContext } from "./context";
import { PageHistory } from "./History";
import {
	useMemoryChanged,
	usePageList,
	usePageView,
	useSection,
} from "./queries";
import "./pages.css";

/** How long the server takes at most to have what was just typed. */
const SYNCED_MS = 1500;

export function MemoryNoteScope({
	noteId,
	children,
}: {
	noteId: string;
	children: ReactNode;
}) {
	const on = useFeatures()?.includes("memory") ?? false;
	const section = useSection(on).data;
	const list = usePageList(on).data;
	const isPage = list?.some((page) => page.noteId === noteId) ?? false;
	const view = usePageView(isPage ? noteId : null).data;
	const changedAll = useMemoryChanged();
	const toast = useToast();
	const [historyOf, setHistoryOf] = useState<string | null>(null);
	const historyOpen = historyOf === noteId;

	const later = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (later.current) clearTimeout(later.current);
		},
		[],
	);
	const changed = useCallback(() => {
		if (later.current) clearTimeout(later.current);
		later.current = setTimeout(changedAll, SYNCED_MS);
	}, [changedAll]);

	const right = useCallback(
		async (flag: string) => {
			try {
				await trpcClient.memory.check.right.mutate({ id: flag });
			} catch (cause) {
				toast(errorText(cause), { kind: "error" });
			} finally {
				changedAll();
			}
		},
		[toast, changedAll],
	);

	const isRules = section?.rules === noteId;
	// the same object while nothing changed: every block of the page reads it
	const note = useMemo<MemoryNote | null>(
		() =>
			isPage
				? {
						kind: "page",
						view: view ?? undefined,
						right: (flag) => void right(flag),
						changed,
						historyOpen,
						setHistory: (open) => setHistoryOf(open ? noteId : null),
					}
				: isRules
					? { kind: "rules" }
					: null,
		[isPage, isRules, view, right, changed, historyOpen, noteId],
	);

	return (
		<MemoryNoteContext.Provider value={note}>
			{children}
			{isPage && view && historyOpen ? (
				<PageHistory page={view.id} onClose={() => setHistoryOf(null)} />
			) : null}
		</MemoryNoteContext.Provider>
	);
}
