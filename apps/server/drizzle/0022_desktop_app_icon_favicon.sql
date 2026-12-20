-- ===== App icons (milestone AI): the favicon becomes the default icon of a custom app =====
-- Before this, an app that picked no icon was stored with the built-in globe, so a stored globe cannot be told from a
-- chosen one. From here on a stored globe is an explicit choice: the rows that hold it now (all of them are the old
-- default) are rewritten once to the marker for "the app's own icon, and the globe where it has none".
UPDATE `desktop_app` SET `icon` = '{"kind":"favicon"}' WHERE json_extract(`icon`, '$.kind') = 'builtin' AND json_extract(`icon`, '$.name') = 'globe';
