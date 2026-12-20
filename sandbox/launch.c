// Bubblewrap must be the container entrypoint for the host's AppArmor profile.
// Install the immutable inner policy after namespace setup and before Node.
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stdio.h>
#include <sys/prctl.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc < 2) return 1;
    FILE *policy = fopen("/opt/workbench/inner-seccomp.bpf", "rb");
    if (!policy) {
        perror("opening sandbox policy");
        return 1;
    }
    struct sock_filter code[BPF_MAXINSNS];
    size_t bytes = fread(code, 1, sizeof code, policy);
    int valid = bytes && bytes % sizeof code[0] == 0 && fgetc(policy) == EOF && !ferror(policy);
    if (fclose(policy) || !valid) {
        fputs("Invalid sandbox policy\n", stderr);
        return 1;
    }
    struct sock_fprog filter = { .len = bytes / sizeof code[0], .filter = code };
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) ||
        prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &filter)) {
        perror("installing sandbox policy");
        return 1;
    }
    execv(argv[1], argv + 1);
    perror("starting sandbox process");
    return 1;
}
