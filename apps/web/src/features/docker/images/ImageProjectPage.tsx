import { type ImageProject, localImageRef } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import "../docker.css";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Tile } from "@/components/ui/table";
import { Tabs } from "@/components/ui/tabs";
import { useToast } from "@/components/ui/toast";
import { imageProjectHref } from "@/features/docker/format";
import { AppCard, useLoadBack } from "@/features/docker/images/AppCard";
import { ImageBuildsTab } from "@/features/docker/images/ImageBuildsTab";
import { ImageSettingsTab } from "@/features/docker/images/ImageSettingsTab";
import { RedeployStacksDialog } from "@/features/docker/images/RedeployStacksDialog";
import {
	type AppView,
	imageBuildsKey,
	imageProjectKey,
	useApps,
	useImageProject,
} from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { useFilesApi } from "@/features/files/client";
import { FilesBrowser } from "@/features/files/FilesBrowser";
import { useWideLayout } from "@/features/native/app-host";
import { HeroCard } from "@/features/native/HeroCard";
import { errorText } from "@/features/settings/format";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useKeepMounted } from "@/lib/window";

export const IMAGE_TABS = [
	{ id: "files", label: "Files" },
	{ id: "builds", label: "Builds" },
	{ id: "settings", label: "Settings" },
] as const;
export type ImageProjectTab = (typeof IMAGE_TABS)[number]["id"];

/** The tab of a URL segment: a known tab, else Files. */
export function resolveImageTab(segment: string | undefined): ImageProjectTab {
	return IMAGE_TABS.find((t) => t.id === segment)?.id ?? "files";
}

const trimSlashes = (path: string) =>
	path.length > 1 ? path.replace(/\/+$/, "") : path;

