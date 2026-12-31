#!/bin/sh
# Idempotent seeder for Pocket ID local dev setup.
# Creates groups, users, an OIDC client, and one-time login tokens,
# then writes .env.development.local and data/dev-oidc-logins.txt.
#
# Required env vars (set by docker-compose.local.yml):
#   POCKET_ID_URL         - e.g. http://pocket-id:1411
#   POCKET_ID_API_KEY     - value of STATIC_API_KEY in pocket-id service
#   APP_CALLBACK_URL      - e.g. http://localhost:3000/api/auth/callback
#   OUTPUT_ENV_FILE       - path to write OIDC env vars
#   OUTPUT_LOGINS_FILE    - path to write one-time login URLs

set -eu

# The container runs as root so that it can write to the checkout, which would leave these files owned by root.
WORKSPACE_DIR=$(dirname "${OUTPUT_ENV_FILE}")
OWNER=$(stat -c '%u:%g' "${WORKSPACE_DIR}")

API="${POCKET_ID_URL}/api/admin"
AUTH_HEADER="X-API-Key: ${POCKET_ID_API_KEY}"

log() { printf '[seed-pocketid] %s\n' "$1" >&2; }

# No jq dependency; uses only sh builtins + sed + grep.
get_field() {
  printf '%s' "$1" | grep -o "\"$2\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" | head -1 | sed 's/.*"[^"]*"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/'
}

hand_to_owner() {
  [ "$(stat -c '%u:%g' "$1")" = "${OWNER}" ] && return
  chown "${OWNER}" "$1" || log "  WARNING: could not make ${OWNER} the owner of $1"
}

# These files hold the client secret and links that sign in as admin.
make_private() {
  hand_to_owner "$1"
  [ "$(stat -c '%a' "$1")" = 600 ] || chmod 600 "$1"
}

get_first_id() {
  printf '%s' "$1" | grep -o '"id"[[:space:]]*:[[:space:]]*"[^"]*"' | head -1 | sed 's/.*"\([^"]*\)".*/\1/'
}

# Docker creates this folder as root when it mounts it, and bun dev keeps the stacks repository in it.
LOGINS_DIR=$(dirname "${OUTPUT_LOGINS_FILE}")
mkdir -p "${LOGINS_DIR}"
hand_to_owner "${LOGINS_DIR}"

log "Step 1: ensuring user groups..."

ensure_group() {
  name="$1"
  friendly="$2"

  resp=$(curl -sSf -H "${AUTH_HEADER}" "${API}/user-groups?search=${name}")
  id=$(get_first_id "$resp")

  # Verify the returned record matches exactly; substring search can return a wrong group.
  if [ -n "$id" ] && ! printf '%s' "$resp" | grep -q "\"name\":\"${name}\""; then
    id=""
  fi

  if [ -z "$id" ]; then
    log "  creating group '${name}'"
    resp=$(curl -sSf -H "${AUTH_HEADER}" -H 'Content-Type: application/json' \
      -X POST "${API}/user-groups" \
      -d "{\"name\":\"${name}\",\"friendlyName\":\"${friendly}\"}")
    id=$(get_field "$resp" "id")
    if [ -z "$id" ]; then
      log "  ERROR: failed to create group '${name}': ${resp}"
      exit 1
    fi
  else
    log "  group '${name}' already exists (id=${id})"
  fi

  printf '%s' "$id"
}

GROUP_ADMINS=$(ensure_group "homelab-admins" "Homelab Admins")
GROUP_OPERATORS=$(ensure_group "homelab-operators" "Homelab Operators")
GROUP_VIEWERS=$(ensure_group "homelab-viewers" "Homelab Viewers")

log "Step 2: ensuring users..."

