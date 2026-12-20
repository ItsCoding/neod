import { useQuery } from "@tanstack/react-query";
import { Icon } from "@/components/icons";
import { hostLabel, Logo, useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import {
	PROJECT_LINKS,
	type ProjectLinkId,
	parseVersion,
	projectLinks,
} from "./project-links";

/** The licence neo is published under. */
export const LICENCE = "AGPL-3.0";

/**
 * "About neo" (the neo menu, the phone's account section): the logo, the version and the commit, the host, the licence, the
 * links of the project and a way to check for updates (P-91).
 */
export function AboutDialog({
	open,
	onOpenChange,
	links = PROJECT_LINKS,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The addresses of the project (the tests pass their own); rows with an empty address are not shown. */
	links?: Readonly<Record<ProjectLinkId, string>>;
}) {
	const go = useGo();
	const health = useQuery({
		queryKey: ["health"],
		queryFn: () => trpcClient.health.get.query(),
		enabled: open,
	});
	const host = useHostInfo().data;
	const build = health.data ? parseVersion(health.data.version) : null;
	const rows = projectLinks(links);
	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			title="About neod"
			size="sm"
			footer={
				<>
					<Button
						icon="refresh"
						onClick={() => {
							onOpenChange(false);
							go("/settings/updates");
						}}
					>
						Check for updates
					</Button>
					<Button variant="primary" onClick={() => onOpenChange(false)}>
						Done
					</Button>
				</>
			}
		>
			<div className="about">
				<span className="about-mark" aria-hidden="true">
					<Logo />
				</span>
				<b className="about-name">neod</b>
				{build ? (
					<span className="about-line">
						<span>Version {build.version}</span>
						{build.commit ? (
							<span className="mono"> · {build.commit.slice(0, 7)}</span>
						) : null}
					</span>
				) : null}
				<span className="muted">{hostLabel(host)}</span>
				<span className="about-line">Licence {LICENCE}</span>
				{rows.length > 0 ? (
					<ul className="about-links" aria-label="Project links">
						{rows.map((row) => (
							<li key={row.id}>
								<a href={row.href} target="_blank" rel="noopener noreferrer">
									{row.label}
									<Icon name="external-link" size="sm" />
								</a>
							</li>
						))}
					</ul>
				) : null}
			</div>
		</Dialog>
	);
}
