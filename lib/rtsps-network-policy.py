
import ctypes
import os
import platform
from pathlib import Path

SYS_CREATE = 444
SYS_ADD = 445
SYS_RESTRICT = 446

LANDLOCK_CREATE_RULESET_VERSION = 1
LANDLOCK_RULE_NET_PORT = 2
LANDLOCK_ACCESS_NET_CONNECT_TCP = 1 << 1

PR_SET_NO_NEW_PRIVS = 38


def apply_tcp_port_policy(port):

    if (
        type(port) is not int
        or not 1 <= port <= 65535
    ):
        raise ValueError("INVALID_PORT")

    if platform.machine() != "x86_64":
        raise RuntimeError("UNSUPPORTED_ARCHITECTURE")

    if os.geteuid() == 0:
        raise RuntimeError("ROOT_EXECUTION_REJECTED")

    if len(list(Path("/proc/self/task").iterdir())) != 1:
        raise RuntimeError("POLICY_MUST_PRECEDE_THREADS")

    libc = ctypes.CDLL(None,use_errno=True)
    libc.syscall.restype = ctypes.c_long

    def checked(value):

        if value < 0:
            raise OSError(
                ctypes.get_errno(),
                "LANDLOCK_FAILED"
            )

        return value

    abi = checked(
        libc.syscall(
            SYS_CREATE,
            ctypes.c_void_p(),
            ctypes.c_size_t(0),
            LANDLOCK_CREATE_RULESET_VERSION
        )
    )

    if abi < 4:
        raise RuntimeError("LANDLOCK_ABI_TOO_OLD")

    class Ruleset(ctypes.Structure):

        _fields_ = [
            ("handled_access_fs",ctypes.c_uint64),
            ("handled_access_net",ctypes.c_uint64)
        ]

    class PortRule(ctypes.Structure):

        _fields_ = [
            ("allowed_access",ctypes.c_uint64),
            ("port",ctypes.c_uint64)
        ]

    ruleset = Ruleset(
        0,
        LANDLOCK_ACCESS_NET_CONNECT_TCP
    )

    fd = checked(
        libc.syscall(
            SYS_CREATE,
            ctypes.byref(ruleset),
            ctypes.c_size_t(ctypes.sizeof(ruleset)),
            0
        )
    )

    try:

        rule = PortRule(
            LANDLOCK_ACCESS_NET_CONNECT_TCP,
            port
        )

        checked(
            libc.syscall(
                SYS_ADD,
                fd,
                LANDLOCK_RULE_NET_PORT,
                ctypes.byref(rule),
                0
            )
        )

        checked(
            libc.prctl(
                PR_SET_NO_NEW_PRIVS,
                1,0,0,0
            )
        )

        checked(
            libc.syscall(
                SYS_RESTRICT,
                fd,
                0
            )
        )

    finally:
        os.close(fd)

    return abi
