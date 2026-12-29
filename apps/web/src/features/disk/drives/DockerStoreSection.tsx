import type { DockerPlace, DockerStoreView } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Checkbox, Field, Select } from "@/components/ui/fields";
import { SectionHead } from "@/components/ui/page-header";
import { Progress } from "@/components/ui/progress";
import { Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";
import { formatSize } from "../format";
import {
	aboutText,
	DOCKER_STORE_KEY,
	showsDockerStore,
	useDockerStore,
} from "./docker-store";

/** Which disk Docker's images are on, the move to another one, and the old copy it leaves. Only on a server with a data disk. */
export function DockerStoreSection() {
	const store = useDockerStore();
	const queryClient = useQueryClient();
	const toast = useToast();
	const [moving, setMoving] = useState(false);
	const [leaving, setLeaving] = useState(false);
	const [deleting, setDeleting] = useState<
		DockerStoreView["copies"][number] | null
	>(null);
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: DOCKER_STORE_KEY });
	const view = store.data;
	const { job } = useWatchJob(view?.jobId, {
		invalidate: [DOCKER_STORE_KEY],
		onDone: (ended) => {
			if (ended.state === "succeeded")
				toast("Docker's images were moved", { kind: "success" });
			else
				toast.error(
					"Docker's images were not moved",
					new Error(ended.message || "The move did not finish."),
				);
		},
	});
	if (!view || !showsDockerStore(view)) return null;

	const size = view.bytes === null ? null : formatSize(view.bytes);
	return (
		<section aria-label="Docker's images" className="dsk-store">
			<SectionHead title="Docker's images" />
			{view.diskGone ? (
				<Banner
					kind="error"
					title="Docker does not run"
					action={
						<Button size="sm" onClick={() => setLeaving(true)}>
							Use the system disk again…
						</Button>
					}
				>
					{`${view.held ?? "The disk with Docker's images is not connected"}. Connect the disk and all apps start again. If it is broken, go back to the system disk.`}
				</Banner>
			) : null}
			<Card>
				<div className="list">
					<div className="lrow">
						<Tile icon="layers" />
						<div className="name-2">
							<b>{view.placeName}</b>
							<span>
								{[size, "images, layers and build cache"]
									.filter(Boolean)
									.join(" · ")}
							</span>
						</div>
						{view.jobId || view.diskGone ? null : (
							<div className="lrow-trail">
								<Button
									size="sm"
									icon="hard-drive"
									disabledReason={view.held ?? view.refused ?? undefined}
									onClick={() => setMoving(true)}
								>
									Move…
								</Button>
							</div>
						)}
					</div>
					{view.jobId ? (
						<div className="dsk-store-move">
							<Progress
								value={job?.progress ?? 0}
								max={100}
								indeterminate={job?.progress == null}
								label={
									job?.steps.find((s) => s.state === "running")?.label ??
									"Moving"
								}
								right={job?.message ?? ""}
							/>
							<p className="dim t12">All apps start again when this is done.</p>
						</div>
					) : null}
					{view.copies.map((copy) => (
						<div className="lrow" key={copy.place}>
							<Tile icon="archive" />
							<div className="name-2">
								<b>Old copy on {copy.name}</b>
								<span>
									{[
										copy.bytes === null ? null : formatSize(copy.bytes),
										"not used",
									]
										.filter(Boolean)
										.join(" · ")}
								</span>
							</div>
							<div className="lrow-trail">
								<Button
									size="sm"
									variant="danger"
									aria-label={`Delete the old copy on ${copy.name}`}
									disabledReason={
										view.jobId ? "Docker's images are being moved" : undefined
									}
									onClick={() => setDeleting(copy)}
								>
									Delete the old copy
								</Button>
							</div>
						</div>
					))}
				</div>
			</Card>
			{moving ? (
				<MoveDialog
					view={view}
					onClose={() => setMoving(false)}
					onStarted={() => {
						setMoving(false);
						void refresh();
					}}
				/>
			) : null}
			{leaving && view.loss ? (
				<LeaveDialog
					loss={view.loss}
					onClose={() => setLeaving(false)}
					onDone={() => void refresh()}
				/>
			) : null}
			{deleting ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setDeleting(null)}
					title="Delete the old copy?"
					danger
					confirmLabel="Delete the old copy"
					message={
						deleting.place === "system" && view.place !== "system"
							? `The copy in ${deleting.path} is deleted for good. Docker does not use it. Without it, neod has to fetch every image again should ${view.placeName} ever fail.`
							: `The copy in ${deleting.path} on ${deleting.name} is deleted for good. Docker does not use it.`
					}
					onConfirm={async () => {
						await trpcClient.disk.docker.removeCopy.mutate({
							place: deleting.place,
						});
						toast("Old copy deleted", { kind: "success" });
						void refresh();
					}}
				/>
			) : null}
		</section>
	);
}

