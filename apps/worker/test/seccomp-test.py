#!/usr/bin/env python3
"""
Day 37N/O — Seccomp syscall denial test (runs inside a test container).

Tests specific syscalls under a seccomp policy and reports the result,
errno, and /proc/self/status seccomp fields as JSON on stdout.

Architecture-aware: resolves syscall numbers from the running kernel's
uname -m rather than hardcoding. Fail-closed on unsupported architectures.

Usage:
    python3 seccomp-test.py <syscall_name> [arg1] [arg2] ...

Examples:
    python3 seccomp-test.py getppid
    python3 seccomp-test.py getpid
"""

import ctypes
import ctypes.util
import json
import os
import sys

# errno values
EPERM = 1

# Architecture -> syscall name -> number mappings (Linux)
# Only architectures supported by GitHub Actions ubuntu-latest runners.
ARCH_SYSCALL_MAP = {
    "x86_64": {
        "getppid": 110,
        "getpid": 39,
    },
    "aarch64": {
        "getppid": 1104,
        "getpid": 172,
    },
}

# Map uname -m output to our architecture keys.
ARCH_ALIASES = {
    "x86_64": "x86_64",
    "amd64": "x86_64",
    "aarch64": "aarch64",
    "arm64": "aarch64",
}


def detect_architecture():
    """Return the canonical architecture key, or None if unsupported."""
    machine = os.uname().machine.lower()
    return ARCH_ALIASES.get(machine)


def resolve_syscall_number(name):
    """Resolve syscall number for the current architecture. Fail closed."""
    arch = detect_architecture()
    if arch is None:
        raise RuntimeError(f"Unsupported architecture: {os.uname().machine}")
    table = ARCH_SYSCALL_MAP.get(arch)
    if table is None:
        raise RuntimeError(f"No syscall table for architecture: {arch}")
    if name not in table:
        raise RuntimeError(f"Syscall '{name}' not defined for architecture '{arch}'")
    return table[name]


def find_libc():
    candidates = [
        ctypes.util.find_library("c"),
        "/lib/libc.musl-x86_64.so.1",
        "/lib/x86_64-linux-gnu/libc.so.6",
        "/lib64/libc.so.6",
        "libc.so.6",
        "libc.musl-x86_64.so.1",
    ]
    for path in candidates:
        if path and os.path.exists(path):
            return path
    raise RuntimeError("Cannot locate libc")


libc = ctypes.CDLL(find_libc())
libc.syscall.restype = ctypes.c_long
# Do not set argtypes for variadic syscall - ctypes will pass through
# whatever arguments are provided. This is required for syscalls with
# variable argument counts.


def get_errno():
    fn = libc.__errno_location
    fn.restype = ctypes.POINTER(ctypes.c_int)
    return fn().contents.value


def read_seccomp_status():
    info = {}
    try:
        with open("/proc/self/status", "r") as f:
            for line in f:
                if line.startswith("Seccomp"):
                    key, _, val = line.strip().partition(":")
                    info[key.strip()] = int(val.strip())
    except FileNotFoundError:
        info["Seccomp"] = None
    return info


def test_syscall(name, number, args):
    """Invoke a syscall via libc.syscall and capture result + errno."""
    c_args = [ctypes.c_long(a) for a in args]

    result = libc.syscall(number, *c_args)
    errno = get_errno()

    return {
        "syscall": name,
        "number": number,
        "result": int(result),
        "errno": errno,
        "denied_by_seccomp": errno == EPERM and result == -1,
    }


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "usage: seccomp-test.py <name> [args...]"}))
        sys.exit(2)

    name = sys.argv[1]
    args = [int(a) for a in sys.argv[2:]]

    # Resolve architecture and syscall number (fail closed).
    arch = detect_architecture()
    if arch is None:
        print(
            json.dumps(
                {
                    "error": f"Unsupported architecture: {os.uname().machine}",
                    "architecture": os.uname().machine,
                }
            )
        )
        sys.exit(2)

    number = resolve_syscall_number(name)

    output = {
        "architecture": os.uname().machine,
        "architecture_key": arch,
        "seccomp_status": read_seccomp_status(),
    }

    output["syscall_result"] = test_syscall(name, number, args)

    print(json.dumps(output, indent=2))
    sys.exit(0)


if __name__ == "__main__":
    main()
