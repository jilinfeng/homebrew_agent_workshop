#define _GNU_SOURCE
// Smoke-test the exported bytecode in a disposable process, as an ordinary user.
#include <assert.h>
#include <errno.h>
#include <stdio.h>
#include <sys/socket.h>
#include <unistd.h>

int main(int argc, char **argv) {
    assert(argc > 1);
    assert(socket(AF_NETLINK, SOCK_RAW, 0) == -1 && errno == EPERM);
    // Even no-op credential changes should now be filtered.
    assert(setresuid(getuid(), getuid(), getuid()) == -1 && errno == EPERM);
    execvp(argv[1], argv + 1);
    perror("execvp");
    return 1;
}
