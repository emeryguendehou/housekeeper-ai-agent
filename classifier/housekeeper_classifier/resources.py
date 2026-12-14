"""Mesure CPU / RAM du processus courant sans dépendance externe (Linux /proc)."""

from __future__ import annotations

import os
import resource
import time
from typing import Dict


def rss_mb() -> float:
    try:
        with open("/proc/self/status", encoding="ascii") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) / 1024.0
    except OSError:
        pass
    return float("nan")


def cgroup_memory_mb() -> Dict[str, float]:
    """Mémoire vue par le cgroup du conteneur (inclut le cache de pages des poids mappés)."""
    out = {}
    for name, path in (("current", "/sys/fs/cgroup/memory.current"), ("peak", "/sys/fs/cgroup/memory.peak"),
                       ("limit", "/sys/fs/cgroup/memory.max")):
        try:
            with open(path, encoding="ascii") as f:
                v = f.read().strip()
            out[name] = float("inf") if v == "max" else int(v) / 1024 / 1024
        except OSError:
            continue
    return out


class ResourceMeter:
    def __init__(self) -> None:
        self.t0 = time.perf_counter()
        r = resource.getrusage(resource.RUSAGE_SELF)
        self.cpu0 = r.ru_utime + r.ru_stime

    def snapshot(self) -> Dict[str, float]:
        r = resource.getrusage(resource.RUSAGE_SELF)
        wall = time.perf_counter() - self.t0
        cpu = r.ru_utime + r.ru_stime - self.cpu0
        return {
            "wall_s": round(wall, 2),
            "cpu_s": round(cpu, 2),
            "avg_cores_busy": round(cpu / wall, 2) if wall > 0 else None,
            "cpu_count_visible": os.cpu_count(),
            "rss_mb_now": round(rss_mb(), 1),
            "rss_mb_peak": round(r.ru_maxrss / 1024.0, 1),
            "cgroup_mb": {k: round(v, 1) for k, v in cgroup_memory_mb().items()},
        }
