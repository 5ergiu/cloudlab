#!/bin/sh
set -eu

umask 077
oci="$HOME/.local/share/cloudlab-tools/oci/bin/oci"
if [ ! -x "$oci" ]; then
  printf '%s\n' 'Cloudlab OCI CLI is missing. See docs/operations.md#local-toolchain.' >&2
  exit 1
fi

mkdir -p "$HOME/.oci/sessions/cloudlab-admin"
exec "$oci" session authenticate \
  --region eu-frankfurt-1 \
  --profile-name CLOUDLAB_ADMIN \
  --config-location "$HOME/.oci/config" \
  --token-location "$HOME/.oci/sessions/cloudlab-admin"