ensure_user() {
  username="$1"
  first_name="$2"
  is_admin="$3"
  group_id="$4"

  resp=$(curl -sSf -H "${AUTH_HEADER}" "${API}/users?search=${username}")
  id=$(get_first_id "$resp")

  # Verify the returned record matches exactly; substring search can return a wrong user.
  if [ -n "$id" ] && ! printf '%s' "$resp" | grep -q "\"username\":\"${username}\""; then
    id=""
  fi

  if [ -z "$id" ]; then
    log "  creating user '${username}'"
    resp=$(curl -sSf -H "${AUTH_HEADER}" -H 'Content-Type: application/json' \
      -X POST "${API}/users" \
      -d "{\"username\":\"${username}\",\"firstName\":\"${first_name}\",\"lastName\":\"Dev\",\"email\":\"${username}@example.com\",\"isAdmin\":${is_admin},\"userGroupIds\":[\"${group_id}\"]}")
    id=$(get_field "$resp" "id")
    if [ -z "$id" ]; then
      log "  ERROR: failed to create user '${username}': ${resp}"
      exit 1
    fi
  else
    log "  user '${username}' already exists (id=${id})"
  fi

  printf '%s' "$id"
}

USER_ADMIN_ID=$(ensure_user "dev-admin" "Dev Admin" "true" "${GROUP_ADMINS}")
USER_OPERATOR_ID=$(ensure_user "dev-operator" "Dev Operator" "false" "${GROUP_OPERATORS}")
USER_VIEWER_ID=$(ensure_user "dev-viewer" "Dev Viewer" "false" "${GROUP_VIEWERS}")

log "Step 3: ensuring OIDC client..."

CLIENT_ID="homelab-manager-dev"
CLIENT_SECRET=""

resp=$(curl -sSf -H "${AUTH_HEADER}" "${API}/clients")
existing_id=$(printf '%s' "$resp" | grep -o "\"id\"[[:space:]]*:[[:space:]]*\"${CLIENT_ID}\"" | head -1)

# Derive the logout redirect URI from the callback URL origin
APP_ORIGIN=$(printf '%s' "${APP_CALLBACK_URL}" | sed 's|\(https\?://[^/]*\).*|\1|')
APP_LOGOUT_URL="${APP_ORIGIN}/login"

if [ -z "$existing_id" ]; then
  log "  creating OIDC client '${CLIENT_ID}'"
  curl -sSf -H "${AUTH_HEADER}" -H 'Content-Type: application/json' \
    -X POST "${API}/clients" \
    -d "{\"id\":\"${CLIENT_ID}\",\"name\":\"Homelab Manager (dev)\",\"callbackURLs\":[\"${APP_CALLBACK_URL}\"],\"logoutCallbackURLs\":[\"${APP_LOGOUT_URL}\"],\"isPublic\":false}" \
    > /dev/null
else
  log "  OIDC client '${CLIENT_ID}' already exists"
  curl -sSf -H "${AUTH_HEADER}" -H 'Content-Type: application/json' \
    -X PUT "${API}/clients/${CLIENT_ID}" \
    -d "{\"name\":\"Homelab Manager (dev)\",\"callbackURLs\":[\"${APP_CALLBACK_URL}\"],\"logoutCallbackURLs\":[\"${APP_LOGOUT_URL}\"],\"isPublic\":false}" \
    > /dev/null
  if [ -f "${OUTPUT_ENV_FILE}" ]; then
    CLIENT_SECRET=$(sed -n 's/^OIDC_CLIENT_SECRET=//p' "${OUTPUT_ENV_FILE}")
  fi
  # Another checkout can have wiped the shared Pocket ID since, which leaves an old secret here.
  client=$(curl -sSf -H "${AUTH_HEADER}" "${API}/clients/${CLIENT_ID}")
  prefixes=$(printf '%s' "${client}" | grep -o '"prefix":"[^"]\{1,\}"' | cut -d'"' -f4)
  known=""
  for prefix in ${prefixes}; do
    case "${CLIENT_SECRET}" in "${prefix}"*) known=yes ;; esac
  done
  if [ -n "${CLIENT_SECRET}" ] && [ -n "${prefixes}" ] && [ -z "${known}" ]; then
    log "  Pocket ID does not know the saved client secret"
    CLIENT_SECRET=""
  fi
fi

