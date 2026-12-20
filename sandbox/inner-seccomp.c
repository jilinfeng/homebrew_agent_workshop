// Build a second, additive filter. Docker still enforces its outer allowlist.
#define _GNU_SOURCE
#include <errno.h>
#include <sched.h>
#include <seccomp.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static void check(int result) {
    if (result < 0) {
        errno = -result;
        perror("compiling sandbox seccomp policy");
        exit(EXIT_FAILURE);
    }
}

int main(void) {
    scmp_filter_ctx ctx = seccomp_init(SCMP_ACT_ALLOW);
    if (!ctx) return EXIT_FAILURE;
    const int setup_only[] = {
        SCMP_SYS(mount), SCMP_SYS(pivot_root), SCMP_SYS(umount2),
        SCMP_SYS(unshare), SCMP_SYS(setns), SCMP_SYS(capset),
        SCMP_SYS(setgroups), SCMP_SYS(setresuid), SCMP_SYS(setresgid),
        // The outer profile allows AF_NETLINK for setup. Local subprocess
        // pipes use socketpair, which is a separate system call.
        SCMP_SYS(socket),
    };
    for (size_t i = 0; i < sizeof setup_only / sizeof *setup_only; i++)
        check(seccomp_rule_add(ctx, SCMP_ACT_ERRNO(EPERM), setup_only[i], 0));

    // Keep normal Node threads and Bash children, but no new namespaces.
    const unsigned flags[] = {
        CLONE_NEWUSER, CLONE_NEWNS, CLONE_NEWPID, CLONE_NEWNET,
        CLONE_NEWUTS, CLONE_NEWIPC, CLONE_NEWCGROUP,
    };
    for (size_t i = 0; i < sizeof flags / sizeof *flags; i++)
        check(seccomp_rule_add(ctx, SCMP_ACT_ERRNO(EPERM), SCMP_SYS(clone), 1,
                               SCMP_A0(SCMP_CMP_MASKED_EQ, flags[i], flags[i])));
    check(seccomp_rule_add(ctx, SCMP_ACT_ERRNO(ENOSYS), SCMP_SYS(clone3), 0));
    check(seccomp_export_bpf(ctx, STDOUT_FILENO));
    seccomp_release(ctx);
    return EXIT_SUCCESS;
}
