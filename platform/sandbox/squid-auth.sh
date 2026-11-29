# shellcheck shell=sh
# Squid's basic auth helper (auth_param basic program in squid.conf). Protocol: one "user password"
# line in (URL-escaped; the password is hex and the user plain letters, so nothing is escaped), "OK" or
# "ERR" out. The password file is read on every request, so a new Secret value applies without a
# restart. Uses only shell builtins.
while read -r user pass rest; do
  expected=""
  read -r expected < /etc/sandbox-egress-auth/password || true
  if [ -n "$expected" ] && [ -z "$rest" ] && [ "$user" = sandbox ] && [ "$pass" = "$expected" ]; then
    echo OK
  else
    echo ERR
  fi
done
