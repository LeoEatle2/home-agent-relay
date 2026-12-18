#!/bin/sh
set -eu
exec sh "$(dirname "$0")/signed-smoke.sh"
