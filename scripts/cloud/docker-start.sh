#!/bin/bash
# Sourced by session-start.sh, heavy.sh and env-check.sh so all three start Docker the same way.
# HLM_DOCKER_SOCK, HLM_DOCKERD_BIN and HLM_DOCKERD_ARGS let a test drive a private dockerd instead of the shared one.
# A private dockerd shares the box's network namespace, so HLM_DOCKERD_ARGS must carry
# --bridge=none --iptables=false --ip6tables=false or it manages (and on exit removes) the shared docker0 and iptables.

DOCKERD_LOG="${HLM_DOCKERD_LOG:-/tmp/dockerd.log}"
DOCKER_RUN_DIR="${HLM_DOCKER_RUN_DIR:-${HLM_DOCKER_SOCK:+$(dirname "$HLM_DOCKER_SOCK")}}"
DOCKER_RUN_DIR="${DOCKER_RUN_DIR:-/var/run}"
DOCKER_WAIT_MS="${HLM_DOCKER_WAIT_MS:-30000}"
DOCKER_FAIL_TTL_S="${HLM_DOCKER_FAIL_TTL_S:-300}"
DOCKER_FAIL_MARK="$DOCKERD_LOG.failed"
DOCKER_STARTED_PID="$DOCKERD_LOG.started"
[ -z "$HLM_DOCKER_SOCK" ] || export DOCKER_HOST="unix://$HLM_DOCKER_SOCK"

hlm_now_ms() { date +%s%3N; }
hlm_docker_up() { docker info >/dev/null 2>&1; }

hlm_dockerd_running() {
  if [ -n "$HLM_DOCKER_SOCK" ]; then
    local pid
    pid="$(cat "$DOCKER_RUN_DIR/docker.pid" 2>/dev/null)"
    [ -n "$pid" ] && [ "$(cat "/proc/$pid/comm" 2>/dev/null)" = dockerd ]
  else
    pgrep -x dockerd >/dev/null
  fi
}

# A dead dockerd can linger as a zombie when nothing reaps it, and kill -0 still succeeds on a zombie.
hlm_pid_alive() {
  local state
  state="$(sed -E 's/^[0-9]+ \(.*\) (.).*/\1/' "/proc/$1/stat" 2>/dev/null)"
  [ -n "$state" ] && [ "$state" != Z ]
}

hlm_recent_failure() {
  local at
  at="$(cat "$DOCKER_FAIL_MARK" 2>/dev/null)"
  [ -n "$at" ] && [ $(( $(date +%s) - at )) -lt "$DOCKER_FAIL_TTL_S" ]
}

hlm_start_dockerd() {
  # The lock covers the check and the launch, so two scripts starting at once launch one dockerd.
  (
    flock 8
    if ! hlm_docker_up && ! hlm_dockerd_running; then
      # A restored snapshot can hold the pid file of a dockerd that no longer exists. If another
      # process now has that pid, dockerd refuses to start.
      rm -f "$DOCKER_RUN_DIR/docker.pid" "$DOCKER_RUN_DIR/docker/containerd/containerd.pid"
      printf '== %s starting dockerd\n' "$(date '+%F %T')" >>"$DOCKERD_LOG"
      # Anonymous Docker Hub pulls from a shared cloud address hit its rate limit (429), so try a mirror first.
      # fd 3 is closed for dockerd: the hook waits for every holder of its stdout to exit. fds 8 and 9 are
      # closed too: they hold the start lock and heavy.sh's lock, and a daemon that kept one would hold it forever.
      nohup "${HLM_DOCKERD_BIN:-dockerd}" --registry-mirror=https://mirror.gcr.io $HLM_DOCKERD_ARGS </dev/null >>"$DOCKERD_LOG" 2>&1 3>&- 8>&- 9>&- &
      echo $! >"$DOCKER_STARTED_PID"
    else
      rm -f "$DOCKER_STARTED_PID"
    fi
  ) 8>"$DOCKERD_LOG.lock"
}

# $1: optional epoch-ms deadline the wait must not pass. Gives up at once when the dockerd it started has died.
# Both ways of giving up leave the failure marker, so a dockerd that never answers costs one wait, not one per call.
hlm_wait_docker() {
  local wait_until=$(( $(hlm_now_ms) + DOCKER_WAIT_MS )) pid
  [ -z "$1" ] || [ "$wait_until" -lt "$1" ] || wait_until=$1
  pid="$(cat "$DOCKER_STARTED_PID" 2>/dev/null)"
  while :; do
    if hlm_docker_up; then rm -f "$DOCKER_FAIL_MARK"; return 0; fi
    if [ -n "$pid" ] && ! hlm_pid_alive "$pid"; then
      hlm_docker_up && { rm -f "$DOCKER_FAIL_MARK"; return 0; }
      date +%s >"$DOCKER_FAIL_MARK"
      return 1
    fi
    if [ "$(hlm_now_ms)" -ge "$wait_until" ]; then
      date +%s >"$DOCKER_FAIL_MARK"
      return 1
    fi
    sleep 0.5
  done
}

hlm_ensure_docker() {
  hlm_docker_up && return 0
  hlm_recent_failure && return 1
  hlm_start_dockerd
  hlm_wait_docker
}
