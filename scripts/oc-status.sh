#!/bin/sh
# Cross-session summary status for OpenCode tmux windows.

SEP=$(printf '\037')
meta=$(tmux display-message -p "#{session_id}${SEP}#{@oc_state_option}${SEP}#{@oc_status_other_wait_prefix}${SEP}#{@oc_status_other_done_prefix}${SEP}#{@oc_status_other_wait_style}${SEP}#{@oc_status_other_done_style}${SEP}_" 2>/dev/null) || meta=""

detected_cur=""
state_opt=""
wait_prefix=""
done_prefix=""
wait_style=""
done_style=""
sentinel=""

if [ -n "$meta" ]; then
  OLD_IFS="$IFS"
  IFS="$SEP"
  read -r detected_cur state_opt wait_prefix done_prefix wait_style done_style sentinel <<EOF
$meta
EOF
  IFS="$OLD_IFS"
fi

cur="${1:-$detected_cur}"
state_opt="${state_opt:-@oc_state}"
case "$state_opt" in
  @*) ;;
  *) state_opt="@${state_opt}" ;;
esac
wait_prefix="${wait_prefix:-其他Session:!}"
done_prefix="${done_prefix:-其他Session:✓}"
wait_style="${wait_style:-fg=black bg=yellow bold}"
done_style="${done_style:-fg=black bg=green bold}"

tmux list-windows -a -F "#{session_id} #{${state_opt}}" 2>/dev/null |
  OC_CUR="$cur" \
  OC_WAIT_PREFIX="$wait_prefix" \
  OC_DONE_PREFIX="$done_prefix" \
  OC_WAIT_STYLE="$wait_style" \
  OC_DONE_STYLE="$done_style" \
  awk '
    BEGIN {
      cur = ENVIRON["OC_CUR"]
      wp = ENVIRON["OC_WAIT_PREFIX"]
      dp = ENVIRON["OC_DONE_PREFIX"]
      ws = ENVIRON["OC_WAIT_STYLE"]
      ds = ENVIRON["OC_DONE_STYLE"]
    }
    $1 != cur && ($2 == "wait" || $2 == "err") { w++ }
    $1 != cur && $2 == "done" { d++ }
    END {
      if (w > 0) printf "#[%s] %s%d #[default] ", ws, wp, w
      if (d > 0) printf "#[%s] %s%d #[default] ", ds, dp, d
    }
  '
