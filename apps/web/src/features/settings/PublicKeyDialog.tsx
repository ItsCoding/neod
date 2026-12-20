import { useQuery } from "@tanstack/react-query";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "./format";

/**
 * The public key of one vault key, in full, to read or copy (for example to paste into a server's authorized_keys).
 * Only the public side is asked for; a public key is not a secret, so no login rule applies.
 */
export function PublicKeyDialog({
	name,
	onClose,
}: {
	name: string;
	onClose: () => void;
}) {
	const toast = useToast();
	const key = useQuery({
		queryKey: ["sshKeys", "publicKey", name] as const,
		queryFn: () => trpcClient.sshKeys.publicKey.query({ name }),
	});

	const copy = () =>
		void copyText(key.data ?? "").then(() =>
			toast("Public key copied", { kind: "success", duration: 1500 }),
		);

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={`Public key · ${name}`}
			icon="key"
			size="md"
			footer={
				<>
					<Button onClick={onClose}>Close</Button>
					<Button variant="primary" disabled={!key.data} onClick={copy}>
						Copy
					</Button>
				</>
			}
		>
			{key.isPending ? (
				<Skeleton kind="rows" lines={1} />
			) : key.isError ? (
				<Banner kind="error" title="Could not read the public key">
					{errorText(key.error)}
				</Banner>
			) : (
				<pre
					className="mono t12"
					style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", margin: 0 }}
				>
					{key.data}
				</pre>
			)}
		</Dialog>
	);
}
