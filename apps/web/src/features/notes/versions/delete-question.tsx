// What "Delete forever?" says about the kept versions that go with it.
import type { NoteNode } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useNotesApi } from "../queries";
import { versionKeys } from "./api";

export type Doomed = { count: number; named: number };

/** A page's versions, or those of everything in a folder. */
export function useDoomedVersions(node: NoteNode | null) {
	const api = useNotesApi();
	const query = useQuery({
		queryKey: versionKeys.count(node?.id ?? ""),
		queryFn: (): Promise<Doomed> =>
			api.versions.count({ noteId: (node as NoteNode).id }),
		enabled: node !== null,
		staleTime: 0,
		gcTime: 0,
		retry: false,
	});
	return {
		/** Undefined while unknown; a failure leaves the question without the number. */
		kept: query.data,
		pending: node !== null && query.isPending,
	};
}

export function deleteMessage(
	title: string,
	kept: Doomed | undefined,
): ReactNode {
	const start = `"${title}" and everything in it, with its `;
	const end = ", will be removed for good. This cannot be undone.";
	if (!kept?.count) return `${start}text and tags${end}`;
	return (
		<>
			{start}text, tags and{" "}
			<strong>
				{kept.count} kept {kept.count === 1 ? "version" : "versions"}
			</strong>
			{kept.named ? ` (${kept.named} of them named)` : ""}
			{end}
		</>
	);
}
