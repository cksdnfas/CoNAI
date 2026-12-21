#!/usr/bin/env bash
set -euo pipefail

AGENT_USER="agent"
DATA_ROOT="/data"
SECRETS_DIR="${DATA_ROOT}/secrets"
DISPLAY_NUM="${DISPLAY:-:99}"
SCREEN_SIZE="${AGENT_PC_SCREEN_SIZE:-1366x900x24}"
ENABLE_VNC="${AGENT_PC_ENABLE_VNC:-1}"
VNC_PORT="${AGENT_PC_VNC_INTERNAL_PORT:-6080}"
AUTO_OPEN_BROWSER="${AGENT_PC_AUTO_OPEN_BROWSER:-1}"
ALLOW_NO_AUTH="${AGENT_PC_ALLOW_NO_AUTH:-false}"

export HOME="${DATA_ROOT}/home"
export XDG_DATA_HOME="${DATA_ROOT}/xdg-data"
export XDG_STATE_HOME="${DATA_ROOT}/xdg-state"
export XDG_CACHE_HOME="${DATA_ROOT}/xdg-cache"
export EGO_LINUX_PROFILE="${DATA_ROOT}/profile"
export AGENT_PC_WORKSPACE="${DATA_ROOT}/workspace"
export EGO_LINUX_CHROME="/usr/local/bin/chromium-wrapper"
export EGO_LINUX_LOW_MEMORY_MB="${EGO_LINUX_LOW_MEMORY_MB:-0}"
export EGO_LINUX_WINDOW_BACKEND="x11"
export DISPLAY="${DISPLAY_NUM}"

mkdir -p \
  "${HOME}" \
  "${XDG_DATA_HOME}" \
  "${XDG_STATE_HOME}" \
  "${XDG_CACHE_HOME}" \
  "${EGO_LINUX_PROFILE}" \
  "${AGENT_PC_WORKSPACE}" \
  "${SECRETS_DIR}" \
  /tmp/.X11-unix

chmod 1777 /tmp/.X11-unix

# Secrets directory stays root-only so unprivileged agent/pc_exec processes cannot read it.
chown root:root "${SECRETS_DIR}"
chmod 700 "${SECRETS_DIR}"

chown -R "${AGENT_USER}:${AGENT_USER}" \
  "${HOME}" \
  "${XDG_DATA_HOME}" \
  "${XDG_STATE_HOME}" \
  "${XDG_CACHE_HOME}" \
  "${EGO_LINUX_PROFILE}" \
  "${AGENT_PC_WORKSPACE}"

# Resolve MCP Bearer token
MCP_TOKEN="${AGENT_PC_MCP_TOKEN:-}"
if [[ -z "${MCP_TOKEN}" && "${ALLOW_NO_AUTH}" != "true" ]]; then
  TOKEN_FILE="${SECRETS_DIR}/mcp-token"
  if [[ ! -s "${TOKEN_FILE}" ]]; then
    node -e "process.stdout.write(require('node:crypto').randomBytes(24).toString('hex'))" > "${TOKEN_FILE}"
    chmod 600 "${TOKEN_FILE}"
    echo "[agent-pc] Generated MCP Bearer token at ${TOKEN_FILE}"
  fi
  MCP_TOKEN="$(cat "${TOKEN_FILE}")"
  echo "[agent-pc] Read MCP token via: docker exec <container> cat ${TOKEN_FILE}"
fi

# Start virtual X11 display reparented to PID 1 (tini) so no zombies remain under node.
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
(gosu "${AGENT_USER}" Xvfb "${DISPLAY_NUM}" -screen 0 "${SCREEN_SIZE}" -ac +extension RANDR >/tmp/xvfb.log 2>&1 </dev/null &)

for _ in $(seq 1 50); do
  if [[ -S "/tmp/.X11-unix/X${DISPLAY_NUM#:}" ]]; then
    break
  fi
  sleep 0.1
done

(gosu "${AGENT_USER}" openbox >/tmp/openbox.log 2>&1 </dev/null &)
sleep 0.3

