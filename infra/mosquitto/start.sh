#!/bin/sh
# Copy the private files to memory with strict permissions, because files
# mounted from Windows appear readable by everyone inside the container.
set -eu
umask 077
cp /config/generated/passwd /config/generated/acl /config/generated/server.crt /config/generated/server.key /run/mosquitto/
exec mosquitto -c /config/mosquitto.conf
