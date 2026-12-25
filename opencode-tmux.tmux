#!/bin/sh
# TPM entry point for opencode-tmux-notifier.

CURRENT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

get_tmux_option() {
  _opt="$1"
  _default="$2"
  _val=$(tmux show-option -gv "$_opt" 2>/dev/null)
  if [ $? -eq 0 ]; then
    printf '%s' "$_val"
  else
    printf '%s' "$_default"
  fi
}

get_tmux_window_option() {
  _opt="$1"
  _default="$2"
  _val=$(tmux show-option -gwv "$_opt" 2>/dev/null)
  if [ $? -eq 0 ]; then
    printf '%s' "$_val"
    return 0
  fi
  _val=$(tmux show-option -gv "$_opt" 2>/dev/null)
  if [ $? -eq 0 ]; then
    printf '%s' "$_val"
  else
    printf '%s' "$_default"
  fi
}

is_truthy() {
  case "$1" in
    on|true|1|yes|ON|TRUE|YES) return 0 ;;
    *) return 1 ;;
  esac
}

replace_all() {
  OC_SRC="$1" OC_PAT="$2" OC_REP="$3" awk '
    BEGIN {
      src = ENVIRON["OC_SRC"]
      pat = ENVIRON["OC_PAT"]
      rep = ENVIRON["OC_REP"]
      if (pat == "") {
        printf "%s", src
        exit
      }
      plen = length(pat)
      out = ""
      while ((idx = index(src, pat)) > 0) {
        out = out substr(src, 1, idx - 1) rep
        src = substr(src, idx + plen)
      }
      printf "%s%s", out, src
    }
  '
}

extract_jobs() {
  OC_SRC="$1" awk '
    BEGIN {
      src = ENVIRON["OC_SRC"]
      out = ""
      n = length(src)
      i = 1
      while (i <= n) {
        if (substr(src, i, 2) == "##") {
          i += 2
          continue
        }
        if (substr(src, i, 2) == "#(") {
          depth = 1
          j = i + 2
          while (j <= n && depth > 0) {
            ch = substr(src, j, 1)
            if (ch == "(") depth++
            else if (ch == ")") depth--
            j++
          }
          if (depth == 0) {
            out = out substr(src, i, j - i)
            i = j
            continue
          }
          break
        }
        i++
      }
      printf "%s", out
    }
  '
}

escape_tmux_cond() {
  _escaped=$(replace_all "$1" "," "#,")
  replace_all "$_escaped" "}" "#}"
}

sh_quote() {
  _quoted=$(replace_all "$1" "'" "'\\''")
  printf "'%s'" "$_quoted"
}

build_badge_segment() {
  _state_opt="$1"
  _state_name="$2"
  _style="$3"
  _label="$4"

  if [ -z "$_label" ]; then
    return 0
  fi

  _esc_label=$(escape_tmux_cond "$_label")
  if [ -n "$_style" ]; then
    _esc_style=$(escape_tmux_cond "$_style")
    printf '#{?#{==:#{%s},%s}, #[%s]%s#[default],}' "$_state_opt" "$_state_name" "$_esc_style" "$_esc_label"
  else
    printf '#{?#{==:#{%s},%s}, %s,}' "$_state_opt" "$_state_name" "$_esc_label"
  fi
}

state_option=$(get_tmux_option "@oc_state_option" "@oc_state")
if [ -z "$state_option" ]; then
  state_option="@oc_state"
fi
case "$state_option" in
  @*) ;;
  *) state_option="@${state_option}" ;;
esac

jump_key=$(get_tmux_option "@oc_jump_key" "Tab")
manage_bell=$(get_tmux_option "@oc_manage_bell" "on")
auto_format=$(get_tmux_option "@oc_auto_format" "off")
hook_index=$(get_tmux_option "@oc_hook_index" "90")
case "$hook_index" in
  ""|*[!0-9]*) hook_index="90" ;;
esac

label_wait=$(get_tmux_option "@oc_label_wait" "!待输入")
label_err=$(get_tmux_option "@oc_label_err" "✗报错")
label_done=$(get_tmux_option "@oc_label_done" "✓完成")
label_run=$(get_tmux_option "@oc_label_run" "…")

style_wait=$(get_tmux_option "@oc_style_wait" "fg=black bg=yellow bold")
style_err=$(get_tmux_option "@oc_style_err" "fg=white bg=red bold")
style_done=$(get_tmux_option "@oc_style_done" "fg=black bg=green bold")
style_run=$(get_tmux_option "@oc_style_run" "fg=cyan")

seg_wait=$(build_badge_segment "$state_option" "wait" "$style_wait" "$label_wait")
seg_err=$(build_badge_segment "$state_option" "err" "$style_err" "$label_err")
seg_done=$(build_badge_segment "$state_option" "done" "$style_done" "$label_done")
seg_run=$(build_badge_segment "$state_option" "run" "$style_run" "$label_run")

