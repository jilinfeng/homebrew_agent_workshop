#!/bin/sh
set -eu
# The policy is outside all bwrap mounts. Only bwrap needs the descriptor.
exec /usr/bin/bwrap --seccomp 3 "$@" 3</opt/inner-seccomp.bpf