/** The project's folder in the Files app: the browser is locked to it (a Dockerfile is edited here, like any file). */
function ImageFilesTab({
	project,
	app,
}: {
	project: ImageProject;
	app?: AppView;
}) {
	const api = useFilesApi();
	const loadBack = useLoadBack(project.name);
	const [dirty, setDirty] = useState(false);
	const [uploading, setUploading] = useState(false);
	useKeepMounted(dirty || uploading);
	const home = useQuery({
		queryKey: api.homeKey,
		queryFn: api.home,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	if (app?.state === "offloaded") {
		return (
			<Empty
				icon="archive"
				title={`The files of ${project.name} are on ${app.share}`}
				text="They are in one archive there. Load the app back to see and change them; the Assistant does that by itself when it works on the app."
				actions={
					<Button
						variant="primary"
						icon="download"
						loading={loadBack.loading}
						onClick={() => void loadBack.run()}
					>
						Load back
					</Button>
				}
			/>
		);
	}
	// An app has a folder of its own (the owner may have chosen another place for apps): the browser is locked to it.
	if (app) {
		return (
			<div className="dkr-files">
				<FilesBrowser
					root={app.folder}
					rootLabel={project.name}
					onDirtyChange={setDirty}
					onUploadingChange={setUploading}
				/>
			</div>
		);
	}
	if (home.isPending) {
		return (
			<div className="dkr-files" aria-busy="true">
				<Skeleton lines={7} />
			</div>
		);
	}
	if (home.isError && !home.data) {
		return (
			<Empty
				icon="alert-circle"
				title="Cannot open the files"
				text={errorText(home.error)}
				actions={
					<Button icon="refresh" onClick={() => void home.refetch()}>
						Try again
					</Button>
				}
			/>
		);
	}
	const place = home.data?.places.find((p) => p.id === "stacks");
	if (!place?.available) {
		return (
			<Empty
				icon="folder"
				title="The Stacks folder is not available"
				text="The Files app cannot reach the folder that holds the image projects, so the files of this project cannot be shown."
			/>
		);
	}
	return (
		<div className="dkr-files">
			<FilesBrowser
				root={`${trimSlashes(place.path)}/.images/${project.name}`}
				rootLabel={project.name}
				onDirtyChange={setDirty}
				onUploadingChange={setUploading}
			/>
		</div>
	);
}

/** One image project: Files (the folder), Builds and Settings, with what needs a rebuild or a redeploy on top. */
export function ImageProjectPage({
	name,
	tab,
}: {
	name: string;
	tab: ImageProjectTab;
}) {
	const project = useImageProject(name);
	const app = useApps().data?.find((candidate) => candidate.name === name);
	const wide = useWideLayout();
	const queryClient = useQueryClient();
	const toast = useToast();
	const [redeploying, setRedeploying] = useState<string[] | null>(null);
	const [building, setBuilding] = useState(false);

	// A read that fails again later leaves the page as it is: what is typed on it stays.
	if (
		project.isError &&
		(!project.data || neoCode(project.error) === "NOT_FOUND")
	) {
		if (neoCode(project.error) === "NOT_FOUND") {
			return (
				<Card>
					<Empty
						icon="package"
						title={`No image project called “${name}”`}
						text="It may have been deleted, or the link is old."
						actions={
							<Button variant="primary" icon="arrow-left" asChild>
								<NavLink href="/docker/images">All images</NavLink>
							</Button>
						}
					/>
				</Card>
			);
		}
		return (
			<Banner kind="error" title="Could not load the image project">
				{messageOf(project.error, "Try again in a moment.")}
			</Banner>
		);
	}
	if (!project.data) {
		return <Skeleton kind="rows" lines={3} />;
	}

	const data = project.data;
	const stale = data.staleStacks;
	const rebuild = async () => {
		setBuilding(true);
		try {
			await trpcClient.imageProjects.build.mutate({ name });
			void queryClient.invalidateQueries({ queryKey: imageBuildsKey(name) });
			toast("Build queued", { kind: "success" });
		} catch (cause) {
			toast.error(`Could not build ${name}`, cause);
		} finally {
			setBuilding(false);
		}
	};

	return (
		<>
			<HeroCard
				back={{ label: "Images", href: "/docker/images" }}
				tile={<Tile icon="package" lg />}
				title={data.name}
				badges={
					data.latest ? (
						<Badge kind="success">Build #{data.latest.number}</Badge>
					) : (
						<Badge>Not built yet</Badge>
					)
				}
				sub={<span className="mono">{localImageRef(data.name, "latest")}</span>}
				// The Builds tab has the Build button of its own (it opens the log of the build): one of them at a time.
				actions={
					tab === "builds" ? null : (
						<Button
							variant="primary"
							icon="wrench"
							loading={building}
							onClick={() => void rebuild()}
						>
							Build
						</Button>
					)
				}
			/>
			{app ? <AppCard app={app} /> : null}
			{data.baseImage?.updateAvailable ? (
				<div className="mt16 dkr-ban">
					<Banner
						kind="info"
						title="Base image updated, rebuild available"
						action={
							<Button
								size="sm"
								variant="primary"
								icon="wrench"
								loading={building}
								onClick={() => void rebuild()}
							>
								Rebuild
							</Button>
						}
					>
						<span className="mono">{data.baseImage.ref}</span> has a newer image
						on this host than the last build used.
					</Banner>
				</div>
			) : null}
			{stale.length > 0 ? (
				<div className="mt16 dkr-ban">
					<Banner
						kind="warn"
						title={
							stale.length === 1
								? "1 stack runs an older build"
								: `${stale.length} stacks run an older build`
						}
						action={
							<Button
								size="sm"
								variant="primary"
								onClick={() => setRedeploying(stale)}
							>
								{`Redeploy ${stale.length} ${stale.length === 1 ? "stack" : "stacks"}`}
							</Button>
						}
					>
						{stale.join(", ")}
					</Banner>
				</div>
			) : null}
			<div className={`dkr-tabs${wide ? "" : " is-pills"}`}>
				<Tabs
					className={wide ? undefined : "is-pills"}
					label="Image project sections"
					value={tab}
					items={IMAGE_TABS.map((t) => ({
						id: t.id,
						label: t.label,
						href: imageProjectHref(data.name, t.id),
					}))}
				/>
			</div>
			<div className={`dkr-body dkr-t-${tab}`} data-tab={tab}>
				{tab === "files" ? <ImageFilesTab project={data} app={app} /> : null}
				{tab === "builds" ? <ImageBuildsTab name={data.name} /> : null}
				{tab === "settings" ? <ImageSettingsTab project={data} /> : null}
			</div>
			{redeploying ? (
				<RedeployStacksDialog
					stacks={redeploying}
					onClose={() => {
						setRedeploying(null);
						void queryClient.invalidateQueries({
							queryKey: imageProjectKey(name),
						});
					}}
				/>
			) : null}
		</>
	);
}
