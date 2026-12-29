# Hardware of a virtual machine

What the **Hardware** tab of a machine shows and does not explain itself.

## Memory the machine frees

Memory that programs inside a machine free goes back to the host, if the machine's system reports it (libvirt calls it free page
reporting, `freePageReporting='on'` on the memory balloon). New machines have it from the start. Machines that were there before
get it from neod in their saved definition; it counts after the machine was off and on again, and neod restarts nothing for it.
A restart from inside the machine is not enough, because the machine's process on the host stays the same. The Hardware tab says
under **Memory** which of the two it is. Only free memory goes back: what the guest keeps as **file cache** stays with the
machine, because the guest counts it as used until it needs the room, so a machine that has read many files still looks large on
the host.

Which systems report it:

- **Linux 5.7 or newer** does. An older Linux does not: its free memory stays with the machine until it is turned off.
- **Windows** does not yet: the balloon driver of virtio-win has no free page reporting (December 2026;
  [request 899](https://github.com/virtio-win/kvm-guest-drivers-windows/issues/899)). The setting does no harm there, and it counts once a
  driver knows it.

To check it, look at how much memory the machine's process has on the host, use some memory inside the machine, and look again a few
seconds after it is free:

```sh
# on the host (KiB); replace debian-01 by the machine's name
ps -o rss= -p "$(pgrep -f 'guest=debian-01,')"
# inside a Linux machine: takes 2 GB for a moment and frees them (use less than the machine has free)
head -c 2G /dev/zero | tail > /dev/null
```

The number rises while the second command runs and falls again after it. To see how much is file cache, run `free -m` inside the
machine (`buff/cache`); `sync; echo 3 > /proc/sys/vm/drop_caches` as root there empties it once.

### Machines neod leaves alone

The Hardware tab gives the reason for such a machine, and its Logs tab says it once. neod's own log has the same line: on the first
server `journalctl -u neo | grep 'stays with it while it runs'` lists the machines of both servers.

neod does not touch a definition that says `freePageReporting='off'`: write that with `virsh edit <name>` to keep freed memory
with a machine. It also leaves a machine without a virtio memory balloon, one with parts in its definition that neod does not
write itself, one whose name another computer uses too, and every machine on a host whose libvirt is older than 6.9 or whose
QEMU is older than 5.1. And it leaves machines where freed memory could not go back anyway: with a device of the host passed
through, with locked memory, or with huge pages. While a job, a move, a backup, a restore or a snapshot works on a machine, neod
waits; it looks again every 15 minutes. A snapshot from before the change brings the older definition back with it, and neod
adds the setting again. Snapshots with memory work with it. A machine whose memory was saved while the host was off goes on as
it was; the setting counts after the machine was turned off and on after that.

Sources: [libvirt, memory balloon device](https://libvirt.org/formatdomain.html#memory-balloon-device);
[Linux, free page reporting](https://docs.kernel.org/mm/free_page_reporting.html);
[madvise(2)](https://man7.org/linux/man-pages/man2/madvise.2.html) (locked pages);
[QEMU 10.0, `virtio-balloon.c`](https://gitlab.com/qemu-project/qemu/-/blob/v10.0.0/hw/virtio/virtio-balloon.c)
(`virtio_balloon_inhibited`: passthrough, postcopy and background snapshots; `virtio_balloon_handle_report`: huge pages);
[libvirt 11.3, `qemu_snapshot.c`](https://gitlab.com/libvirt/libvirt/-/blob/v11.3.0/src/qemu/qemu_snapshot.c) (what a restore of a
snapshot with memory compares).
