/*
 * NeuronPool macOS hardened launcher.
 *
 * On Darwin: call ptrace(PT_DENY_ATTACH) so a debugger cannot attach to this
 * process, set NEURONPOOL_PT_DENY_ATTACH=1 only when that call succeeds, then
 * exec the real agent. The JS posture collector reports debugger_blocked=true
 * only when it observes that env var — never as a hardcoded bit.
 *
 * On other OSes this is a pass-through exec so the same sources compile in CI
 * (Linux/Windows) without crashing.
 *
 * Usage:
 *   neuronpool-shim <agent-path> [args...]
 *   neuronpool-shim [args...]   # exec sibling named AGENT_REL (compile-time)
 */

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef _WIN32
#include <libgen.h>
#include <limits.h>
#include <unistd.h>
#endif

#ifdef __APPLE__
#include <sys/types.h>
#include <sys/ptrace.h>
#ifndef PT_DENY_ATTACH
#define PT_DENY_ATTACH 31
#endif
#endif

#define SHIM_ENV "NEURONPOOL_PT_DENY_ATTACH"

#ifndef AGENT_REL
#define AGENT_REL "neuronpool-darwin-arm64"
#endif

#ifndef PATH_MAX
#define PATH_MAX 4096
#endif

/* Returns 0 only when PT_DENY_ATTACH actually engaged. Never a no-op success. */
static int deny_attach(void) {
#ifdef __APPLE__
  if (ptrace(PT_DENY_ATTACH, 0, 0, 0) == 0) {
    return 0;
  }
  return -1;
#else
  (void)0;
  return -1;
#endif
}

#ifndef _WIN32
static void resolve_sibling(char *out, size_t n, const char *argv0) {
  char buf[PATH_MAX];
  const char *src = argv0 ? argv0 : AGENT_REL;
  size_t len = strlen(src);
  if (len >= sizeof(buf)) {
    len = sizeof(buf) - 1;
  }
  memcpy(buf, src, len);
  buf[len] = '\0';
  {
    char *dir = dirname(buf);
    (void)snprintf(out, n, "%s/%s", dir, AGENT_REL);
  }
}

/* An explicit agent path is either relative/absolute (contains /) or an
 * executable on the filesystem. Bare commands like `serve` are args to the
 * sibling binary, not the binary itself. */
static int looks_like_agent(const char *s) {
  if (!s || !s[0] || s[0] == '-') {
    return 0;
  }
  if (strchr(s, '/') != NULL) {
    return 1;
  }
  return access(s, X_OK) == 0;
}

int main(int argc, char **argv) {
  const char *agent;
  char sibling[PATH_MAX];
  char **child_argv;

  if (argc >= 2 && looks_like_agent(argv[1])) {
    agent = argv[1];
    child_argv = argv + 1;
  } else {
    resolve_sibling(sibling, sizeof(sibling), argv[0]);
    agent = sibling;
    child_argv = argv;
    argv[0] = sibling;
  }

  if (deny_attach() == 0) {
    /* Accurate: only advertise the guard after ptrace succeeded. */
    if (setenv(SHIM_ENV, "1", 1) != 0) {
      fprintf(stderr, "neuronpool-shim: setenv %s failed: %s\n", SHIM_ENV, strerror(errno));
    }
  }

  execv(agent, child_argv);
  fprintf(stderr, "neuronpool-shim: exec %s: %s\n", agent, strerror(errno));
  return 127;
}
#else
int main(void) {
  fprintf(stderr, "neuronpool-shim: not supported on Windows\n");
  return 1;
}
#endif
