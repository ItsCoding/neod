import type { StackDetail } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { CodeBlock } from "@/components/ui/code-block";
import { Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { messageOf } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";

type Part = "override" | "merged";

/** "What gets deployed": two read-only texts of the last successful deploy, as its files hold them. */
export function DeployedDialog({
	stack,
	open,
	onOpenChange,
}: {
	stack: StackDetail;
	open: boolean;
	onOpenChange(open: boolean): void;
}) {
	const [part, setPart] = useState<Part>("override");
	const view = useQuery({
		queryKey: ["docker", "deployed", stack.name],
		queryFn: () => trpcClient.stacks.deployedView.query({ name: stack.name }),
		enabled: open,
		staleTime: 0,
		retry: false,
	});

	const body = () => {
		if (view.isError)
			return (
				<Banner
					kind="error"
					title="Could not read what was deployed"
					action={<RetryButton onClick={() => void view.refetch()} />}
				>
					{messageOf(view.error)}
				</Banner>
			);
		if (!view.data) return <Skeleton kind="rows" lines={6} />;
		const { override, merged } = view.data;
		if (override === null)
			return (
				<Empty
					icon="rocket"
					title="Not deployed yet"
					text="Deploy the stack once to see what it runs."
				/>
			);
		const text = part === "override" ? override : merged;
		return (
			<div className="stack-16">
				<Segmented
					label="What to show"
					size="md"
					value={part}
					onValueChange={(v) => setPart(v as Part)}
					options={[
						{ value: "override", label: "neod's additions" },
						{ value: "merged", label: "Merged" },
					]}
				/>
				{text === null ? (
					<p className="muted" style={{ fontSize: 13 }}>
						{view.data.mergeFailed
							? "The last deploy could not make the merged result. It needs Docker Compose 2.35 or newer; the deploy log says why."
							: "Deploy once to see the merged result."}
					</p>
				) : (
					<CodeBlock key={part} code={text} lang="yaml" maxHeight={420} />
				)}
			</div>
		);
	};

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			title="What gets deployed"
			subtitle="The last successful deploy. Changes made since then are not shown."
			icon="rocket"
			size="lg"
			phone="full"
		>
			{body()}
		</Dialog>
	);
}
