#!/usr/bin/env python3
"""
Day 37N/O — Seccomp denial test via in-container prctl.

Applies a custom seccomp BPF filter that denies getppid (syscall 110 on x86_64)
using prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER), then calls getppid and
reports the result, errno, and /proc/self/status seccomp fields.

Usage:
    python3 seccomp-apply-test.py
"""

import ctypes
import ctypes.util
import json
import os
import sys

EPERM = 1
PR_SET_NO_NEW_PRIVS = 38
PR_SET_SECCOMP = 22
SECCOMP_MODE_FILTER = 2
SECCOMP_RET_ALLOW = 0x7FFF0000
SECCOMP_RET_ERRNO = 0x00050000
SECCOMP_RET_KILL = 0x00000000

# BPF instruction classes
BPF_LD = 0x00
BPF_JMP = 0x05
BPF_RET = 0x06
BPF_W = 0x00
BPF_ABS = 0x20
BPF_JEQ = 0x10
BPF_K = 0x00

# getppid syscall number on x86_64
SYS_getppid = 110


def find_libc():
    candidates = [
        ctypes.util.find_library("c"),
        "/lib/libc.musl-x86_64.so.1",
        "/lib/x86_64-linux-gnu/libc.so.6",
        "/lib64/libc.so.6",
        "libc.so.6",
    ]
    for path in candidates:
        if path and os.path.exists(path):
            return path
    raise RuntimeError("Cannot locate libc")


libc = ctypes.CDLL(find_libc())


class SockFilter(ctypes.Structure):
    _fields_ = [
        ("code", ctypes.c_ushort),
        ("jt", ctypes.c_ubyte),
        ("jf", ctypes.c_ubyte),
        ("k", ctypes.c_uint),
    ]


class SockFprog(ctypes.Structure):
    _fields_ = [
        ("len", ctypes.c_ushort),
        ("filter", ctypes.POINTER(SockFilter)),
    ]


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


def main():
    libc.syscall.restype = ctypes.c_long

    # Define prctl
    prctl = libc.prctl
    prctl.restype = ctypes.c_int

    # Step 1: Enable no_new_privs (required for unprivileged seccomp filter)
    ret = prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)
    if ret != 0:
        print(json.dumps({"error": f"prctl(NO_NEW_PRIVS) failed: {ret}", "errno": ctypes.get_errno()}))
        sys.exit(1)

    # Step 2: Create BPF filter program that denies getppid
    # Instructions:
    # 0: Load syscall number from offset 0
    # 1: If syscall == 110 (getppid), jump to instruction 2, else instruction 3
    # 2: Return SECCOMP_RET_ERRNO | EPERM
    # 3: Return SECCOMP_RET_ALLOW
    filters = (SockFilter * 4)()
    filters[0].code = BPF_LD | BPF_W | BPF_ABS
    filters[0].jt = 0
    filters[0].jf = 0
    filters[0].k = 0  # offset 0 in seccomp_data

    filters[1].code = BPF_JMP | BPF_JEQ | BPF_K
    filters[1].jt = 1  # jump to instruction 2
    filters[1].jf = 0  # fall through to instruction 3
    filters[1].k = SYS_getppid

    filters[2].code = BPF_RET | BPF_K
    filters[2].jt = 0
    filters[2].jf = 0
    filters[2].k = SECCOMP_RET_ERRNO | EPERM

    filters[3].code = BPF_RET | BPF_K
    filters[3].jt = 0
    filters[3].jf = 0
    filters[3].k = SECCOMP_RET_ALLOW

    # Step 3: Apply seccomp filter
    prog = SockFprog()
    prog.len = 4
    prog.filter = filters

    ret = prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.byref(prog))
    if ret != 0:
        print(json.dumps({"error": f"prctl(SECCOMP) failed: {ret}", "errno": ctypes.get_errno()}))
        sys.exit(1)

    # Step 4: Test getppid
    result = libc.syscall(SYS_getppid)
    # Get errno via __errno_location
    errno_loc = libc.__errno_location
    errno_loc.restype = ctypes.POINTER(ctypes.c_int)
    errno = errno_loc.contents.value

    output = {
        "architecture": os.uname().machine,
        "seccomp_status": read_seccomp_status(),
        "syscall_result": {
            "syscall": "getppid",
            "number": SYS_getppid,
            "result": int(result),
            "errno": errno,
            "denied_by_seccomp": errno == EPERM and result == -1,
        },
    }

    print(json.dumps(output, indent=2))
    sys.exit(0)


if __name__ == "__main__":
    main()
