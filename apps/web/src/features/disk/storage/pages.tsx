import { DiskPage } from "../DiskPage";
import { NFS_SECTION, StoragePage, VM_POOL_SECTION } from "./StoragePage";

/** The NAS shares of the old Settings > Storage, as a page of the Disk app. */
export function NasSharesPage() {
	return (
		<DiskPage current="nas">
			<StoragePage sections={[NFS_SECTION]} />
		</DiskPage>
	);
}

/** The VM pool reserve of the old Settings > Storage, as a page of the Disk app. */
export function VmReservePage() {
	return (
		<DiskPage current="reserve">
			<StoragePage sections={[VM_POOL_SECTION]} />
		</DiskPage>
	);
}
