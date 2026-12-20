import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { ConsoleTab } from "@/features/machines/detail/ConsoleTab";
import { useMachineDetail } from "@/features/machines/detail/queries";
import { useWatchMachines } from "@/features/machines/useMachines";
import { useImmersive } from "@/features/native/app-host";
import { neoCode } from "@/lib/errors";

/**
 * The console of one machine on a screen of its own (`/machines/<name>/screen`): the Console tab
 * without the machine page around it, with the screen growing to the window. The title bar of a desktop window, or the
 * navigation bar and dock of the phone, give way while the console is on; its toolbar has Exit, which goes back up.
 */
export function ConsoleWindow({ name }: { name: string }) {
	const detail = useMachineDetail(name);
	useWatchMachines();
	useImmersive(detail.data?.state === "running");

	if (detail.isError) {
		if (neoCode(detail.error) === "NOT_FOUND") {
			return (
				<Empty
					icon="monitor"
					title={`No machine called “${name}”`}
					text="It may have been deleted."
					actions={
						<Button variant="primary" icon="arrow-left" asChild>
							<NavLink href="/machines">All machines</NavLink>
						</Button>
					}
				/>
			);
		}
		return (
			<Banner kind="error" title="Could not load the machine">
				{detail.error instanceof Error
					? detail.error.message
					: "Try again in a moment."}
			</Banner>
		);
	}
	if (!detail.data) return <Skeleton kind="block" />;
	return (
		<div className="mch-cwin">
			<ConsoleTab m={detail.data} layout="window" />
		</div>
	);
}
