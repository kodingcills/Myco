#!/bin/sh
# /usr/local/bin/code in the Myco fleet desktop (#1315), ahead of /usr/bin/code on PATH. The R2
# vs_code tasks run `code -g <dir>`. In an unprivileged container Chromium's sandbox cannot make
# its namespaces (setuid sandbox: "Failed to move to new namespace ... Operation not permitted"),
# so VS Code's zygote aborts and no window ever opens. --no-sandbox has to be on Electron's own
# command line before it starts (VS Code's argv.json "disable-chromium-sandbox" is applied after
# the zygote, too late). Everything else is passed through unchanged.
exec /usr/bin/code --no-sandbox "$@"
