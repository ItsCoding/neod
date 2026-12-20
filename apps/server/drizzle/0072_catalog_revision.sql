ALTER TABLE catalog_app ADD COLUMN upstream_commit text;
--> statement-breakpoint
UPDATE catalog_app SET upstream_commit = (SELECT "commit" FROM catalog_source WHERE catalog_source.source = catalog_app.source);
