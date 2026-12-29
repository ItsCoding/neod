# A week of a busy server's log, for the power proof (run in the guest as root): week.py LINES >export. Journald's export format, which
# systemd-journal-remote writes into a journal file with these times. One line near the far end is the one the search has to find.
import socket
import sys
import time

lines = int(sys.argv[1])
machine = open("/etc/machine-id").read().strip()
boot = "0123456789abcdef0123456789abcdef"
now = int(time.time() * 1_000_000)
begin = now - int(6.9 * 86_400 * 1_000_000)
# up to an hour ago: what the guest itself wrote stays the newest
step = (now - 3_600_000_000 - begin) // lines
needle = lines // 50
out = sys.stdout
for n in range(lines):
    at = begin + n * step
    message = "power-proof-needle [old] at the far end" if n == needle else f"request {n} done in {n % 97} ms by worker {n % 7}"
    out.write(
        f"__CURSOR=s={boot};i={n + 1:x};b={boot};m={n * step + 1:x};t={at:x};x={n + 1:x}\n"
        f"__REALTIME_TIMESTAMP={at}\n__MONOTONIC_TIMESTAMP={n * step + 1}\n_BOOT_ID={boot}\n_MACHINE_ID={machine}\n"
        f"_HOSTNAME={socket.gethostname()}\n_TRANSPORT=stdout\nPRIORITY={6 if n % 40 else 4}\nSYSLOG_IDENTIFIER=busy-app\n"
        f"_SYSTEMD_UNIT=busy-app.service\n_PID={1000 + n % 50}\nMESSAGE={message}\n\n"
    )
