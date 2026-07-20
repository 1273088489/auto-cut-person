#!/bin/sh
set -eu

umask 077
db_password="$(cat "${NEW_API_DB_PASSWORD_FILE:?NEW_API_DB_PASSWORD_FILE is required}")"
session_secret="$(cat "${NEW_API_SESSION_SECRET_FILE:?NEW_API_SESSION_SECRET_FILE is required}")"

if [ -z "$db_password" ] || [ -z "$session_secret" ]; then
  echo "New API secret file is empty" >&2
  exit 2
fi

case "$db_password" in
  *[!A-Za-z0-9._~-]*)
    echo "New API database password must use URL-safe unreserved characters" >&2
    exit 2
    ;;
esac
case "${NEW_API_DB_USER:-newapi}:${NEW_API_DB_NAME:-newapi}" in
  *[!A-Za-z0-9._~:-]*)
    echo "New API database user/name contains unsupported characters" >&2
    exit 2
    ;;
esac
case "$session_secret" in
  *[!A-Za-z0-9._~-]*)
    echo "New API session secret must use URL-safe unreserved characters" >&2
    exit 2
    ;;
esac

export SQL_DSN="postgresql://${NEW_API_DB_USER:-newapi}:${db_password}@new-api-db:5432/${NEW_API_DB_NAME:-newapi}"
export SESSION_SECRET="$session_secret"
unset db_password session_secret

if [ "$(id -u)" -eq 0 ]; then
  exec setpriv --reuid=65532 --regid=65532 --clear-groups /one-api "$@"
fi

exec /one-api "$@"
