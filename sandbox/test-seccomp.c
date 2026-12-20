#define _GNU_SOURCE
// Smoke-test the exported bytecode in a disposable process, as an ordinary user.
#include <assert.h>
#include <errno.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stdio.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <unistd.h>

int main(int argc, char **argv) {
    struct sock_filter code[BPF_MAXINSNS];
    size_t n = fread(code, sizeof code[0], BPF_MAXINSNS, stdin);
    assert(argc > 1 && n > 0 && feof(stdin));
    struct sock_fprog filter = { .len = n, .filter = code };
    assert(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0);
    assert(prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &filter) == 0);
    assert(socket(AF_NETLINK, SOCK_RAW, 0) == -1 && errno == EPERM);
    // Even no-op credential changes should now be filtered.
    assert(setresuid(getuid(), getuid(), getuid()) == -1 && errno == EPERM);
    execvp(argv[1], argv + 1);
    perror("execvp");
    return 1;
}
