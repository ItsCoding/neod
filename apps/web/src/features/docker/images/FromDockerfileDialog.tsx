import { ImageProjectName, localImageRef } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { imageProjectsKey } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";

/** "From Dockerfile": a name makes a project folder with a starter Dockerfile; the page of the project opens next. */
export function FromDockerfileDialog({
	onClose,
	onCreated,
}: {
	onClose: () => void;
	onCreated: (name: string) => void;
}) {
	const queryClient = useQueryClient();
	const [value, setValue] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const name = value.trim();
	const valid = ImageProjectName.safeParse(name).success;
	const problem =
		name !== "" && !valid
			? "Lower case letters and digits, separated by - _ or a dot; 2 to 63 characters."
			: undefined;

	const create = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await trpcClient.imageProjects.create.mutate({ name });
			await queryClient.invalidateQueries({ queryKey: imageProjectsKey });
			onCreated(name);
		} catch (cause) {
			// The server answers a folder it cannot write with a bare "Internal error": say what to check (P-71).
			const text = messageOf(cause, "The project could not be created.");
			setError(
				/^internal error\.?$/i.test(text.trim())
					? "neod could not create the project folder. Check that the projects folder on the host exists and that neod may write to it."
					: text,
			);
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title="From Dockerfile"
			subtitle="A folder with a Dockerfile that neod builds into an image of this host"
			icon="package"
			size="md"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						icon="plus"
						disabled={!valid || busy}
						loading={busy}
						onClick={() => void create()}
					>
						Create
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<Field
					label="Name"
					htmlFor="image-project-name"
					error={problem}
					help="The name of the folder and of the image."
				>
					<Input
						id="image-project-name"
						mono
						icon="package"
						value={value}
						invalid={Boolean(problem)}
						placeholder="my-app"
						onChange={(e) => setValue(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && valid && !busy) void create();
						}}
					/>
				</Field>
				{valid ? (
					<p className="help">
						Stacks use it as{" "}
						<code className="m">{localImageRef(name, "latest")}</code>. Each
						build also gets its own tag, such as{" "}
						<code className="m">{localImageRef(name, "b1")}</code>.
					</p>
				) : null}
				{error ? (
					<Banner kind="error" title="Could not create the project">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
