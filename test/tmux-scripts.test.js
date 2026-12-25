import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const ENTRY_SCRIPT = join(ROOT_DIR, "opencode-tmux.tmux")
const STATUS_SCRIPT = join(ROOT_DIR, "scripts/oc-status.sh")
const JUMP_SCRIPT = join(ROOT_DIR, "scripts/oc-jump.sh")

const HAS_TMUX = spawnSync("tmux", ["-V"], { encoding: "utf8" }).status === 0

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  if (!("TMUX" in extra)) {
    delete env.TMUX
  }
  return env
}

function withIsolatedTmux(fn) {
  const dir = mkdtempSync(join(tmpdir(), "oc-tmux-test-"))
  chmodSync(dir, 0o700)
  const sock = join(dir, "sock")

  const tmux = (...args) =>
    execFileSync("tmux", ["-S", sock, ...args], {
      env: cleanEnv(),
      encoding: "utf8",
    }).replace(/\n$/, "")

  let serverPid = ""
  const runWithServer = (cmd, args = [], extraEnv = {}) => {
    if (!serverPid) {
      serverPid = tmux("display-message", "-p", "#{pid}")
    }
    return execFileSync(cmd, args, {
      env: cleanEnv({
        TMUX: `${sock},${serverPid},0`,
        ...extraEnv,
      }),
      encoding: "utf8",
    })
  }

  try {
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "alpha", "sleep 30")
    serverPid = tmux("display-message", "-p", "#{pid}")
    return fn({ dir, sock, serverPid, tmux, runWithServer })
  } finally {
    try {
      execFileSync("tmux", ["-S", sock, "kill-server"], { env: cleanEnv(), stdio: "ignore" })
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

function withMockJumpEnv({ listOutput, metaOutput }, fn) {
  const dir = mkdtempSync(join(tmpdir(), "oc-jump-mock-"))
  const logFile = join(dir, "tmux-calls.log")
  const mockTmux = join(dir, "tmux")

  writeFileSync(
    mockTmux,
    `#!/bin/sh
if [ "$1" = "display-message" ] && [ "$2" = "-p" ]; then
  printf '%s' "$MOCK_META"
  exit 0
fi
if [ "$1" = "list-windows" ]; then
  printf '%s' "$MOCK_LIST"
  exit 0
fi
printf '%s\n' "$*" >> "$MOCK_LOG"
exit 0
`
  )
  chmodSync(mockTmux, 0o755)

  try {
    const stdout = execFileSync(JUMP_SCRIPT, [], {
      env: cleanEnv({
        PATH: `${dir}:${process.env.PATH || "/usr/bin:/bin"}`,
        MOCK_META: metaOutput,
        MOCK_LIST: listOutput,
        MOCK_LOG: logFile,
      }),
      encoding: "utf8",
    })
    let calls = []
    try {
      calls = readFileSync(logFile, "utf8").split("\n").filter(Boolean)
    } catch {}
    return fn({ stdout, calls })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("shell scripts syntax and permissions", () => {
  it("marks entry and helper scripts as executable", () => {
    for (const file of [ENTRY_SCRIPT, STATUS_SCRIPT, JUMP_SCRIPT]) {
      const mode = statSync(file).mode
      assert.notEqual(mode & 0o111, 0, `${file} should be executable`)
    }
  })

  it("passes POSIX sh -n syntax checks", () => {
    for (const file of [ENTRY_SCRIPT, STATUS_SCRIPT, JUMP_SCRIPT]) {
      const res = spawnSync("sh", ["-n", file], { encoding: "utf8" })
      assert.equal(res.status, 0, `sh -n failed for ${file}: ${res.stderr}`)
    }
  })
})

describe("tmux integration", { skip: !HAS_TMUX ? "tmux binary not installed" : false }, () => {
  it("interpolates placeholders without clobbering existing themes and stays idempotent", () => {
    withIsolatedTmux(({ tmux, runWithServer }) => {
      tmux("set-hook", "-g", "after-select-window[0]", "display-message user-hook")
      tmux("set-option", "-gw", "window-status-format", "[#I:#W#{oc_badge}]")
      tmux("set-option", "-gw", "window-status-current-format", "<#I:#W#{oc_current_badge}>")
      tmux("set-option", "-g", "status-right", "#{oc_other_sessions} | %H:%M")
      tmux("set-option", "-g", "status-left", "[#S] ")

      runWithServer(ENTRY_SCRIPT)

      const winFmt = tmux("show-option", "-gwv", "window-status-format")
      const curFmt = tmux("show-option", "-gwv", "window-status-current-format")
      const right = tmux("show-option", "-gv", "status-right")
      const left = tmux("show-option", "-gv", "status-left")

      assert.match(winFmt, /^\[#I:#W#\{\?#\{==:#\{@oc_state\},wait\}/)
      assert.doesNotMatch(winFmt, /#\{oc_badge\}/)
      assert.match(curFmt, /^<#I:#W#\{\?#\{==:#\{@oc_state\},wait\}/)
      assert.doesNotMatch(curFmt, /#\{oc_current_badge\}/)
      assert.ok(right.includes(STATUS_SCRIPT))
      assert.ok(right.endsWith(" | %H:%M"))
      assert.equal(left, "[#S] ")

      const hooks = tmux("show-hooks", "-g")
      assert.match(hooks, /after-select-window\[0\]/)
      assert.match(hooks, /after-select-window\[90\]/)
      assert.match(hooks, /client-session-changed\[90\]/)

      const keys = tmux("list-keys", "-T", "prefix", "Tab")
      assert.ok(keys.includes(JUMP_SCRIPT))

      // Re-run is idempotent
      runWithServer(ENTRY_SCRIPT)
      assert.equal(tmux("show-option", "-gwv", "window-status-format"), winFmt)
      assert.equal(tmux("show-option", "-gwv", "window-status-current-format"), curFmt)
      assert.equal(tmux("show-option", "-gv", "status-right"), right)
    })
  })

  it("supports status-left placeholder without overwriting status-right in auto-format mode", () => {
    withIsolatedTmux(({ tmux, runWithServer }) => {
      tmux("set-option", "-g", "@oc_auto_format", "on")
      tmux("set-option", "-g", "@oc_jump_key", "O")
      tmux("set-option", "-g", "@oc_hook_index", "95")
      tmux("set-option", "-g", "@oc_state_option", "custom_state")
      tmux("set-option", "-g", "status-left", "#{oc_other_sessions}[#S] ")
      tmux("set-option", "-g", "status-right", "USER_RIGHT")

      runWithServer(ENTRY_SCRIPT)

      const left = tmux("show-option", "-gv", "status-left")
      const right = tmux("show-option", "-gv", "status-right")
      assert.ok(left.includes(STATUS_SCRIPT))
      assert.equal(right, "USER_RIGHT")

      const hooks = tmux("show-hooks", "-g")
      assert.match(hooks, /after-select-window\[95\]/)
      assert.match(hooks, /@custom_state/)

      const keys = tmux("list-keys", "-T", "prefix", "O")
      assert.ok(keys.includes(JUMP_SCRIPT))

      // Re-run with @oc_auto_format still on leaves USER_RIGHT intact because status-left already has oc-status.sh
      runWithServer(ENTRY_SCRIPT)
      assert.equal(tmux("show-option", "-gv", "status-right"), "USER_RIGHT")
    })
  })

  it("supports @oc_auto_format 'on' matching original .tmux.conf output", () => {
    withIsolatedTmux(({ tmux, runWithServer }) => {
      tmux("set-option", "-g", "@oc_auto_format", "on")
      tmux("set-option", "-g", "status-right-length", "40")

      runWithServer(ENTRY_SCRIPT)

      const winFmt = tmux("show-option", "-gwv", "window-status-format")
      const curFmt = tmux("show-option", "-gwv", "window-status-current-format")
      const right = tmux("show-option", "-gv", "status-right")
      const rightLen = tmux("show-option", "-gv", "status-right-length")

      assert.equal(
        winFmt,
        " #I:#W#{?#{==:#{@oc_state},wait}, #[fg=black bg=yellow bold]!待输入#[default],}#{?#{==:#{@oc_state},err}, #[fg=white bg=red bold]✗报错#[default],}#{?#{==:#{@oc_state},done}, #[fg=black bg=green bold]✓完成#[default],}#{?#{==:#{@oc_state},run}, #[fg=cyan]…#[default],} "
      )
      assert.equal(
        curFmt,
        " #[fg=black bg=blue bold] #I:#W #[default]#{?#{==:#{@oc_state},wait}, #[fg=black bg=yellow bold]!待输入#[default],}#{?#{==:#{@oc_state},err}, #[fg=white bg=red bold]✗报错#[default],} "
      )
      assert.equal(right, `#('${STATUS_SCRIPT}' '#{session_id}')%H:%M`)
      assert.equal(rightLen, "80")

      // Re-run stays idempotent
      runWithServer(ENTRY_SCRIPT)
      assert.equal(tmux("show-option", "-gwv", "window-status-format"), winFmt)
      assert.equal(tmux("show-option", "-gwv", "window-status-current-format"), curFmt)
      assert.equal(tmux("show-option", "-gv", "status-right"), right)
    })
  })

  it("preserves continuum status-right hooks and stays idempotent across reloads", () => {
    withIsolatedTmux(({ tmux, runWithServer }) => {
      tmux("set-option", "-g", "@oc_auto_format", "on")
      tmux("set-option", "-g", "status-right", '#(/tmp/fake/continuum_save.sh) "user-right"')

      runWithServer(ENTRY_SCRIPT)

      const right = tmux("show-option", "-gv", "status-right")
      assert.ok(right.includes("#(/tmp/fake/continuum_save.sh)"))
      assert.ok(right.includes(STATUS_SCRIPT))
      assert.equal(right, `#(/tmp/fake/continuum_save.sh)#('${STATUS_SCRIPT}' '#{session_id}')%H:%M`)
      assert.equal(tmux("show-option", "-gv", "status-right-length"), "80")

      runWithServer(ENTRY_SCRIPT)
      runWithServer(ENTRY_SCRIPT)

      const reloadedRight = tmux("show-option", "-gv", "status-right")
      assert.equal(reloadedRight, right)
      assert.equal(reloadedRight.split("oc-status.sh").length - 1, 1)
      assert.equal(reloadedRight.split("continuum_save.sh").length - 1, 1)
    })
  })

  it("preserves a continuum hook injected after auto-format installation", () => {
    withIsolatedTmux(({ tmux, runWithServer }) => {
      tmux("set-option", "-g", "@oc_auto_format", "on")
      runWithServer(ENTRY_SCRIPT)

      const before = tmux("show-option", "-gv", "status-right")
      tmux("set-option", "-g", "status-right", `#(/tmp/fake/continuum_save.sh)${before}`)

      runWithServer(ENTRY_SCRIPT)
      const firstReload = tmux("show-option", "-gv", "status-right")
      runWithServer(ENTRY_SCRIPT)
      const right = tmux("show-option", "-gv", "status-right")

      assert.equal(right, firstReload)
      assert.equal(right, `#(/tmp/fake/continuum_save.sh)#('${STATUS_SCRIPT}' '#{session_id}')%H:%M`)
      assert.equal(right.split("oc-status.sh").length - 1, 1)
      assert.equal(right.split("continuum_save.sh").length - 1, 1)
    })
  })

  it("handles an empty status-right in auto-format mode", () => {
    withIsolatedTmux(({ tmux, runWithServer }) => {
      tmux("set-option", "-g", "@oc_auto_format", "on")
      tmux("set-option", "-g", "status-right", "")

      runWithServer(ENTRY_SCRIPT)

      const right = tmux("show-option", "-gv", "status-right")
      assert.equal(right, `#('${STATUS_SCRIPT}' '#{session_id}')%H:%M`)

      runWithServer(ENTRY_SCRIPT)
      assert.equal(tmux("show-option", "-gv", "status-right"), right)
    })
  })

  it("leaves foreign status-right jobs unchanged when auto-format is off", () => {
    withIsolatedTmux(({ tmux, runWithServer }) => {
      const original = "#(/tmp/fake/continuum_save.sh) %H:%M"
      tmux("set-option", "-g", "@oc_auto_format", "off")
      tmux("set-option", "-g", "status-right", original)

      runWithServer(ENTRY_SCRIPT)

      assert.equal(tmux("show-option", "-gv", "status-right"), original)
    })
  })

  const jobCases = [
    {
      name: "ignores escaped job markers",
      original: "##(literal) tail",
      expected: `#('${STATUS_SCRIPT}' '#{session_id}')%H:%M`,
    },
    {
      name: "preserves nested parentheses",
      original: "#(echo (foo)) tail",
      expected: `#(echo (foo))#('${STATUS_SCRIPT}' '#{session_id}')%H:%M`,
    },
    {
      name: "preserves multiple jobs in order",
      original: "#(a.sh) mid #(b.sh) end",
      expected: `#(a.sh)#(b.sh)#('${STATUS_SCRIPT}' '#{session_id}')%H:%M`,
    },
    {
      name: "discards an unterminated job",
      original: "#(unterminated",
      expected: `#('${STATUS_SCRIPT}' '#{session_id}')%H:%M`,
    },
  ]

  for (const { name, original, expected } of jobCases) {
    it(`extracts status-right jobs correctly: ${name}`, () => {
      withIsolatedTmux(({ tmux, runWithServer }) => {
        tmux("set-option", "-g", "@oc_auto_format", "on")
        tmux("set-option", "-g", "status-right", original)

        runWithServer(ENTRY_SCRIPT)

        assert.equal(tmux("show-option", "-gv", "status-right"), expected)
      })
    })
  }

  it("handles custom comma-separated styles, empty labels, disabled jump key, and bell off", () => {
    withIsolatedTmux(({ tmux, runWithServer }) => {
      tmux("set-option", "-g", "@oc_auto_format", "on")
      tmux("set-option", "-g", "@oc_jump_key", "")
      tmux("set-option", "-g", "@oc_manage_bell", "off")
      tmux("set-option", "-g", "@oc_label_wait", "!WAIT")
      tmux("set-option", "-g", "@oc_style_wait", "fg=#000000,bg=#fab387,bold")
      tmux("set-option", "-g", "@oc_label_run", "")
      tmux("set-option", "-gw", "monitor-bell", "off")

      runWithServer(ENTRY_SCRIPT)

      // Jump key disabled -> Tab should not be bound to oc-jump.sh
      const keys = tmux("list-keys", "-T", "prefix")
      assert.ok(!keys.includes(JUMP_SCRIPT))

      // Bell management skipped
      assert.equal(tmux("show-option", "-gwv", "monitor-bell"), "off")

      // Comma-separated style evaluates cleanly inside tmux conditional
      tmux("set-option", "-w", "@oc_state", "wait")
      const winFmt = tmux("show-option", "-gwv", "window-status-format")
      const rendered = tmux("display-message", "-p", winFmt)
      assert.match(rendered, /#\[fg=#000000,bg=#fab387,bold\]!WAIT#\[default\]/)

      // Empty @oc_label_run omits the run branch
      assert.ok(!winFmt.includes(",run}"))
    })
  })

  it("renders cross-session summary via oc-status.sh with default and custom options", () => {
    withIsolatedTmux(({ tmux, runWithServer }) => {
      tmux("new-session", "-d", "-s", "beta", "sleep 30")
      tmux("new-session", "-d", "-s", "gamma", "sleep 30")

      const alphaWin = tmux("display-message", "-p", "-t", "alpha:0", "#{window_id}")
      const alphaSess = tmux("display-message", "-p", "-t", "alpha:0", "#{session_id}")
      const betaSess = tmux("display-message", "-p", "-t", "beta:0", "#{session_id}")
      const betaWin = tmux("display-message", "-p", "-t", "beta:0", "#{window_id}")
      const betaWin2 = tmux("new-window", "-d", "-P", "-F", "#{window_id}", "-t", "beta", "sleep 30")
      const gammaWin = tmux("display-message", "-p", "-t", "gamma:0", "#{window_id}")

      // Current session windows are ignored; run is ignored; wait+err combine, done counts separately
      tmux("set-option", "-w", "-t", alphaWin, "@oc_state", "wait")
      tmux("set-option", "-w", "-t", betaWin, "@oc_state", "wait")
      tmux("set-option", "-w", "-t", betaWin2, "@oc_state", "err")
      tmux("set-option", "-w", "-t", gammaWin, "@oc_state", "done")
      const gammaWin2 = tmux("new-window", "-d", "-P", "-F", "#{window_id}", "-t", "gamma", "sleep 30")
      tmux("set-option", "-w", "-t", gammaWin2, "@oc_state", "run")

      const out = runWithServer(STATUS_SCRIPT, [alphaSess])
      assert.equal(
        out,
        "#[fg=black bg=yellow bold] 其他Session:!2 #[default] #[fg=black bg=green bold] 其他Session:✓1 #[default] "
      )

      // Custom prefix, style, and state option
      tmux("set-option", "-g", "@oc_state_option", "@my_oc")
      tmux("set-option", "-g", "@oc_status_other_wait_prefix", "Other:!")
      tmux("set-option", "-g", "@oc_status_other_done_prefix", "Done:")
      tmux("set-option", "-g", "@oc_status_other_wait_style", "fg=red")
      tmux("set-option", "-g", "@oc_status_other_done_style", "fg=green")
      tmux("set-option", "-w", "-t", betaWin, "@my_oc", "err")
      tmux("set-option", "-w", "-t", alphaWin, "@my_oc", "done")

      const customOut = runWithServer(STATUS_SCRIPT, [betaSess])
      assert.equal(customOut, "#[fg=green] Done:1 #[default] ")
    })
  })
})

describe("oc-jump.sh priority and wrap-around behavior", () => {
  const sep = "\x1f"

  it("prioritizes wait/err over done and wraps around from current window", () => {
    const list = [
      "$1 @1 done",
      "$1 @2 wait",
      "$2 @3 run",
      "$2 @4 err",
      "$3 @5 done",
    ].join("\n")

    // From @2 ($1): next urgent is @4 in $2 (cross-session switch-client + select-window)
    withMockJumpEnv(
      {
        metaOutput: `@2${sep}@oc_state${sep}${sep}_`,
        listOutput: list,
      },
      ({ calls }) => {
        assert.deepEqual(calls, ["switch-client -t $2", "select-window -t @4"])
      }
    )

    // From @4 ($2): wrap around to first urgent @2 in $1
    withMockJumpEnv(
      {
        metaOutput: `@4${sep}@oc_state${sep}${sep}_`,
        listOutput: list,
      },
      ({ calls }) => {
        assert.deepEqual(calls, ["switch-client -t $1", "select-window -t @2"])
      }
    )

    // Same-session urgent jump only calls select-window
    withMockJumpEnv(
      {
        metaOutput: `@1${sep}@oc_state${sep}${sep}_`,
        listOutput: "$1 @1 run\n$1 @2 wait\n$2 @3 done",
      },
      ({ calls }) => {
        assert.deepEqual(calls, ["select-window -t @2"])
      }
    )

    // Falls back to done when no wait/err exists, wrapping around
    withMockJumpEnv(
      {
        metaOutput: `@5${sep}@oc_state${sep}${sep}_`,
        listOutput: "$1 @1 done\n$2 @3 run\n$3 @5 ",
      },
      ({ calls }) => {
        assert.deepEqual(calls, ["switch-client -t $1", "select-window -t @1"])
      }
    )
  })

  it("shows empty message (default and custom) when no actionable windows exist", () => {
    withMockJumpEnv(
      {
        metaOutput: `@1${sep}@oc_state${sep}${sep}_`,
        listOutput: "$1 @1 wait\n$2 @2 run\n",
      },
      ({ calls }) => {
        assert.deepEqual(calls, ["display-message 所有 Session 均无待处理的 OpenCode 窗口"])
      }
    )

    withMockJumpEnv(
      {
        metaOutput: `@1${sep}custom_state${sep}No pending windows${sep}_`,
        listOutput: "$1 @1 done\n",
      },
      ({ calls }) => {
        assert.deepEqual(calls, ["display-message No pending windows"])
      }
    )
  })
})
