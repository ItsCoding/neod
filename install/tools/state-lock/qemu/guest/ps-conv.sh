#!/bin/bash
# What the conversion tools are doing right now (run in the guest as root).
ps -eo pid,etime,stat,args | grep -E 'prepare-usb|copy\.sh|rsync|manifest|cryptsetup|find |sha256|getfattr|getfacl|du ' | grep -v grep | cut -c1-200 | head -20
uptime
free -m | sed -n 2p
