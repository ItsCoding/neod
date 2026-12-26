import { NewStackName, type Stack, StackName } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { stackHref } from "@/features/docker/format";
import { stacksKey } from "@/features/docker/queries";
import { isNameConflict, messageOf } from "@/features/docker/useStacks";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";

/** Copies an inline stack (compose file, tags and plain variables; secrets are never copied) under a new name, not deployed. */
export function DuplicateDialog({
	stack,
	onBox,
	open,
	onOpenChange,
}: {
	stack: Stack;
	/** The name of the other box the stack is on: the copy is made there. */
	onBox?: string | undefined;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const queryClient = useQueryClient();
	const go = useGo();
	const [name, setName] = useState(`${stack.name}-copy`);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const parsed = NewStackName.safeParse(name);
	const nameError =
		name === "" || parsed.success
			? undefined
			: StackName.safeParse(name).success
				? `${name} is a page of the Docker section: choose another name.`
				: "Use 2 to 40 lowercase letters, digits and hyphens (not a reserved word).";

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (!parsed.success) return;
		setBusy(true);
		setError(undefined);
		try {
			const [compose, env] = await Promise.all([
				trpcClient.stacks.compose.get.query({ name: stack.name }),
				trpcClient.stacks.env.list.query({ name: stack.name }),
			]);
			await trpcClient.stacks.create.mutate({
				opId: crypto.randomUUID(),
				name: parsed.data,
				...(stack.box ? { box: stack.box } : {}),
				source: { kind: "inline" },
				compose: compose.text,
				tags: stack.tags,
				description: `Copy of ${stack.name}`,
				env: env.vars
					.filter(
						(v) =>
							v.kind === "plain" &&
							!v.withheld &&
							v.value !== null &&
							v.origin === "neo",
					)
					.map((v) => ({
						key: v.key,
						kind: "plain" as const,
						value: v.value ?? "",
					})),
				internal: null,
				publicHostname: null,
				deploy: false,
			});
			void queryClient.invalidateQueries({ queryKey: stacksKey });
			onOpenChange(false);
			go(stackHref(parsed.data));
		} catch (cause) {
			const why = messageOf(cause, "The stack could not be copied.");
			setError(
				neoCode(cause) === "CONFLICT" && isNameConflict(why)
					? `${name} already exists.`
					: why,
			);
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			title={`Duplicate ${stack.name}${onBox ? ` on ${onBox}` : ""}`}
			subtitle="Copies the compose file and the plain variables"
			icon="copy"
			size="sm"
			footer={
				<>
					<Button onClick={() => onOpenChange(false)}>Cancel</Button>
					<Button
						variant="primary"
						type="submit"
						form="duplicate-form"
						disabled={!parsed.success || busy}
						loading={busy}
					>
						Duplicate
					</Button>
				</>
			}
		>
			<form id="duplicate-form" className="stack-16" onSubmit={submit}>
				<Field
					label="New stack name"
					htmlFor="dup-name"
					error={nameError}
					help="Lowercase letters, digits and hyphens."
				>
					<Input
						id="dup-name"
						mono
						value={name}
						invalid={Boolean(nameError)}
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				<p className="help">
					Secrets are not copied: add them to the copy yourself. It is created
					stopped and has no public addresses.
				</p>
				{error ? (
					<Banner kind="error" title="Could not duplicate">
						{error}
					</Banner>
				) : null}
			</form>
		</Dialog>
	);
}
