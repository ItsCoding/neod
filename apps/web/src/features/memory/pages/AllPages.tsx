// Every page neod writes, under the folder "Memory" in Notes: what it is about, how much it rests on, and whether there
// is something to look at.

import type { MemoryPageSummary } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { errorText } from "@/lib/errors";
import { formatDate, formatDateTime } from "@/lib/format";
import { plural } from "../model";
import { useProjects } from "../queries";
import { visible } from "../safe-text";
import { usePageList } from "./queries";

export function AllPages() {
	const list = usePageList(true);
	const projects = useProjects().data;
	const go = useGo();
	const [find, setFind] = useState("");
	const pages = list.data;

	if (!pages)
		return (
			<div className="mp-below">
				{list.error ? (
					<Banner kind="error" title="The pages could not be read">
						{errorText(list.error)}
					</Banner>
				) : (
					<Skeleton />
				)}
			</div>
		);
	if (pages.length === 0)
		return (
			<div className="mp-below">
				<Empty
					icon="brain"
					title="No pages yet"
					text="neod writes pages at night, once page writing is switched on in Memory."
				/>
			</div>
		);

	const title = (page: MemoryPageSummary) => visible(page.title ?? "Untitled");
	const project = (page: MemoryPageSummary) =>
		page.project
			? visible(projects?.find((p) => p.id === page.project)?.name ?? "")
			: "";
	const wanted = find.trim().toLocaleLowerCase();
	const found = pages
		.filter((page) => title(page).toLocaleLowerCase().includes(wanted))
		.sort((a, b) => (b.changedAt ?? 0) - (a.changedAt ?? 0));
	const written = Math.max(0, ...pages.map((page) => page.changedAt ?? 0));

	return (
		<div className="mp-below">
			<p className="mp-note">
				{plural(pages.length, "page")}, written by neod.
				{written ? ` Last written: ${formatDateTime(written)}.` : ""}
			</p>
			<Input
				type="search"
				aria-label="Find a page"
				placeholder="Find a page"
				value={find}
				onChange={(event) => setFind(event.target.value)}
			/>
			{found.length === 0 ? (
				<p className="dim">No page has this name.</p>
			) : null}
			<ul className="mp-all">
				{found.map((page) => (
					<li key={page.id}>
						<button type="button" onClick={() => go(`/notes/${page.noteId}`)}>
							<Icon name="file-text" size="sm" />
							<span className="min0 grow">
								<span className="t truncate" dir="auto">
									{title(page)}
								</span>
								<span className="dim t11 truncate">
									{[
										page.kind === "project" ? "Project" : "Topic",
										project(page),
										plural(page.sources, "source"),
									]
										.filter(Boolean)
										.join(" · ")}
								</span>
							</span>
							{page.open > 0 ? (
								<span className="badge badge-warn">To check</span>
							) : null}
							{page.changedAt ? (
								<span className="dim t11">{formatDate(page.changedAt)}</span>
							) : null}
						</button>
					</li>
				))}
			</ul>
		</div>
	);
}