# Start x11vnc (loopback-only, root-owned password file, -noshm across uid boundary) + noVNC web viewer
if [[ "${ENABLE_VNC}" != "0" ]]; then
  VNC_PASS="${AGENT_PC_VNC_PASSWORD:-}"
  VNC_AUTH_ARGS=()

  if [[ -z "${VNC_PASS}" && "${ALLOW_NO_AUTH}" == "true" ]]; then
    echo "[agent-pc] WARNING: noVNC started without password (AGENT_PC_ALLOW_NO_AUTH=true)."
    VNC_AUTH_ARGS=(-nopw)
  else
    if [[ -z "${VNC_PASS}" ]]; then
      VNC_PASS_FILE="${SECRETS_DIR}/vnc-password"
      if [[ ! -s "${VNC_PASS_FILE}" ]]; then
        # Standard RFB VNC passwords use up to 8 characters.
        node -e "const c='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'; const b=require('node:crypto').randomBytes(8); process.stdout.write([...b].map(x=>c[x%c.length]).join(''))" > "${VNC_PASS_FILE}"
        chmod 600 "${VNC_PASS_FILE}"
        echo "[agent-pc] Generated noVNC password at ${VNC_PASS_FILE}"
      fi
      VNC_PASS="$(cat "${VNC_PASS_FILE}")"
      echo "[agent-pc] Read noVNC password via: docker exec <container> cat ${VNC_PASS_FILE}"
    elif [[ "${#VNC_PASS}" -gt 8 ]]; then
      echo "[agent-pc] NOTE: RFB VNC password protocol checks only the first 8 characters of AGENT_PC_VNC_PASSWORD."
    fi

    VNC_PASSWD_BIN="${SECRETS_DIR}/x11vnc.passwd"
    x11vnc -storepasswd "${VNC_PASS}" "${VNC_PASSWD_BIN}" >/dev/null
    chmod 600 "${VNC_PASSWD_BIN}"
    VNC_AUTH_ARGS=(-rfbauth "${VNC_PASSWD_BIN}")
  fi

  # x11vnc stays root only to keep VNC password unreadable by agent/pc_exec; -noshm avoids cross-uid MIT-SHM errors.
  (x11vnc \
    -display "${DISPLAY_NUM}" \
    -listen 127.0.0.1 \
    -rfbport 5900 \
    -noshm \
    -shared \
    -forever \
    -noxdamage \
    -quiet \
    "${VNC_AUTH_ARGS[@]}" >/tmp/x11vnc.log 2>&1 </dev/null &)

  (gosu "${AGENT_USER}" websockify \
    --web /usr/share/novnc \
    "0.0.0.0:${VNC_PORT}" \
    127.0.0.1:5900 >/tmp/novnc.log 2>&1 </dev/null &)
fi

# Optionally open Chromium and the EGO Spaces panel so noVNC shows it immediately.
if [[ "${AUTO_OPEN_BROWSER}" == "1" ]]; then
  (
    (
      sleep 1
      gosu "${AGENT_USER}" env \
        HOME="${HOME}" \
        XDG_DATA_HOME="${XDG_DATA_HOME}" \
        XDG_STATE_HOME="${XDG_STATE_HOME}" \
        XDG_CACHE_HOME="${XDG_CACHE_HOME}" \
        EGO_LINUX_PROFILE="${EGO_LINUX_PROFILE}" \
        EGO_LINUX_CHROME="${EGO_LINUX_CHROME}" \
        EGO_LINUX_LOW_MEMORY_MB="${EGO_LINUX_LOW_MEMORY_MB}" \
        EGO_LINUX_WINDOW_BACKEND="${EGO_LINUX_WINDOW_BACKEND}" \
        EGO_LINUX_TASK_SPACE_STORAGE="${EGO_LINUX_TASK_SPACE_STORAGE:-}" \
        DISPLAY="${DISPLAY_NUM}" \
        sh -c 'ego-browser --open && ego-browser --spaces' >/tmp/ego-open.log 2>&1 || true
    ) </dev/null &
  )
fi

unset AGENT_PC_MCP_TOKEN AGENT_PC_VNC_PASSWORD VNC_PASS

# Pass the MCP token via an unlinked here-string FD 3 (no child process, no env var, no disk path).
if [[ -n "${MCP_TOKEN}" ]]; then
  exec 3<<<"${MCP_TOKEN}"
  unset MCP_TOKEN
  export AGENT_PC_TOKEN_FD="3"
  exec gosu "${AGENT_USER}" node /opt/agent-pc/mcp-http-server.mjs
else
  unset MCP_TOKEN
  exec gosu "${AGENT_USER}" node /opt/agent-pc/mcp-http-server.mjs
fi
