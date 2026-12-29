"""Resets the guest of the data disks proof the moment something is true, without a flush: what was not on its disks is lost.

    cut-when.py CONDITION [SECONDS [kill|docker]]     looks every millisecond; SECONDS: how long after that the power goes;
                                               kill: only neod is killed, the guest goes on; docker: Docker restarts

A condition is an expression over: there(path), says(path, text), bytes_in(path), runs(text of a command line), on(unit),
container(pattern of a name) and running(pattern of a name).
"""

import glob
import os
import re
import subprocess
import sys
import time


def there(path):
    return os.path.lexists(path)


def says(path, text):
    try:
        with open(path, errors="replace") as f:
            return text in f.read()
    except OSError:
        return False


def bytes_in(path):
    total = 0
    for folder, _, files in os.walk(path):
        for name in files:
            try:
                total += os.lstat(os.path.join(folder, name)).st_blocks * 512
            except OSError:
                pass
    return total


def runs(text):
    for pid in os.listdir("/proc"):
        if not pid.isdigit() or int(pid) == os.getpid():
            continue
        try:
            with open(f"/proc/{pid}/cmdline", "rb") as f:
                line = f.read().replace(b"\0", b" ").decode(errors="replace")
        except OSError:
            continue
        if text in line and "cut-when.py" not in line:
            return True
    return False


def on(unit):
    """The unit has processes."""
    try:
        with open(f"/sys/fs/cgroup/system.slice/{unit}/cgroup.procs") as f:
            return f.read().strip() != ""
    except OSError:
        return False


def container(pattern, also=""):
    """Docker has a container of that name, as it wrote it down."""
    for path in glob.glob("/var/lib/docker/containers/*/config.v2.json"):
        try:
            with open(path, errors="replace") as f:
                text = f.read()
                if re.search('"Name":"/' + pattern + '"', text) and also in text:
                    return True
        except OSError:
            pass
    return False


def running(pattern):
    return container(pattern, '"Running":true')


was = False


def seen(now):
    """It was true once since the watch began."""
    global was
    was = was or now
    return was


condition = compile(sys.argv[1], "condition", "eval")
wait = float(sys.argv[2]) if len(sys.argv) > 2 else 0

trigger = os.open("/proc/sysrq-trigger", os.O_WRONLY)
print("watching", flush=True)
while not eval(condition):
    time.sleep(0.001)
time.sleep(wait)
if sys.argv[3:] == ["kill"]:
    subprocess.run(["systemctl", "kill", "-s", "KILL", "neo.service"], check=True)
    print("killed", flush=True)
elif sys.argv[3:] == ["docker"]:
    subprocess.run(["systemctl", "restart", "docker.service"], check=True)
    print("restarted", flush=True)
else:
    os.write(trigger, b"b")
