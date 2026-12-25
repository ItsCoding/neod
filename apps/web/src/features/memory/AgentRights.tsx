import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Switch } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { memoryKeys } from "./queries";
import { visible } from "./safe-text";

// Who may use "Agent files": the Assistant unless switched off, a computer only once switched on for it. Switching on asks for
// the password (the server decides; the same step as for what a computer may see).

export function useAgentRights() {
	return useQuery({
		queryKey: memoryKeys.agentRights,
		queryFn: () => trpcClient.memory.agentFiles.rights.query(),
	});
}

/** `device`: a computer; without it, the Assistant. */
function useSetAgentRight() {
	const retry = useRetryAfterConfirm();
	const queryClient = useQueryClient();
	const toast = useToast();
	return async (allowed: boolean, device?: string) => {
		try {
			await retry(() =>
				device
					? trpcClient.memory.agentFiles.setComputer.mutate({ device, allowed })
					: trpcClient.memory.agentFiles.setAssistant.mutate({ allowed }),
			);
			void queryClient.invalidateQueries({ queryKey: memoryKeys.agentRights });
		} catch (cause) {
			if (!isConfirmCancelled(cause))
				toast(errorText(cause), { kind: "error" });
		}
	};
}

const computerLabel = (name: string) =>
	`Claude Code on ${visible(name)} may read and write`;

/** The row of one computer's card. */
export function ComputerAgentRight({ device }: { device: string }) {
	const computer = useAgentRights().data?.computers.find(
		(c) => c.id === device,
	);
	const set = useSetAgentRight();
	if (!computer) return null;
	return (
		<>
			<dt>Agent files</dt>
			<dd>
				<Switch
					label={computerLabel(computer.name)}
					checked={computer.allowed}
					onChange={(event) => void set(event.target.checked, device)}
				/>
			</dd>
		</>
	);
}

/** The card of the settings screen. */
export function AgentRightsCard() {
	const rights = useAgentRights().data;
	const set = useSetAgentRight();
	if (!rights) return null;
	return (
		<section className="card" aria-label="Agent files">
			<div className="card-h">
				<h2 className="card-title">Agent files</h2>
			</div>
			<div className="card-b">
				<Switch
					label="The Assistant may read and write"
					desc="In Files, folder “Agent files” in your home folder. It asks before it writes or deletes."
					checked={rights.assistant}
					onChange={(event) => void set(event.target.checked)}
				/>
				{rights.computers.map((computer) => (
					<Switch
						key={computer.id}
						label={computerLabel(computer.name)}
						desc="Only this folder, through the neod plugin. It asks you in the terminal before it writes or deletes; what it writes can come from any folder there."
						checked={computer.allowed}
						onChange={(event) => void set(event.target.checked, computer.id)}
					/>
				))}
			</div>
		</section>
	);
}
