import { execFile } from "node:child_process"
import { realpathSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export const HANDLED_TYPES = new Set([
  "session.created",
  "session.moved",
  "session.deleted",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
])

export const DEFAULT_OPTIONS = {
  stateOption: "@oc_state",
  bell: true,
  clearDoneIfViewed: true,
}

export function normalizeStateOption(value) {
  if (typeof value !== "string") return DEFAULT_OPTIONS.stateOption
  const trimmed = value.trim()
  if (!trimmed) return DEFAULT_OPTIONS.stateOption
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`
}

export function resolveOptions(rawOptions = {}) {
  const opts = rawOptions && typeof rawOptions === "object" ? rawOptions : {}
  return {
    stateOption: normalizeStateOption(opts.stateOption),
    bell: opts.bell !== undefined ? Boolean(opts.bell) : DEFAULT_OPTIONS.bell,
    clearDoneIfViewed:
      opts.clearDoneIfViewed !== undefined
        ? Boolean(opts.clearDoneIfViewed)
        : DEFAULT_OPTIONS.clearDoneIfViewed,
  }
}

export function buildPaneFormat(stateOption = DEFAULT_OPTIONS.stateOption) {
  const opt = normalizeStateOption(stateOption)
  return `#{window_id}\t#{window_active}\t#{session_attached}\t#{pane_id}\t#{pane_tty}\t#{pane_current_command}\t#{pane_current_path}\t#{${opt}}`
}

export function normalizeDir(dir, realpath = realpathSync) {
  if (!dir) return ""
  let resolved = dir
  try {
    resolved = realpath(dir)
  } catch {}
  return resolved.length > 1 && resolved.endsWith("/") ? resolved.slice(0, -1) : resolved
}

export function getSessionID(event) {
  if (event?.type === "form.created") return event.data?.form?.sessionID
  return event?.data?.sessionID
}

export function trimMap(map, limit = 512) {
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export function parsePaneList(raw, normalize = normalizeDir) {
  if (!raw) return []
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [winId, winActive, sessAttached, paneId, paneTty, cmd, panePath, rawOcState] =
        line.split("\t")
      return {
        winId,
        active: winActive === "1",
        sessionAttached: Number(sessAttached) || 0,
        paneId,
        paneTty,
        cmd: cmd || "",
        normPath: normalize(panePath),
        currentOcState: rawOcState || null,
      }
    })
    .filter((p) => p.winId)
}

export function matchTargetWindows(
  panes,
  { isService = false, tmuxPane = "", normLocationDir = "" } = {}
) {
  let matched = []

  if (!isService && tmuxPane) {
    matched = panes.filter((p) => p.paneId === tmuxPane)
  }

  if (matched.length === 0 && normLocationDir) {
    matched = panes.filter(
      (p) => /^opencode/i.test(p.cmd) && p.normPath === normLocationDir
    )
    if (matched.length === 0) {
      const prefix = normLocationDir === "/" ? "/" : `${normLocationDir}/`
      matched = panes.filter(
        (p) => /^opencode/i.test(p.cmd) && p.normPath.startsWith(prefix)
      )
    }
    if (matched.length === 0) {
      const pathMatches = panes.filter((p) => p.normPath === normLocationDir)
      const uniqueWins = new Set(pathMatches.map((p) => p.winId))
      if (uniqueWins.size === 1) {
        matched = pathMatches
      }
    }
  }

  const byWin = new Map()
  for (const p of matched) {
    if (!byWin.has(p.winId)) {
      byWin.set(p.winId, {
        winId: p.winId,
        active: p.active,
        sessionAttached: p.sessionAttached,
        paneTty: p.paneTty,
        currentOcState: p.currentOcState,
      })
    }
  }
  return [...byWin.values()]
}

export function createDefaultExecTmux() {
  return async (args) => {
    try {
      const { stdout } = await execFileAsync("tmux", args, { timeout: 2000 })
      return stdout.replace(/[\r\n]+$/, "")
    } catch {
      return null
    }
  }
}

