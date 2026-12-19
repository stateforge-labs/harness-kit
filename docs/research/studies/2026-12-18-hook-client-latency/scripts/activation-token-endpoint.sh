#!/bin/sh
# Times the Authentik token endpoint with a refused refresh token (no secret is used): 20 POSTs, a new TLS connection each.
# Usage: activation-token-endpoint.sh https://<authentik-host>/application/o/token/ <client id>
set -eu
for _ in $(seq 20); do
  curl -s -o /dev/null -w '%{http_code} %{time_connect} %{time_appconnect} %{time_total}\n' \
    --data-urlencode grant_type=refresh_token --data-urlencode refresh_token=invalid-probe --data-urlencode "client_id=$2" "$1"
done
