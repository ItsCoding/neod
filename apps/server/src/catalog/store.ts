// The catalog's tables. A refresh replaces a source's apps in one transaction; `first_seen` stays with an app.

import type { CatalogApp, CatalogKey, CatalogSource } from "@neo/shared";
import { and, count, eq, notExists, notInArray } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { catalogApp, catalogSource, stack, stackOrigin } from "../db/schema.js";

export type AppRow = typeof catalogApp.$inferSelect;
export type SourceRow = typeof catalogSource.$inferSelect;
export type OriginRow = typeof stackOrigin.$inferSelect;
export type FailedTemplate = SourceRow["failed"][number];

export class CatalogStore {
	constructor(private readonly db: Db) {}

	source(source: CatalogSource): SourceRow | null {
		return (
			this.db
				.select()
				.from(catalogSource)
				.where(eq(catalogSource.source, source))
				.get() ?? null
		);
	}

	pruneDisabled(enabled: CatalogSource[]) {
		this.db.transaction((tx) => {
			const off = notInArray(catalogApp.source, enabled);
			tx.delete(catalogApp)
				.where(
					and(
						off,
						notExists(
							tx
								.select({ key: stackOrigin.key })
								.from(stackOrigin)
								.where(eq(stackOrigin.key, catalogApp.key)),
						),
					),
				)
				.run();
			tx.update(catalogApp).set({ removed: true }).where(off).run();
			tx.delete(catalogSource)
				.where(notInArray(catalogSource.source, enabled))
				.run();
		});
	}
	activeCount(source?: CatalogSource) {
		return (
			this.db
				.select({ n: count() })
				.from(catalogApp)
				.where(
					and(
						eq(catalogApp.removed, false),
						source ? eq(catalogApp.source, source) : undefined,
					),
				)
				.get()?.n ?? 0
		);
	}
	apps(): AppRow[] {
		return this.db.select().from(catalogApp).all();
	}

	app(key: CatalogKey): AppRow | null {
		return (
			this.db.select().from(catalogApp).where(eq(catalogApp.key, key)).get() ??
			null
		);
	}

	replace(o: {
		source: CatalogSource;
		commit: string;
		apps: CatalogApp[];
		failed: FailedTemplate[];
		now: number;
	}): void {
		this.db.transaction((tx) => {
			const before = new Map(
				tx
					.select({ key: catalogApp.key, firstSeen: catalogApp.firstSeen })
					.from(catalogApp)
					.where(eq(catalogApp.source, o.source))
					.all()
					.map((r) => [r.key, r.firstSeen]),
			);
			const first = !tx
				.select({ at: catalogSource.fetchedAt })
				.from(catalogSource)
				.where(eq(catalogSource.source, o.source))
				.get()?.at;
			tx.update(catalogApp)
				.set({ removed: true })
				.where(eq(catalogApp.source, o.source))
				.run();
			for (const failure of o.failed) {
				// the key the service recorded; stores written before it was recorded are read from the file name
				const key =
					failure.key ??
					o.source +
						"." +
						(o.source === "coolify"
							? failure.file.replace(/\.ya?ml$/, "")
							: failure.file.replaceAll(".", "-")
						).toLowerCase();
				if (before.has(key))
					tx.update(catalogApp)
						.set({ removed: false })
						.where(eq(catalogApp.key, key))
						.run();
			}
			for (const app of o.apps) {
				const row = {
					key: app.key,
					upstreamCommit: o.commit,
					source: o.source,
					manifest: app,
					firstSeen: before.get(app.key) ?? (first ? 0 : o.now),
					removed: false,
				};
				tx.insert(catalogApp)
					.values(row)
					.onConflictDoUpdate({ target: catalogApp.key, set: row })
					.run();
			}
			const source = {
				source: o.source,
				commit: o.commit,
				fetchedAt: o.now,
				error: null,
				failed: o.failed,
			};
			tx.insert(catalogSource)
				.values(source)
				.onConflictDoUpdate({ target: catalogSource.source, set: source })
				.run();
		});
	}

	setError(
		source: CatalogSource,
		error: string,
		failed: FailedTemplate[] = [],
	): void {
		this.db
			.insert(catalogSource)
			.values({ source, error, failed })
			.onConflictDoUpdate({
				target: catalogSource.source,
				set: { error, failed },
			})
			.run();
	}

	/** The origin of each stack that still exists. */
	installed(): OriginRow[] {
		return this.db
			.select({ origin: stackOrigin })
			.from(stackOrigin)
			.innerJoin(stack, eq(stack.id, stackOrigin.stackId))
			.all()
			.map((r) => r.origin);
	}

	origin(stackId: string): OriginRow | null {
		return (
			this.db
				.select()
				.from(stackOrigin)
				.where(eq(stackOrigin.stackId, stackId))
				.get() ?? null
		);
	}

	addOrigin(row: OriginRow): void {
		this.db.insert(stackOrigin).values(row).run();
	}

	removeOrigin(stackId: string): void {
		this.db.delete(stackOrigin).where(eq(stackOrigin.stackId, stackId)).run();
	}
}
