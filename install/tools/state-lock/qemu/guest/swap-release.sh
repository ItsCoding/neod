#!/bin/bash
# Replaces the extracted release in /home/user/neo with the tarball /home/user/<name> (argument): the folder phase 1 and install.sh run from.
set -euo pipefail
tar_name="${1:?tarball name}"
rm -rf /home/user/neo
tar -xzf "/home/user/$tar_name" -C /home/user
chown -R user:user /home/user/neo
cat /home/user/neo/VERSION
