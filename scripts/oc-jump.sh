#!/bin/sh
# Cross-session jump to next pending OpenCode tmux window.
# Priority: wait/err first, then done; wraps around from current window.

SEP=$(printf '\037')
meta=$(tmux display-message -p "#{window_id}${SEP}#{@oc_state_option}${SEP}#{@oc_jump_empty_message}${SEP}_" 2>/dev/null) || meta=""

detected_win=""
state_opt=""
empty_msg=""
sentinel=""

if [ -n "$meta" ]; then
  OLD_IFS="$IFS"
  IFS="$SEP"
  read -r detected_win state_opt empty_msg sentinel <<EOF
$meta
EOF
  IFS="$OLD_IFS"
fi

cur_win="${1:-$detected_win}"
state_opt="${state_opt:-@oc_state}"
case "$state_opt" in
  @*) ;;
  *) state_opt="@${state_opt}" ;;
esac
empty_msg="${empty_msg:-所有 Session 均无待处理的 OpenCode 窗口}"

list=$(tmux list-windows -a -F "#{session_id} #{window_id} #{${state_opt}}" 2>/dev/null)

result=$(printf '%s\n' "$list" | OC_CUR="$cur_win" OC_SEP="$SEP" awk '
  BEGIN {
    cur = ENVIRON["OC_CUR"]
    sep = ENVIRON["OC_SEP"]
  }
  $2 == cur {
    cur_sess = $1
    seen = 1
    next
  }
  $3 == "wait" || $3 == "err" {
    if (!first_u_w) {
      first_u_s = $1
      first_u_w = $2
    }
    if (seen && !next_u_w) {
      next_u_s = $1
      next_u_w = $2
    }
  }
  $3 == "done" {
    if (!first_d_w) {
      first_d_s = $1
      first_d_w = $2
    }
    if (seen && !next_d_w) {
      next_d_s = $1
      next_d_w = $2
    }
  }
  END {
    if (next_u_w) {
      ts = next_u_s
      tw = next_u_w
    } else if (first_u_w) {
      ts = first_u_s
      tw = first_u_w
    } else if (next_d_w) {
      ts = next_d_s
      tw = next_d_w
    } else if (first_d_w) {
      ts = first_d_s
      tw = first_d_w
    }
    if (tw) printf "%s%s%s%s%s\n", cur_sess, sep, ts, sep, tw
  }
')

if [ -z "$result" ]; then
  tmux display-message "$empty_msg"
  exit 0
fi

OLD_IFS="$IFS"
IFS="$SEP"
read -r cur_sess target_sess target_win <<EOF
$result
EOF
IFS="$OLD_IFS"

if [ "$target_sess" = "$cur_sess" ]; then
  tmux select-window -t "$target_win"
else
  tmux switch-client -t "$target_sess" && tmux select-window -t "$target_win"
fi
