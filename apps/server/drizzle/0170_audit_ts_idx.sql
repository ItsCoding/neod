-- Settings > Logs: the audit list by a span of time, and the daily removal of its oldest rows, without reading the whole table.
CREATE INDEX IF NOT EXISTS `audit_ts_idx` ON `audit` (`ts`);
