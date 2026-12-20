-- ===== Assistant: web access (docs/superpowers/specs/2026-11-22-assistant-web-access-design.md) =====
-- assistant_chat.web_granted: the owner gave "Allow for this conversation" for web access (the server tools web_search and
-- web_fetch). 0 or 1. A chat that never had the grant keeps the default 0, so web access stays off for every existing chat.
-- (ALTER TABLE ADD COLUMN is not repeatable in SQLite: the migrator runs this file once, the journal keeps track.)
ALTER TABLE `assistant_chat` ADD COLUMN `web_granted` integer NOT NULL DEFAULT 0;
