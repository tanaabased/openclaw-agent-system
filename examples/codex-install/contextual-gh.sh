#!/bin/sh
set -eu
test "$#" = 2 && test "$1" = api && test "$2" = user || exit 1
case "${GH_TOKEN-}" in
  fixture-grant) login=fixture-managed ;;
  '') login=fixture-host ;;
  *) exit 1 ;;
esac
printf '{"login":"%s","node_id":"%s"}\n' "$login" "$login"
