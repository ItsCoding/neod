#!/bin/bash
# The harness base image ("provisioned-nuc") was provisioned with an older build of this branch, whose migrations were numbered 0049 to 0051 (unlock_attempts,
# vm_backup format/snapshot_id, vm_backup repo_dir). After the merge of main they are 0054 to 0056 (E3c, task A): a database that already has their columns
# makes 0055 fail ("duplicate column"), which no real host has (the branch was never installed; main's database stops at 0053). This puts the base database
# back to what main's 0048 looked like, so that the installer applies 0052 to 0056 on it like on a host that upgrades from main. Run as root, neo stopped.
set -u
db=/var/lib/neo/neo.db
sqlite3 "$db" "select count(*) from pragma_table_info('vm_backup') where name in ('format','snapshot_id','repo_dir');"
sqlite3 "$db" "alter table vm_backup drop column format; alter table vm_backup drop column snapshot_id; alter table vm_backup drop column repo_dir; drop table if exists unlock_attempts; delete from __drizzle_migrations where created_at in (1793500049000, 1793500050000, 1793500051000);"
echo "rc=$?"
sqlite3 "$db" "select count(*) from pragma_table_info('vm_backup') where name in ('format','snapshot_id','repo_dir'); select max(created_at) from __drizzle_migrations;"
