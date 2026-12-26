import {
	BuildArgs,
	DockerfilePath,
	IMAGE_PROJECTS,
	type ImageProject,
	localImageRef,
	WITHHELD,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { DONE } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { FullAccessOnly } from "@/features/access/FullAccessOnly";
import { imageProjectKey, imageProjectsKey } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { useReplace } from "@/features/machines/chrome";
import { trpcClient } from "@/lib/trpc";
import { useFollowing } from "@/lib/use-following";
import { useKeepMounted } from "@/lib/window";

export const BUILD_ARGS_NOTE =
	"Build args are visible in the image history. Do not put secrets here.";

/** A name or value that looks like a secret: the tab warns, the owner decides. */
export function looksLikeSecret(name: string, value: string): boolean {
	return (
		/KEY|TOKEN|SECRET|PASSWORD/i.test(name) ||
		/^[A-Za-z0-9+/=]{20,}$/.test(value)
	);
}

type Row = { name: string; value: string };

const rowsOf = (args: Record<string, string>): Row[] =>
	Object.entries(args).map(([name, value]) => ({ name, value }));

/** Dockerfile path, build args and deleting the project. */
export function ImageSettingsTab({ project }: { project: ImageProject }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	// What is read again shows in what was not typed in; typed fields stay.
	const form = useFollowing({
		dockerfile: project.dockerfile,
		rows: rowsOf(project.buildArgs),
	});
	const { dockerfile } = form.value;
	const setDockerfile = (next: string) =>
		form.set((v) => ({ ...v, dockerfile: next }));
	// A row kept from a time its value was not shown takes the value the server says now: the form never saves the placeholder.
	const filled = (list: Row[]) =>
		project.withheld
			? list
			: list.map((r) =>
					r.value === WITHHELD
						? { ...r, value: project.buildArgs[r.name] ?? "" }
						: r,
				);
	const rows = filled(form.value.rows);
	const setRows = (update: (previous: Row[]) => Row[]) =>
		form.set((v) => ({ ...v, rows: update(filled(v.rows)) }));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [deleting, setDeleting] = useState(false);

	const args = Object.fromEntries(
		rows
			.filter((r) => r.name.trim() !== "")
			.map((r) => [r.name.trim(), r.value]),
	);
	const parsedArgs = BuildArgs.safeParse(args);
	const parsedPath = DockerfilePath.safeParse(dockerfile.trim());
	const duplicate =
		Object.keys(args).length < rows.filter((r) => r.name.trim() !== "").length;
	const valid = parsedArgs.success && parsedPath.success && !duplicate;
	const dirty =
		dockerfile.trim() !== project.dockerfile ||
		JSON.stringify(args) !== JSON.stringify(project.buildArgs);
	useKeepMounted(dirty);

	const change = (at: number, patch: Partial<Row>) =>
		setRows((prev) => prev.map((r, i) => (i === at ? { ...r, ...patch } : r)));

	const save = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await trpcClient.imageProjects.update.mutate({
				name: project.name,
				dockerfile: dockerfile.trim(),
				buildArgs: args,
			});
			form.saved(form.value, {
				dockerfile: dockerfile.trim(),
				rows: rowsOf(args),
			});
			await queryClient.invalidateQueries({ queryKey: imageProjectsKey });
			toast("Settings saved", {
				kind: "success",
				sub: "They apply to the next build",
			});
		} catch (cause) {
			setError(messageOf(cause, "The settings could not be saved."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="stack-16">
			<Card>
				<div className="stack-16">
					<Field
						label="Dockerfile"
						htmlFor="image-dockerfile"
						help="The path of the Dockerfile in the project folder. The folder is the build context."
						error={
							parsedPath.success
								? undefined
								: "That is not a path in the folder."
						}
					>
						<Input
							id="image-dockerfile"
							mono
							icon="file-text"
							value={dockerfile}
							invalid={!parsedPath.success}
							onChange={(e) => setDockerfile(e.target.value)}
						/>
					</Field>
					<div className="field">
						<span className="label">Build args</span>
						<p className="help">{BUILD_ARGS_NOTE}</p>
						{project.withheld ? (
							<FullAccessOnly>
								Their values are shown only with full access.
							</FullAccessOnly>
						) : null}
						{rows.map((row, at) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place; there is no id
							<div key={at} className="stack-8">
								<div className="dkr-argrow">
									<Input
										mono
										aria-label={`Build arg name ${at + 1}`}
										placeholder="NAME"
										value={row.name}
										onChange={(e) => change(at, { name: e.target.value })}
									/>
									<Input
										mono
										aria-label={`Build arg value ${at + 1}`}
										placeholder={project.withheld ? "not shown" : "value"}
										disabled={project.withheld}
										value={project.withheld ? "" : row.value}
										onChange={(e) => change(at, { value: e.target.value })}
									/>
									<Button
										size="sm"
										icon="x"
										iconOnly
										aria-label={`Remove build arg ${at + 1}`}
										onClick={() =>
											setRows((prev) => prev.filter((_, i) => i !== at))
										}
									/>
								</div>
								{looksLikeSecret(row.name, row.value) ? (
									<p className="help">
										<Icon name="alert-triangle" size="sm" /> This looks like a
										secret. Anyone who can read the image can read it.
									</p>
								) : null}
							</div>
						))}
						<div>
							<Button
								size="sm"
								icon="plus"
								disabled={rows.length >= IMAGE_PROJECTS.MAX_BUILD_ARGS}
								onClick={() =>
									setRows((prev) => [...prev, { name: "", value: "" }])
								}
							>
								Add arg
							</Button>
						</div>
						{!parsedArgs.success || duplicate ? (
							<p className="err">
								{duplicate
									? "Each build arg name can be used once."
									: "Names are letters, digits and _, and start with a letter or _; values have no line breaks."}
							</p>
						) : null}
					</div>
					{error ? (
						<Banner kind="error" title="Could not save">
							{error}
						</Banner>
					) : null}
					<ChangedMeanwhile show={form.meanwhile} onLoad={form.load} />
					<div>
						<Button
							variant="primary"
							disabled={!valid || !dirty || busy || project.withheld}
							loading={busy}
							onClick={() => void save()}
						>
							Save
						</Button>
					</div>
				</div>
			</Card>
			<Card>
				<div className="stack-16">
					<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
						Deleting the project removes its folder with the Dockerfile and its
						build history, and the images neod built from it. A stack that uses
						the image must be changed first.
					</p>
					<div>
						<Button
							variant="danger"
							icon="trash"
							onClick={() => setDeleting(true)}
						>
							Delete project…
						</Button>
					</div>
				</div>
			</Card>
			{deleting ? (
				<DeleteDialog project={project} onClose={() => setDeleting(false)} />
			) : null}
		</div>
	);
}

function DeleteDialog({
	project,
	onClose,
}: {
	project: ImageProject;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const replace = useReplace();
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const remove = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await trpcClient.imageProjects.delete.mutate({ name: project.name });
			queryClient.removeQueries({ queryKey: imageProjectKey(project.name) });
			void queryClient.invalidateQueries({ queryKey: imageProjectsKey });
			toast(`${project.name} deleted`, { kind: "success" });
			onClose();
			replace("/docker/images", DONE);
		} catch (cause) {
			setError(messageOf(cause, "The project could not be deleted."));
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={`Delete ${project.name}?`}
			icon="trash"
			tone="bad"
			size="sm"
			footer={
				<>
					<Button disabled={busy} onClick={onClose}>
						Cancel
					</Button>
					<Button
						variant="danger"
						solid
						disabled={typed.trim() !== project.name || busy}
						loading={busy}
						onClick={() => void remove()}
					>
						Delete project
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
					This deletes the folder{" "}
					<code className="m">{`${IMAGE_PROJECTS.FOLDER}/${project.name}`}</code>{" "}
					with the Dockerfile and every build of it, and removes the tags{" "}
					<code className="m">{localImageRef(project.name, "*")}</code> from
					this host.
				</p>
				<div className="field">
					<label className="label" htmlFor="image-delete-confirm">
						Type <code className="m">{project.name}</code> to confirm
					</label>
					<input
						id="image-delete-confirm"
						className="control mono"
						value={typed}
						autoComplete="off"
						onChange={(e) => setTyped(e.target.value)}
					/>
				</div>
				{error ? (
					<Banner kind="error" title="Could not delete">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