export function abortableSleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export function createController(ctx, options, deps = {}) {
  const resolvedOptions = resolveOptions({
    ...(ctx?.options && typeof ctx.options === "object" ? ctx.options : {}),
    ...(options && typeof options === "object" ? options : {}),
  })

  const execTmux = deps.execTmux ?? createDefaultExecTmux()
  const ringTtyBell = deps.ringTtyBell ?? ((tty) => writeFile(tty, "\x07").catch(() => {}))
  const realpath = deps.realpath ?? realpathSync
  const env = deps.env ?? process.env
  const argv = deps.argv ?? process.argv
  const retryDelayMs = deps.retryDelayMs ?? 1000
  const sleep = deps.sleep ?? abortableSleep

  const location = ctx?.location ?? {}
  const normalize = (dir) => normalizeDir(dir, realpath)
  const normLocationDir = normalize(location.directory)
  const isService = Array.isArray(argv) && argv.includes("--service")
  const paneFormat = buildPaneFormat(resolvedOptions.stateOption)

  const owned = new Map()
  const childMap = new Map()
  const runningSessions = new Set()
  const pendingAsks = new Map()

  let lastDesiredState = undefined
  let disposed = false
  let queue = Promise.resolve()
  let controller = null
  let task = null

  const here = (other) =>
    other?.directory === location.directory && other?.workspaceID === location.workspaceID

  const ours = (sessionID) => {
    if (typeof ctx?.session?.get !== "function") return Promise.resolve(true)
    let result = owned.get(sessionID)
    if (!result) {
      result = Promise.resolve()
        .then(() => ctx.session.get({ sessionID }))
        .then(
          (session) => {
            if (session) {
              childMap.set(sessionID, !!session.parentID)
              trimMap(childMap)
            }
            return !session?.location || here(session.location)
          },
          () => {
            owned.delete(sessionID)
            return true
          }
        )
      owned.set(sessionID, result)
      trimMap(owned)
    }
    return result
  }

  const isChild = async (sessionID) => {
    if (!sessionID) return false
    if (childMap.has(sessionID)) return childMap.get(sessionID)
    if (typeof ctx?.session?.get !== "function") return false
    try {
      const session = await ctx.session.get({ sessionID })
      const child = !!session?.parentID
      childMap.set(sessionID, child)
      trimMap(childMap)
      return child
    } catch {
      return false
    }
  }

  const clearSessionAsks = (sessionID) => {
    if (!sessionID) return
    for (const [askId, sid] of pendingAsks.entries()) {
      if (sid === sessionID) pendingAsks.delete(askId)
    }
  }

  const findTargetWindows = async () => {
    const raw = await execTmux(["list-panes", "-a", "-F", paneFormat])
    if (!raw) return []
    const panes = parsePaneList(raw, normalize)
    return matchTargetWindows(panes, {
      isService,
      tmuxPane: env?.TMUX_PANE || "",
      normLocationDir,
    })
  }

  const refreshAllClients = async () => {
    const clients = await execTmux(["list-clients", "-F", "#{client_tty}"])
    if (!clients) return
    for (const line of clients.split("\n")) {
      const tty = line.trim()
      if (tty) await execTmux(["refresh-client", "-S", "-t", tty])
    }
  }

  const applyState = async (state, { onlyIfInactive = false, ringBell = false } = {}) => {
    if (state === "run" && lastDesiredState === "run") return

    const targets = await findTargetWindows()
    if (targets.length === 0) {
      lastDesiredState = state
      return
    }

    let changed = false
    for (const win of targets) {
      const isViewed = win.active && win.sessionAttached > 0
      const nextState = onlyIfInactive && isViewed ? null : state

      if (nextState === win.currentOcState) continue

      if (nextState) {
        await execTmux([
          "set-option",
          "-w",
          "-t",
          win.winId,
          resolvedOptions.stateOption,
          nextState,
        ])
      } else {
        await execTmux(["set-option", "-wu", "-t", win.winId, resolvedOptions.stateOption])
      }
      changed = true

      if (resolvedOptions.bell && ringBell && !isViewed && win.paneTty) {
        await ringTtyBell(win.paneTty)
      }
    }

    lastDesiredState = state
    if (changed) {
      await refreshAllClients()
    }
  }

  const handleEvent = async (event) => {
    if (disposed || !event || !HANDLED_TYPES.has(event.type)) return

    const sessionID = getSessionID(event)
    const cached = sessionID ? owned.get(sessionID) : undefined
    if (sessionID && (event.type === "session.moved" || event.type === "session.deleted")) {
      owned.delete(sessionID)
    }

    const mine = event.location
      ? here(event.location)
      : !sessionID
        ? true
        : event.type === "session.deleted"
          ? !cached || (await cached)
          : await ours(sessionID)

    if (!mine) return

    switch (event.type) {
      case "session.created":
        if (event.data?.sessionID) {
          childMap.set(event.data.sessionID, !!event.data.parentID)
          trimMap(childMap)
        }
        break

      case "session.deleted":
        if (sessionID) {
          runningSessions.delete(sessionID)
          clearSessionAsks(sessionID)
          childMap.delete(sessionID)
          if (pendingAsks.size === 0 && runningSessions.size === 0) {
            await applyState(null)
          }
        }
        break

      case "session.execution.started":
        if (sessionID) runningSessions.add(sessionID)
        if (pendingAsks.size === 0) {
          await applyState("run")
        }
        break

      case "permission.asked":
        if (event.data?.id) {
          pendingAsks.set(event.data.id, sessionID ?? "")
        }
        await applyState("wait", { ringBell: true })
        break

      case "permission.replied":
        if (event.data?.requestID) {
          pendingAsks.delete(event.data.requestID)
        }
        if (pendingAsks.size === 0) {
          await applyState(runningSessions.size > 0 ? "run" : null)
        }
        break

      case "form.created":
        if (event.data?.form?.id) {
          pendingAsks.set(event.data.form.id, sessionID ?? "")
        }
        await applyState("wait", { ringBell: true })
        break

      case "form.replied":
      case "form.cancelled":
        if (event.data?.id) {
          pendingAsks.delete(event.data.id)
        }
        if (pendingAsks.size === 0) {
          await applyState(runningSessions.size > 0 ? "run" : null)
        }
        break

      case "session.execution.succeeded":
        if (sessionID) runningSessions.delete(sessionID)
        if (pendingAsks.size > 0 || runningSessions.size > 0) break
        if (await isChild(sessionID)) break
        await applyState("done", {
          onlyIfInactive: resolvedOptions.clearDoneIfViewed,
          ringBell: true,
        })
        break

      case "session.execution.failed":
        if (sessionID) {
          runningSessions.delete(sessionID)
          clearSessionAsks(sessionID)
        }
        if (pendingAsks.size === 0) {
          await applyState("err", { ringBell: true })
        }
        break

      case "session.execution.interrupted":
        if (sessionID) {
          runningSessions.delete(sessionID)
          clearSessionAsks(sessionID)
        }
        if (pendingAsks.size === 0 && runningSessions.size === 0) {
          await applyState(null)
        }
        break
    }
  }

  const enqueue = (event) => {
    if (disposed || !event || !HANDLED_TYPES.has(event.type)) return queue
    queue = queue.then(() => handleEvent(event)).catch(() => {})
    return queue
  }

  const flush = () => queue

  const start = () => {
    if (task || disposed) return task
    if (typeof ctx?.event?.subscribe !== "function") {
      task = Promise.resolve()
      return task
    }
    controller = new AbortController()
    task = (async () => {
      while (!disposed && !controller.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
            if (disposed || controller.signal.aborted) break
            if (!event || !HANDLED_TYPES.has(event.type)) continue
            queue = queue.then(() => handleEvent(event)).catch(() => {})
          }
        } catch {
          // Retry subscription after a short backoff.
        }
        if (disposed || controller.signal.aborted) break
        await sleep(retryDelayMs, controller.signal)
      }
    })()
    return task
  }

  const dispose = async () => {
    disposed = true
    controller?.abort()
    await task
    await queue
  }

  return {
    handleEvent,
    enqueue,
    flush,
    start,
    dispose,
    options: resolvedOptions,
  }
}

export function createPlugin(deps = {}) {
  return {
    id: "opencode-tmux-notifier",
    setup(ctx, options) {
      const controller = createController(ctx, options, deps)
      controller.start()
      return () => controller.dispose()
    },
  }
}

export default createPlugin()
