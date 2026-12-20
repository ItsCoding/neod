import type { CatalogApp } from "@neo/shared";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { stackHref } from "@/features/docker/format";
import { AppIcon } from "../AppIcon";
import type { Installed } from "./StepReview";

export function InstalledScreen({
	app,
	installed,
}: {
	app: CatalogApp;
	installed: Installed;
}) {
	const go = useGo();
	return (
		<div className="sto-done">
			<AppIcon app={app} size="xl" />
			<h1>{app.name} is running</h1>
			<p className="sto-sub">
				{installed.url
					? "The first account you create becomes its admin. Do that now."
					: "It has no address yet. Add one in Docker to open it."}
			</p>
			<div className="sto-done-actions">
				{installed.url ? (
					<a
						className="btn btn-primary btn-lg"
						href={installed.url}
						target="_blank"
						rel="noreferrer"
					>
						Open {app.name}
					</a>
				) : null}
				<Button
					size="lg"
					variant="ghost"
					onClick={() => go(stackHref(installed.name))}
				>
					Show in Docker
				</Button>
			</div>
		</div>
	);
}