function MoveDialog({
	view,
	onClose,
	onStarted,
}: {
	view: DockerStoreView;
	onClose: () => void;
	onStarted: () => void;
}) {
	const [to, setTo] = useState<DockerPlace | "">(
		view.places.find((p) => p.refused === null)?.place ?? "",
	);
	const [stopApps, setStopApps] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const target = view.places.find((p) => p.place === to);
	const toData = to !== "system";

	async function start() {
		if (!to) return;
		setBusy(true);
		setError(null);
		try {
			await trpcClient.disk.docker.move.mutate({ to, stopApps: true });
			onStarted();
		} catch (failure) {
			setError(errorText(failure));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Move Docker's images"
			subtitle={`From ${view.placeName}`}
			icon="layers"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={busy}
						disabledReason={
							!target
								? "There is no other disk they could go to now."
								: (target.refused ??
									(stopApps
										? undefined
										: "Tick the box: every app stops for this."))
						}
						onClick={() => void start()}
					>
						Move
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<Field label="Move to" htmlFor="docker-store-to">
					<Select
						id="docker-store-to"
						value={to}
						onChange={(event) => setTo(event.target.value as DockerPlace)}
						options={[
							...(to === "" ? [{ value: "", label: "Choose a disk" }] : []),
							...view.places.map((p) => ({
								value: p.place,
								label:
									p.freeBytes === null
										? p.name
										: `${p.name} · ${formatSize(p.freeBytes)} free`,
								disabled: p.refused !== null,
							})),
						]}
					/>
				</Field>
				{view.places
					.filter((p) => p.refused !== null)
					.map((p) => (
						<p className="dim t12" key={p.place}>
							{p.name}: {p.refused}
						</p>
					))}
				<ul className="dsk-points">
					<li>
						Every app on this server is off while the images are copied
						{view.seconds === null
							? "."
							: `: ${aboutText(view.seconds)}, longer on a slow disk.`}
					</li>
					{target && toData ? (
						<>
							<li>
								From then on Docker needs {target.name}. If that disk fails or
								is unplugged, no app runs until it is back or you go back to the
								system disk.
							</li>
							{target.encrypted ? null : (
								<li>
									{target.name} is not encrypted: what is in the images and
									layers can be read by anyone who has the disk.
								</li>
							)}
						</>
					) : null}
					<li>
						Volumes and the folders of your stacks stay where they are. The old
						copy stays until you delete it.
					</li>
				</ul>
				<Checkbox
					label="Stop every app for this"
					desc="The ones that run now are started again afterwards."
					checked={stopApps}
					onChange={(event) => setStopApps(event.target.checked)}
				/>
				{error ? (
					<Banner kind="error" title="The move did not start">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

function LeaveDialog({
	loss,
	onClose,
	onDone,
}: {
	loss: NonNullable<DockerStoreView["loss"]>;
	onClose: () => void;
	onDone: () => void;
}) {
	const toast = useToast();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function leave() {
		setBusy(true);
		setError(null);
		try {
			const { used } = await trpcClient.disk.docker.useSystem.mutate();
			toast(
				used === "old"
					? "Docker runs on the system disk again"
					: "Docker runs again. neod makes your apps again from their stacks",
				{ kind: "success" },
			);
			onDone();
			onClose();
		} catch (failure) {
			setError(errorText(failure));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Use the system disk again"
			icon="layers"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button variant="danger" loading={busy} onClick={() => void leave()}>
						Use the system disk
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<p>
					{loss.oldCopy
						? "The copy from before the move is still on the system disk and fits your apps. Docker starts with it."
						: "Docker starts with no images on the system disk. neod fetches the images of your stacks again and makes their apps from their files. That needs the internet and can take a while."}
				</p>
				<p>
					Volumes and the folders of your stacks are not touched.
					{loss.oldCopy
						? null
						: " A volume without a name stays with the app of a stack; a container you make again by hand starts with a new, empty one."}
				</p>
				{loss.oldCopy ? null : (
					<p>
						Fetched images can be newer than the ones your apps ran with (a name
						such as :latest or postgres:17 moves on), and a newer one may change
						an app's data.
					</p>
				)}
				<div>
					<b>What is lost</b>
					<ul className="dsk-points">
						<li>
							{loss.oldCopy
								? "What an app wrote outside its volumes since the move"
								: "What an app wrote outside its volumes"}
						</li>
						{loss.oldCopy ? (
							<li>Images fetched or built since the move</li>
						) : (
							<>
								<li>
									{loss.builtHere.length > 0
										? `Images built on this server, such as ${loss.builtHere.join(", ")}. Build them again.`
										: "Images built on this server, if there were any"}
								</li>
								<li>
									{loss.byHand.length > 0
										? `Containers that belong to no stack: ${loss.byHand.join(", ")}. Make them again by hand.`
										: "Containers that belong to no stack, if there were any"}
								</li>
							</>
						)}
					</ul>
				</div>
				<p>
					Should the disk come back later, what is on it shows here as an old
					copy. neod does not put the two together.
				</p>
				{error ? (
					<Banner kind="error" title="That did not work">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
