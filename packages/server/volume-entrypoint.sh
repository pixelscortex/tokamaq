#!/bin/sh
set -eu
: "${TOKAMAQ_VOLUME_WORKSPACE_ID:?Workspace identity required}"
if [ -n "${SURREAL_URL:-}" ] || ! mountpoint -q /data; then
  echo 'Refusing to start a volume workspace without its dedicated disk or with remote persistence enabled.' >&2
  exit 1
fi
# Never change ownership recursively or follow links from the volume.
chown --no-dereference tokamaq:tokamaq /data
exec setpriv --reuid=tokamaq --regid=tokamaq --clear-groups --no-new-privs \
  tokamaq-server --plugins /data/plugins --data /data/store
