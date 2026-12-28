import { useQuery } from "@tanstack/react-query";
import { Banner } from "@/components/ui/banner";
import { Skeleton } from "@/components/ui/empty";
import { filesRestorePlanKey } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { visible } from "@/features/memory/safe-text";
import { trpcClient } from "@/lib/trpc";

function PlanGroup({ title, paths }: { title: string; paths: string[] }) {
	if (paths.length === 0) return null;
	return (
		<section className="dkr-fplan-group">
			<div>
				<b>{title}</b> <span className="dim">({paths.length})</span>
			</div>
			<ul className="mono">
				{paths.map((path) => (
					<li key={path}>{visible(path)}</li>
				))}
			</ul>
		</section>
	);
}

/**
 * What a rollback to `rev` does to the stack's files (the server's dry run), or why it leaves them alone. The rollback dialog and
 * the Assistant's approval card of `stack_rollback` with `restoreFiles` show it.
 */
export function FilesPlan({ name, rev }: { name: string; rev: number }) {
	const plan = useQuery({
		queryKey: filesRestorePlanKey(name, rev),
		queryFn: () => trpcClient.stacks.filesRestorePlan.query({ name, rev }),
		retry: false,
	});
	if (plan.isPending) return <Skeleton lines={2} />;
	if (plan.isError) {
		return (
			<Banner kind="warn" title="Could not check which files would change">
				{messageOf(plan.error)}
			</Banner>
		);
	}
	const data = plan.data;
	if (!data.versioned) {
		return (
			<Banner kind="info" title="The files are left as they are">
				{data.note ?? "This revision has no file snapshot."}
			</Banner>
		);
	}
	const listed = data.replace.length + data.create.length + data.delete.length;
	if (data.total === 0) {
		return (
			<p className="muted" style={{ fontSize: 13 }}>
				The files already match this revision.
			</p>
		);
	}
	return (
		<div className="dkr-fplan">
			<PlanGroup title="Will be replaced" paths={data.replace} />
			<PlanGroup title="Will be created" paths={data.create} />
			<PlanGroup title="Will be deleted" paths={data.delete} />
			{data.total > listed ? (
				<p className="dim">and {data.total - listed} more</p>
			) : null}
			<p className="muted" style={{ fontSize: 13 }}>
				Bind-mounted data, compose.yaml and .env are not touched. A copy of the
				current files is kept for 7 days.
			</p>
		</div>
	);
}
