#!/bin/bash
# Gives the installed neo the content of the NUC (S1): NAS share "secretshare" (mnt-neo-secretshare.mount, the NFS "NAS" VM at 192.168.77.1), the Docker
# backup repository on it, two stacks with volumes (secretstack, secretstack2), a libvirt machine "secretvm" (defined, never started), successful backups
# of both stacks and of the machine. Run in the guest as root after owner-setup.sh. Safe to run again (it skips what exists).
set -uo pipefail
API=(/opt/neo/node/bin/node /root/harness/neoapi.mjs)
api() { "${API[@]}" "$@"; }
say() { printf '==> %s\n' "$*"; }
job() { # JSON of a mutation that returns a job id -> waits
	local id
	id="$(printf '%s' "$1" | grep -Eo '"jobId":"[^"]+"' | head -n 1 | cut -d'"' -f4)"
	[ -n "$id" ] || { echo "no job in: $1" >&2; return 1; }
	api job "$id" "${2:-900}" | cut -c1-400
}

say "the NAS share secretshare (NFS v3)"
if ! systemctl cat mnt-neo-secretshare.mount >/dev/null 2>&1; then
	api mutate storage.mounts.add '{"spec":{"name":"secretshare","server":"192.168.77.1","export":"/export","version":"3","readOnly":false},"purposes":["backups"]}' | cut -c1-300
fi
findmnt /mnt/neo/secretshare >/dev/null 2>&1 || ls /mnt/neo/secretshare >/dev/null 2>&1 || true
findmnt -no SOURCE,FSTYPE,OPTIONS /mnt/neo/secretshare | cut -c1-200

say "the Docker backup repository"
api mutate backups.docker.update '{"target":{"mount":"secretshare","folder":"neo-backups/docker"}}' | cut -c1-200
api mutate backups.docker.initRepository '{}' | sed 's/"password":"[^"]*"/"password":"..."/' | cut -c1-300

mkstack() { # name volume1 volume2
	local name="$1" compose
	compose="$(printf '%s\n' 'services:' '  web:' '    image: busybox:1.37' '    restart: unless-stopped' "    command: sh -c 'touch /data/up; sleep 86400'" '    volumes:' '      - data:/data' '      - bulk:/bulk' 'volumes:' '  data: {}' '  bulk: {}')"
	say "stack $name"
	api mutate stacks.create "$(jq -nc --arg n "$name" --arg c "$compose" '{opId:"auto",name:$n,source:{kind:"inline"},compose:$c,tags:[],description:"",env:[],internal:null,publicHostname:null,deploy:false}')" | cut -c1-200
	job "$(api mutate stacks.deploy "$(jq -nc --arg n "$name" '{name:$n,opId:"auto",acknowledge:[]}')")" 900
}
mkstack secretstack
mkstack secretstack2

say "data in the volumes and project folders"
for s in secretstack secretstack2; do
	echo "project note of $s" >"/srv/stacks/$s/note.txt"
	docker run --rm --network none -v "${s}_data:/d" busybox:1.37 sh -c "echo 'data of $s' > /d/file; dd if=/dev/urandom of=/d/blob bs=1M count=3 2>/dev/null"
done

say "the machine secretvm (defined, never started)"
if ! virsh dominfo secretvm >/dev/null 2>&1; then
	virsh vol-create-as neo-vms secretvm-disk0.qcow2 64M --format qcow2
	cat >/var/tmp/secretvm.xml <<'EOT'
<domain type='qemu'>
  <name>secretvm</name>
  <memory unit='MiB'>128</memory>
  <vcpu>1</vcpu>
  <os><type arch='x86_64' machine='q35'>hvm</type><boot dev='hd'/></os>
  <devices>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2'/>
      <source file='/var/lib/libvirt/images/neo-vms/secretvm-disk0.qcow2'/>
      <target dev='vda' bus='virtio'/>
    </disk>
  </devices>
</domain>
EOT
	virsh define /var/tmp/secretvm.xml
	rm -f /var/tmp/secretvm.xml
fi
virsh dominfo secretvm | head -4

say "Docker backups of both stacks"
for s in secretstack secretstack2; do
	job "$(api mutate backups.docker.runNow "{\"stack\":\"$s\",\"opId\":\"auto\"}")" 900
done

say "a VM backup of secretvm"
job "$(api mutate backups.machine.run '{"name":"secretvm","target":{"mount":"secretshare","folder":"neo-backups/vms"}}')" 1200
api query backups.docker.get | cut -c1-400