oc_badge="${seg_wait}${seg_err}${seg_done}${seg_run}"
oc_current_badge="${seg_wait}${seg_err}"

status_script="${CURRENT_DIR}/scripts/oc-status.sh"
jump_script="${CURRENT_DIR}/scripts/oc-jump.sh"
status_script_q=$(sh_quote "$status_script")
jump_script_q=$(sh_quote "$jump_script")

oc_other_sessions="#(${status_script_q} '#{session_id}')"

if is_truthy "$manage_bell"; then
  tmux set-option -gw monitor-bell on
  tmux set-option -g bell-action other
  tmux set-option -g visual-bell off
fi

clear_hook="if -F \"#{||:#{==:#{${state_option}},done},#{==:#{${state_option}},err}}\" \"set -wu ${state_option}; refresh-client -S\""
tmux set-hook -g "after-select-window[${hook_index}]" "$clear_hook"
tmux set-hook -g "client-session-changed[${hook_index}]" "$clear_hook"

if [ -n "$jump_key" ]; then
  tmux bind-key "$jump_key" run-shell "${jump_script_q} '#{window_id}'"
fi

interpolate_value() {
  _v="$1"
  _v=$(replace_all "$_v" "#{oc_badge}" "$oc_badge")
  _v=$(replace_all "$_v" "#{oc_current_badge}" "$oc_current_badge")
  _v=$(replace_all "$_v" "#{oc_other_sessions}" "$oc_other_sessions")
  printf '%s' "$_v"
}

orig_win_fmt=$(get_tmux_window_option "window-status-format" "")
next_win_fmt=$(interpolate_value "$orig_win_fmt")
win_fmt_replaced=0
if [ "$next_win_fmt" != "$orig_win_fmt" ]; then
  tmux set-option -gw window-status-format "$next_win_fmt"
  win_fmt_replaced=1
fi

orig_cur_fmt=$(get_tmux_window_option "window-status-current-format" "")
next_cur_fmt=$(interpolate_value "$orig_cur_fmt")
cur_fmt_replaced=0
if [ "$next_cur_fmt" != "$orig_cur_fmt" ]; then
  tmux set-option -gw window-status-current-format "$next_cur_fmt"
  cur_fmt_replaced=1
fi

orig_status_left=$(get_tmux_option "status-left" "")
next_status_left=$(interpolate_value "$orig_status_left")
status_left_replaced=0
if [ "$next_status_left" != "$orig_status_left" ]; then
  tmux set-option -g status-left "$next_status_left"
  status_left_replaced=1
fi

orig_status_right=$(get_tmux_option "status-right" "")
next_status_right=$(interpolate_value "$orig_status_right")
status_right_replaced=0
if [ "$next_status_right" != "$orig_status_right" ]; then
  tmux set-option -g status-right "$next_status_right"
  status_right_replaced=1
fi

if is_truthy "$auto_format"; then
  if [ "$win_fmt_replaced" -eq 0 ]; then
    desired_win_fmt=" #I:#W${oc_badge} "
    if [ "$orig_win_fmt" != "$desired_win_fmt" ]; then
      tmux set-option -gw window-status-format "$desired_win_fmt"
    fi
  fi

  if [ "$cur_fmt_replaced" -eq 0 ]; then
    desired_cur_fmt=" #[fg=black bg=blue bold] #I:#W #[default]${oc_current_badge} "
    if [ "$orig_cur_fmt" != "$desired_cur_fmt" ]; then
      tmux set-option -gw window-status-current-format "$desired_cur_fmt"
    fi
  fi

  if [ "$status_left_replaced" -eq 0 ] && [ "$status_right_replaced" -eq 0 ]; then
    case "$next_status_left" in
      *"oc-status.sh"*) ;;
      *)
        # Preserve foreign #(...) background hooks (e.g. tmux-continuum's
        # continuum_save.sh) and stay idempotent across reloads.
        case "$orig_status_right" in
          *"oc-status.sh"*)
            # Already installed (reload or manual config): never clobber it.
            ;;
          *)
            # Keep every existing #(...) job verbatim as a prefix: hooks and
            # their output survive; the original surrounding style context
            # does not. Visible layout uses the auto-format default.
            preserved_jobs=$(extract_jobs "$orig_status_right")
            desired_status_right="${preserved_jobs}${oc_other_sessions}%H:%M"
            if [ "$orig_status_right" != "$desired_status_right" ]; then
              tmux set-option -g status-right "$desired_status_right"
            fi
            right_len=$(get_tmux_option "status-right-length" "0")
            case "$right_len" in
              ""|*[!0-9]*) right_len=0 ;;
            esac
            if [ "$right_len" -lt 80 ]; then
              tmux set-option -g status-right-length 80
            fi
            ;;
        esac
        ;;
    esac
  fi
fi
