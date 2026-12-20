-- ===== Desktop view M5: who may open a route =====
-- gateway_route.auth: `none` (anyone who reaches the name, within its access) or `neo` (only a live neo session through the
-- Desktop view: Caddy asks neo to authorise every request). Existing routes stay `none`. owner_kind is not constrained in
-- SQL: the new owner kind `app` (a custom LAN app, 9.11) needs no change here.
ALTER TABLE `gateway_route` ADD `auth` text DEFAULT 'none' NOT NULL;
--> statement-breakpoint
-- stack_exposure.auth: the choice is kept while the name is switched off, so switching it on again never widens it.
ALTER TABLE `stack_exposure` ADD `auth` text DEFAULT 'none' NOT NULL;
