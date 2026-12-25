// "Linked from" below a page: the pages that name it. The server says which of them may be listed.
import { PAGE_TARGET } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { useInFrontInterval } from "@/lib/visible-interval";
import { useNotesApi } from "../queries";
import { namingKey } from "./api";

const REFRESH_MS = 15_000;

export function LinkedFrom({
	pageId,
	onOpen,
}: {
	pageId: string;
	onOpen(id: string): void;
}) {
	const api = useNotesApi().mentions;
	const input = { kind: PAGE_TARGET, ref: pageId } as const;
	const key = namingKey(input);
	const { data } = useQuery({
		queryKey: key,
		queryFn: () => api.naming(input),
		refetchInterval: useInFrontInterval(REFRESH_MS, key),
	});
	if (!data || (!data.pages.length && !data.reading)) return null;
	return (
		<nav aria-label="Linked from" className="nt-linked">
			<span>Linked from</span>
			{data.pages.map((page) => (
				<Button
					icon="file-text"
					key={page.id}
					onClick={() => onOpen(page.id)}
					size="sm"
					title={page.snippet || undefined}
				>
					<span className="truncate">{page.title}</span>
				</Button>
			))}
			{data.reading ? (
				<span className="dim">The pages are still being read.</span>
			) : null}
		</nav>
	);
}
