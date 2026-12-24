#!/bin/sh
set -eu

node /app/libre-box/merge-config.js \
    /app/libre-box/config/librechat.yaml \
    /app/libre-box/config/librechat.override.yaml \
    "${CONFIG_PATH}"

exec docker-entrypoint.sh "$@"