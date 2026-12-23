import { type BoxView, HW_COPY, type HwPart, type HwPlan } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatBytes } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import {
	machinesText,
	minutesFor,
	minutesText,
	packagesFor,
	partsInWords,
} from "./model";
import { hwKeys } from "./queries";

/**
 * Asks before a check starts and says what it will do: which parts, how long it takes, what it writes to the disk and which Debian
 * packages it installs first. Starting is critical (the password is confirmed), and agreeing here is the agreement to install.
 */
export function HwConfirm({
	box,
	parts,
	plan,
	onClose,
}: {
	box: BoxView;
	parts: readonly HwPart[];
	plan: HwPlan | undefined;
	onClose: () => void;
}) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const queryClient = useQueryClient();
	const minutes = minutesFor(parts, plan, box);
	const packages = packagesFor(parts, plan);
	const writes = parts.includes("disk") ? (plan?.diskWriteBytes ?? 0) : 0;
	const running = plan?.runningMachines ?? 0;
	return (
		<ConfirmDialog
			open
			title={`Start the check on ${box.name}?`}
			confirmLabel="Start check"
			message={
				<>
					<ul className="bx-ul" style={{ marginTop: 0 }}>
						<li>It tests: {partsInWords(parts)}.</li>
						<li>
							It takes about {minutesText(minutes)}, and {box.name} may be slow
							meanwhile.
						</li>
						{writes > 0 ? (
							<li>
								<b>It writes about {formatBytes(writes)}</b> to the disk in test
								files, then removes them. If you cancel, it removes them too.
							</li>
						) : null}
						{packages.length > 0 ? (
							<li>
								<b>
									It installs {packages.length} small Debian{" "}
									{packages.length === 1 ? "package" : "packages"}
								</b>{" "}
								first: {packages.join(", ")}. They stay on {box.name}{" "}
								afterwards.
							</li>
						) : null}
						{running > 0 && parts.includes("memory") ? (
							<li>
								{machinesText(running)} run on {box.name}. The memory they use
								cannot be tested.
							</li>
						) : null}
					</ul>
					{packages.includes("smartmontools") ? (
						<p className="help" style={{ marginTop: 10 }}>
							{HW_COPY.install}
						</p>
					) : null}
				</>
			}
			onConfirm={async () => {
				const run = await retryAfterConfirm(() =>
					trpcClient.hwcheck.start.mutate({
						box: box.id,
						parts: [...parts],
						disk: "quick",
						installPackages: packages.length > 0,
					}),
				);
				queryClient.setQueryData(hwKeys.run(run.id), run);
				await queryClient.invalidateQueries({
					queryKey: hwKeys.status(box.id),
				});
			}}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		/>
	);
}
