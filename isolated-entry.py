
from pathlib import Path
from urllib.parse import urlsplit

import ctypes
import ipaddress
import resource
import socket
import runpy
import errno
import json
import sys
import re
import os

BASE = Path(__file__).resolve().parent

class ArgCompare(ctypes.Structure):

    _fields_ = [
        ("arg", ctypes.c_uint),
        ("op", ctypes.c_int),
        ("datum_a", ctypes.c_uint64),
        ("datum_b", ctypes.c_uint64)
    ]

def restrict_network():

    policy = runpy.run_path(
        str(BASE / "lib/rtsps-network-policy.py")
    )

    abi = policy["apply_tcp_port_policy"](443)

    if not isinstance(abi, int) or abi < 4:
        raise RuntimeError("LANDLOCK_REQUIRED")

    seccomp = ctypes.CDLL(
        "libseccomp.so.2",
        use_errno=True
    )

    seccomp.seccomp_init.argtypes = [
        ctypes.c_uint32
    ]

    seccomp.seccomp_init.restype = (
        ctypes.c_void_p
    )

    seccomp.seccomp_syscall_resolve_name.argtypes = [
        ctypes.c_char_p
    ]

    seccomp.seccomp_syscall_resolve_name.restype = (
        ctypes.c_int
    )

    seccomp.seccomp_rule_add_array.argtypes = [
        ctypes.c_void_p,
        ctypes.c_uint32,
        ctypes.c_int,
        ctypes.c_uint,
        ctypes.POINTER(ArgCompare)
    ]

    seccomp.seccomp_rule_add_array.restype = (
        ctypes.c_int
    )

    seccomp.seccomp_load.argtypes = [
        ctypes.c_void_p
    ]

    seccomp.seccomp_load.restype = ctypes.c_int

    seccomp.seccomp_release.argtypes = [
        ctypes.c_void_p
    ]

    seccomp.seccomp_release.restype = None

    action_allow = 0x7fff0000

    action_deny = (
        0x00050000 | errno.EPERM
    )

    context = seccomp.seccomp_init(
        action_allow
    )

    if not context:
        raise RuntimeError("SECCOMP_INIT_FAILED")

    def deny(name, comparison=None):

        number = seccomp.seccomp_syscall_resolve_name(
            name.encode("ascii")
        )

        if number < 0:
            raise RuntimeError(
                "SECCOMP_SYSCALL_UNKNOWN"
            )

        result = seccomp.seccomp_rule_add_array(
            context,
            action_deny,
            number,
            1 if comparison is not None else 0,
            ctypes.byref(comparison)
                if comparison is not None else None
        )

        if result != 0:
            raise RuntimeError(
                "SECCOMP_RULE_FAILED"
            )

    try:

        # No additional connections or listeners.
        for name in (
            "connect",
            "bind",
            "listen",
            "accept",
            "accept4",
            "io_uring_setup",
            "io_uring_enter",
            "io_uring_register"
        ):

            deny(name)

        # SCMP_CMP_NE = 1.
        # Local socketpairs remain available for
        # Node.js and FFmpeg child process IPC.
        comparison = ArgCompare(
            0, 1, socket.AF_UNIX, 0
        )

        deny("socket", comparison)
        deny("socketpair", comparison)

        if seccomp.seccomp_load(context) != 0:
            raise RuntimeError(
                "SECCOMP_LOAD_FAILED"
            )

    finally:

        seccomp.seccomp_release(context)

    return abi

def launch_connected(sock, payload, script, arguments):

    os.umask(0o077)

    resource.setrlimit(
        resource.RLIMIT_CORE,
        (0, 0)
    )

    sock.settimeout(None)

    if sock.fileno() != 3:

        os.dup2(
            sock.fileno(),
            3,
            inheritable=True
        )

        sock.close()

    os.set_inheritable(3, True)

    # Reuse the validated request without writing
    # credentials into an on-disk session file.

    fd = os.memfd_create(
        "blink-rtsps-request",
        os.MFD_CLOEXEC
    )

    try:

        if os.write(fd, payload) != len(payload):
            raise RuntimeError(
                "REQUEST_HANDOFF_FAILED"
            )

        os.lseek(fd, 0, os.SEEK_SET)

        os.dup2(fd, 0, inheritable=True)

    finally:

        os.close(fd)

    abi = restrict_network()

    print(
        "RTSPS_DIAGNOSTIC LANDLOCK_ABI_" +
        str(abi),
        file=sys.stderr,
        flush=True
    )

    print(
        "RTSPS_DIAGNOSTIC SECCOMP_NETWORK_LOCKED",
        file=sys.stderr,
        flush=True
    )

    os.execve(

        "/usr/bin/node",

        [
            "/usr/bin/node",
            str(script),
            *map(str, arguments)
        ],

        {
            "PATH": "/usr/bin:/bin",
            "LANG": "C.UTF-8"
        }
    )

def main():

    if len(sys.argv) != 2:
        raise RuntimeError("INVALID_ARGUMENTS")

    raw = sys.stdin.buffer.read(8193)

    if not raw or len(raw) > 8192:
        raise RuntimeError("INVALID_REQUEST_SIZE")

    request = json.loads(raw)

    if (
        not isinstance(request, dict)
        or set(request) != {"address", "location"}
    ):
        raise RuntimeError("INVALID_REQUEST")

    location = request["location"]

    if (
        not isinstance(location, str)
        or len(location) > 4096
        or not re.fullmatch(r"[\x21-\x7e]+", location)
        or "\\" in location
        or "#" in location
    ):
        raise RuntimeError("INVALID_LOCATION")

    parsed = urlsplit(location)

    hostname = parsed.hostname

    if (
        parsed.scheme != "rtsps"
        or not hostname
        or parsed.port != 443
        or parsed.username is not None
        or parsed.password is not None
        or parsed.netloc.lower() != hostname + ":443"
        or len(hostname) > 253
        or "." not in hostname
        or not all(
            re.fullmatch(
                r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?",
                label
            )
            for label in hostname.split(".")
        )
    ):
        raise RuntimeError("INVALID_ENDPOINT")

    try:
        ipaddress.ip_address(hostname)
    except ValueError:
        pass
    else:
        raise RuntimeError("DNS_HOST_REQUIRED")

    address = ipaddress.IPv4Address(
        request["address"]
    )

    if (
        not address.is_global
        or address.is_multicast
        or address.is_reserved
        or address.is_private
        or address.is_loopback
        or address.is_link_local
        or address.is_unspecified
    ):
        raise RuntimeError("PUBLIC_IPV4_REQUIRED")

    peer = (str(address), 443)

    # Connect once to the already pinned IP.
    # No DNS lookup in the receiver.

    with socket.socket(
        socket.AF_INET,
        socket.SOCK_STREAM
    ) as sock:

        sock.settimeout(10)

        sock.connect(peer)

        if sock.getpeername() != peer:
            raise RuntimeError("PEER_MISMATCH")

        launch_connected(
            sock,
            raw,
            BASE / "receive-rtsps.js",
            [sys.argv[1]]
        )

if __name__ == "__main__":

    try:
        main()

    except Exception:

        print(
            "RTSPS_DIAGNOSTIC ISOLATION_REJECTED",
            file=sys.stderr,
            flush=True
        )

        sys.exit(2)
