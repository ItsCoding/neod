-- ===== VM publishing: a public name can belong to a machine =====
-- public_hostname.machine_id: the UUID of the machine a `kind = 'machine'` name belongs to (null for every other kind). The name
-- stores no upstream: the tunnel route is built from the machine's web address (its gateway route) every time.
ALTER TABLE `public_hostname` ADD `machine_id` text;
