"""Read the desktop and worker's shared startup resources without importing the model stack."""
from __future__ import annotations

import ctypes
import json
import math
import os
from pathlib import Path
import subprocess


# All memory quantities are GiB. Compare raw values, never a rounded display string.
LIMITS = {"ram": 6, "commit": 6, "autoVideo": 8, "other": 5.4, "upscale": 3}


class MemoryStatus(ctypes.Structure):
    _fields_ = [
        ("dwLength", ctypes.c_uint32),
        ("dwMemoryLoad", ctypes.c_uint32),
        ("ullTotalPhys", ctypes.c_uint64),
        ("ullAvailPhys", ctypes.c_uint64),
        ("ullTotalPageFile", ctypes.c_uint64),
        ("ullAvailPageFile", ctypes.c_uint64),
        ("ullTotalVirtual", ctypes.c_uint64),
        ("ullAvailVirtual", ctypes.c_uint64),
        ("ullAvailExtendedVirtual", ctypes.c_uint64),
    ]


def memory():
    if os.name != "nt":
        return None, None
    status = MemoryStatus()
    status.dwLength = ctypes.sizeof(status)
    try:
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return None, None
    except OSError:
        return None, None
    # Windows calls the commitment limit "TotalPageFile". It includes physical memory.
    ram = {"free": status.ullAvailPhys / 2**30, "total": status.ullTotalPhys / 2**30}
    commit = {"free": status.ullAvailPageFile / 2**30, "total": status.ullTotalPageFile / 2**30}
    return ram, commit


def gpu():
    smi = Path(os.environ.get("SystemRoot", "C:/Windows")) / "System32" / "nvidia-smi.exe"
    try:
        raw = subprocess.check_output(
            [smi, "-i", "0", "--query-gpu=memory.free,memory.total,name", "--format=csv,noheader,nounits"],
            stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        free, total, name = raw.decode("utf-8", "replace").strip().split(",", 2)
        free, total = float(free) / 1024, float(total) / 1024
        name = name.strip().strip('"').removeprefix("NVIDIA GeForce ")
        if not name or not 0 <= free <= total or total <= 0 or not math.isfinite(total):
            return None
        return {"free": free, "total": total, "name": name}
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def snapshot():
    ram, commit = memory()
    return {"ram": ram, "commit": commit, "gpu": gpu(), "limits": LIMITS.copy()}


if __name__ == "__main__":
    print(json.dumps(snapshot(), allow_nan=False), flush=True)
