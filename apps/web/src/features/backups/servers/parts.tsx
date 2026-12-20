import type { RemoteContainerView, RemoteProjectView } from "@neo/shared";
import type { ReactNode } from "react";
import { containerTitle, projectTitle } from "./model";

/** What stands under a scanned project's title: Coolify's project and environment, then the compose project's ID, dimmed. */
export function ProjectLines({
	view,
	more,
}: {
	view: Pick<RemoteProjectView, "project" | "coolify" | "coolifyItself">;
	more?: ReactNode;
}) {
	const { title, subtitle, id } = projectTitle(view);
	return (
		<>
			{subtitle ? (
				<>
					{subtitle}
					<br />
				</>
			) : null}
			{title !== id ? (
				<>
					<span className="dim mono" data-testid="bk-project-id">
						{id}
					</span>
					{more ? " · " : null}
				</>
			) : null}
			{more}
		</>
	);
}

/** What stands under a scanned container's title: Coolify's project and environment (else its image), then its name, dimmed. */
export function ContainerLines({
	view,
	more,
}: {
	view: Pick<RemoteContainerView, "name" | "image" | "coolify">;
	more?: ReactNode;
}) {
	const { title, subtitle, id } = containerTitle(view);
	return (
		<>
			{subtitle ? (
				<>
					<span data-testid="bk-container-sub">{subtitle}</span>
					<br />
				</>
			) : null}
			{title !== id ? (
				<>
					<span className="dim mono" data-testid="bk-container-id">
						{id}
					</span>
					{more ? " · " : null}
				</>
			) : null}
			{more}
		</>
	);
}
