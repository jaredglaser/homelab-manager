#!/bin/bash
# Sourced by session-start.sh, heavy.sh and env-check.sh so all three start Docker the same way.
# HLM_DOCKER_SOCK, HLM_DOCKERD_BIN and HLM_DOCKERD_ARGS let a test drive a private dockerd instead of the shared one.

DOCKERD_LOG="${HLM_DOCKERD_LOG:-/tmp/dockerd.log}"
DOCKER_RUN_DIR="${HLM_DOCKER_RUN_DIR:-/var/run}"
DOCKER_WAIT_MS="${HLM_DOCKER_WAIT_MS:-30000}"
[ -z "$HLM_DOCKER_SOCK" ] || export DOCKER_HOST="unix://$HLM_DOCKER_SOCK"

hlm_now_ms() { date +%s%3N; }
hlm_docker_up() { docker info >/dev/null 2>&1; }

hlm_dockerd_running() {
  if [ -n "$HLM_DOCKER_SOCK" ]; then
    local pid
    pid="$(cat "$DOCKER_RUN_DIR/docker.pid" 2>/dev/null)"
    [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
  else
    pgrep -x dockerd >/dev/null
  fi
}

hlm_start_dockerd() {
  if ! hlm_docker_up && ! hlm_dockerd_running; then
    # A restored snapshot can hold the pid file of a dockerd that no longer exists. If another
    # process now has that pid, dockerd refuses to start.
    rm -f "$DOCKER_RUN_DIR/docker.pid" "$DOCKER_RUN_DIR/docker/containerd/containerd.pid"
    # Anonymous Docker Hub pulls from a shared cloud address hit its rate limit (429), so try a mirror first.
    # fd 3 is closed for dockerd: the hook waits for every holder of its stdout to exit. fd 9 is closed
    # too: heavy.sh holds its lock there, and a daemon that kept it would hold the lock forever.
    nohup "${HLM_DOCKERD_BIN:-dockerd}" --registry-mirror=https://mirror.gcr.io $HLM_DOCKERD_ARGS </dev/null >"$DOCKERD_LOG" 2>&1 3>&- 9>&- &
  fi
}

# $1: optional epoch-ms deadline the wait must not pass.
hlm_wait_docker() {
  local wait_until=$(( $(hlm_now_ms) + DOCKER_WAIT_MS ))
  [ -z "$1" ] || [ "$wait_until" -lt "$1" ] || wait_until=$1
  while :; do
    hlm_docker_up && return 0
    [ "$(hlm_now_ms)" -lt "$wait_until" ] || return 1
    sleep 0.5
  done
}

hlm_ensure_docker() {
  hlm_docker_up && return 0
  hlm_start_dockerd
  hlm_wait_docker
}
