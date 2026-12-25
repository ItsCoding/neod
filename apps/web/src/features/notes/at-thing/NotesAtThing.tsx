// "Notes" on a machine's and a stack's page: the pages that name it. The server says which of them may be listed, and
// answers with an error where Notes are off or closed: then there is nothing here.
import type { ThingKind } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Card } from "@/components/ui/card";
import { useInFrontInterval } from "@/lib/visible-interval";
import { namingKey } from "../mentions/api";
import { noteHref } from "../NotesPage";
import { useNotesApi } from "../queries";
import { THING_INFO } from "../things/words";
import "./at-thing.css";

const REFRESH_MS = 30_000;

export function NotesAtThing({ kind, id }: { kind: ThingKind; id: string }) {
	const api = useNotesApi().mentions;
	const go = useGo();
	const input = { kind, ref: id };
	const key = namingKey(input);
	const { data } = useQuery({
		queryKey: key,
		queryFn: () => api.naming(input),
		retry: false,
		refetchInterval: useInFrontInterval(REFRESH_MS, key),
	});
	if (!data || (!data.pages.length && !data.reading)) return null;
	return (
		<Card
			className="nt-at-thing"
			subtitle={`Notes that mention this ${THING_INFO[kind].label.toLowerCase()}.`}
			title="Notes"
		>
			{data.pages.map((page) => (
				<button
					className="menu-item"
					key={page.id}
					onClick={() => go(noteHref(page.id))}
					type="button"
				>
					<Icon name="file-text" />
					<span className="nt-at-thing-t">
						<b className="truncate">{page.title}</b>
						<small className="truncate">
							{[page.folder, page.snippet && `“${page.snippet}”`]
								.filter(Boolean)
								.join(" · ")}
						</small>
					</span>
				</button>
			))}
			{data.reading ? (
				<p className="dim t12">The pages are still being read.</p>
			) : null}
		</Card>
	);
}