# Pocket ID shows a secret only when it creates one, so a run that never saved it needs a new one.
if [ -z "$CLIENT_SECRET" ]; then
  # Pocket ID refuses a 21st secret for a client, and it lists the oldest one first.
  secrets=$(curl -sSf -H "${AUTH_HEADER}" "${API}/clients/${CLIENT_ID}/secrets")
  if [ "$(printf '%s' "${secrets}" | grep -o '"id"' | wc -l)" -ge 20 ]; then
    log "  deleting the oldest client secret, because Pocket ID keeps at most 20. If sign-in fails in another checkout, run 'bun run dev:local:seed' there"
    curl -sSf -H "${AUTH_HEADER}" -X DELETE "${API}/clients/${CLIENT_ID}/secrets/$(get_first_id "${secrets}")"
  fi
  log "  creating a client secret. If bun dev is running, start it again to use it"
  secret_resp=$(curl -sSf -H "${AUTH_HEADER}" -H 'Content-Type: application/json' \
    -X POST "${API}/clients/${CLIENT_ID}/secrets" \
    -d '{}')
  CLIENT_SECRET=$(get_field "$secret_resp" "secret")
  if [ -z "$CLIENT_SECRET" ]; then
    log "  ERROR: failed to create a client secret: ${secret_resp}"
    exit 1
  fi
fi

log "Step 4: writing ${OUTPUT_ENV_FILE}..."

# Rewrite internal container URL to the host-accessible URL for the browser.
# The seeder runs inside Docker but the browser (on the host) calls localhost:1411.
ISSUER_URL_EXTERNAL=$(printf '%s' "${POCKET_ID_URL}" | sed 's|http://pocket-id:|http://localhost:|')

env_content=$(cat <<EOF
# Auto-generated by pocket-id-seeder. Do not edit manually; run dev:local:seed to regenerate.
# Overrides the AUTH_DISABLED=true dev default in .env so OIDC login is exercised locally.
AUTH_DISABLED=false
OIDC_ISSUER_URL=${ISSUER_URL_EXTERNAL}
OIDC_CLIENT_ID=${CLIENT_ID}
OIDC_CLIENT_SECRET=${CLIENT_SECRET}
OIDC_REDIRECT_URI=${APP_CALLBACK_URL}
OIDC_ROLE_ADMIN=homelab-admins
OIDC_ROLE_OPERATOR=homelab-operators
OIDC_ROLE_VIEWER=homelab-viewers
EOF
)
# A write restarts a running bun dev, and a restart fails its pending deploys.
if [ "$(cat "${OUTPUT_ENV_FILE}" 2>/dev/null)" != "${env_content}" ]; then
  printf '%s\n' "${env_content}" > "${OUTPUT_ENV_FILE}"
fi
make_private "${OUTPUT_ENV_FILE}"

log "Step 5: generating one-time login tokens..."

get_one_time_token() {
  user_id="$1"
  resp=$(curl -sSf -H "${AUTH_HEADER}" -H 'Content-Type: application/json' \
    -X POST "${API}/users/${user_id}/one-time-access-token" \
    -d '{"ttl":"720h"}')
  token=$(get_field "$resp" "token")
  if [ -z "$token" ]; then
    log "  ERROR: failed to get token for user ${user_id}: ${resp}"
    exit 1
  fi
  printf '%s' "$token"
}

TOKEN_ADMIN=$(get_one_time_token "${USER_ADMIN_ID}")
TOKEN_OPERATOR=$(get_one_time_token "${USER_OPERATOR_ID}")
TOKEN_VIEWER=$(get_one_time_token "${USER_VIEWER_ID}")

log "Step 6: writing ${OUTPUT_LOGINS_FILE}..."

cat > "${OUTPUT_LOGINS_FILE}" <<EOF
# Auto-generated by pocket-id-seeder. Run dev:local:seed to regenerate tokens.
# Each URL is a one-time login link (valid 720h). Opening it in a browser logs you in as that role.

dev-admin (role: admin):
  ${ISSUER_URL_EXTERNAL}/lc/${TOKEN_ADMIN}

dev-operator (role: operator):
  ${ISSUER_URL_EXTERNAL}/lc/${TOKEN_OPERATOR}

dev-viewer (role: viewer):
  ${ISSUER_URL_EXTERNAL}/lc/${TOKEN_VIEWER}
EOF

make_private "${OUTPUT_LOGINS_FILE}"

log "Login links are in data/dev-oidc-logins.txt"
log "Done. Start the dev server with: bun dev"
