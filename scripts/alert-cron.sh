#!/bin/sh
# Checks one validator and sends a Telegram or ntfy message when something changed.
# For cron, on a computer that is not your node: if the node's host or its line goes
# down, an alert that runs there goes down with it.
#
# It only reads the public page. It needs no access to your node and no private key.
#
#   alert-cron.sh [--test] [CONFIG]      default: ~/.config/casper-alert.env
#
# --test always sends a message, also when nothing changed. Use it after every change to
# the settings.
#
# CONFIG holds the settings as VAR=value lines. Keep it to yourself (chmod 600):
#   VALIDATOR_KEY=01…           your validator's public key
#   NTFY_URL=https://ntfy.sh/…  and/or the next two. Topic names are case-sensitive.
#   TELEGRAM_BOT_TOKEN=…
#   TELEGRAM_CHAT_ID=…
#   PATH=/opt/node/bin:$PATH    only if cron doesn't find node
#
# Quiet when there is nothing new. Any output or a non-zero exit code is a problem.
set -eu

test=
if [ "${1:-}" = --test ]; then
  test=--test
  shift
fi
config=${1:-$HOME/.config/casper-alert.env}
case $config in */*) ;; *) config=./$config ;; esac
. "$config"

here=$(dirname "$0")
state=$config.state
next=$state.new

if [ -z "${NTFY_URL:-}${TELEGRAM_BOT_TOKEN:-}" ]; then
  echo "Set NTFY_URL, or TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID, in $config" >&2
  exit 1
fi

# The URLs are secrets, so they go in on stdin: arguments show up in the process list.
send() {
  url=$1
  shift
  printf 'url = "%s"\n' "$url" |
    curl --config - --silent --show-error --fail --retry 3 --max-time 20 --output /dev/null "$@"
}

rm -f "$next"
if [ -f "$state" ]; then cp "$state" "$next"; fi
message=$(node "$here/alert.mjs" "${VALIDATOR_KEY:-}" --state "$next" --quiet $test)

if [ -n "$message" ]; then
  if [ -n "${TELEGRAM_BOT_TOKEN:-}" ]; then
    send "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
      --data-urlencode "chat_id=${TELEGRAM_CHAT_ID:-}" \
      --data-urlencode "text=$message" \
      --data-urlencode 'link_preview_options={"is_disabled":true}'
  fi
  if [ -n "${NTFY_URL:-}" ]; then
    send "$NTFY_URL" \
      --header "Title: $(printf '%s\n' "$message" | head -n 1)" \
      --data-raw "$(printf '%s\n' "$message" | tail -n +2)"
  fi
fi

# Last, so that a message that could not be sent is tried again next time.
mv "$next" "$state"
