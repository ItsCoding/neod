import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { formatAgo } from "@/features/docker/format";
import {
	type AppView,
	appsKey,
	imageProjectKey,
	refreshVolumes,
	stacksKey,
} from "@/features/docker/queries";
import { trpcClient } from "@/lib/trpc";

const TEMPLATE_LABEL: Record<string, string> = {
	static: "Static site",
	fullstack: "Full-stack",
	api: "API",
	blank: "Blank",
};

/** What changes when an app is offloaded or loaded back: the apps, the project's files, and the dev stack that is removed or made again. */
export function useRefreshApp(name: string) {
	const queryClient = useQueryClient();
	return () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: appsKey }),
			queryClient.invalidateQueries({ queryKey: imageProjectKey(name) }),
			queryClient.invalidateQueries({ queryKey: stacksKey }),
			// its dev stack is removed or made again, with its volumes
			refreshVolumes(queryClient),
		]);
}

/** "Load back": brings an offloaded app's files back from its share and starts its dev stack again. */
export function useLoadBack(name: string) {
	const toast = useToast();
	const refresh = useRefreshApp(name);
	const [loading, setLoading] = useState(false);
	const run = async () => {
		setLoading(true);
		try {
			const { note } = await trpcClient.apps.loadBack.mutate({ name });
			toast(note, { kind: "success" });
		} catch (error) {
			toast.error(`Could not load ${name} back`, error);
		} finally {
			setLoading(false);
			void refresh();
		}
	};
	return { loading, run };
}

/**
 * The top of an app's image project page: where its files are (on this host, or offloaded to a share), the buttons that move
 * them ("Offload now", "Load back"), and the links to the preview of the dev stack and to the released app.
 */
export function AppCard({ app }: { app: AppView }) {
	const toast = useToast();
	const refresh = useRefreshApp(app.name);
	const settings = useQuery({
		queryKey: ["docker", "apps", "settings"],
		queryFn: () => trpcClient.apps.settings.get.query(),
	});
	const [offloading, setOffloading] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const loadBack = useLoadBack(app.name);
	const offloaded = app.state === "offloaded";
	// the move runs: nothing can use the app until it is done
	const moving = offloading || app.state === "offloading";
	const share = settings.data?.offload.share ?? null;

	const offload = async () => {
		setOffloading(true);
		try {
			const done = await trpcClient.apps.offloadNow.mutate({ name: app.name });
			toast(`${app.name} was moved to ${done.share}.`, { kind: "success" });
		} catch (error) {
			toast.error(`Could not move ${app.name} to the share`, error);
		} finally {
			setOffloading(false);
			void refresh();
		}
	};

	return (
		<Card
			title="App"
			subtitle={`${TEMPLATE_LABEL[app.template] ?? app.template} · used ${formatAgo(app.lastActivityAt)}`}
			actions={
				offloaded ? (
					<Button
						variant="primary"
						icon="download"
						loading={loadBack.loading}
						onClick={() => void loadBack.run()}
					>
						Load back
					</Button>
				) : (
					<Button
						icon="upload"
						loading={moving}
						disabled={share === null}
						title={
							share === null
								? "Choose a share in Settings, Docker, Apps first"
								: `Move the files of ${app.name} to ${share}`
						}
						onClick={() => setConfirming(true)}
					>
						Offload now
					</Button>
				)
			}
			className="mt16"
		>
			<div className="dkr-app">
				{offloaded ? (
					<Badge kind="info">Offloaded to {app.share}</Badge>
				) : app.state === "offloading" ? (
					<Badge kind="info">Moving to {app.share}</Badge>
				) : (
					<Badge kind="success">Local</Badge>
				)}
				{app.preview ? (
					<Button size="sm" variant="ghost" icon="external-link" asChild>
						<a href={app.preview} target="_blank" rel="noopener noreferrer">
							Preview
						</a>
					</Button>
				) : null}
				{app.address ? (
					<Button size="sm" variant="ghost" icon="external-link" asChild>
						<a href={app.address} target="_blank" rel="noopener noreferrer">
							App
						</a>
					</Button>
				) : null}
				{offloaded ? (
					<span className="dim">
						The files are in one archive on {app.share}. The released app keeps
						running.
					</span>
				) : (
					<span className="dim mono">
						<Icon name="folder" size="sm" /> {app.folder}
					</span>
				)}
			</div>
			{confirming ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setConfirming(false)}
					title={`Move ${app.name} to ${share ?? "the share"}?`}
					confirmLabel="Offload now"
					message={`The files of ${app.name} and their history are packed into one archive on ${share ?? "the share"}. Then its dev stack, its packages and its local copies are removed; the released app keeps running. Open the app, or ask the Assistant to work on it, and it comes back.`}
					onConfirm={() => {
						setConfirming(false);
						void offload();
					}}
				/>
			) : null}
		</Card>
	);
}
