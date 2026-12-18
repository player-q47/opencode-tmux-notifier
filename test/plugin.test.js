import { describe, it } from "node:test"
import assert from "node:assert/strict"

import defaultPlugin, {
  DEFAULT_OPTIONS,
  HANDLED_TYPES,
  buildPaneFormat,
  createController,
  createPlugin,
  getSessionID,
  matchTargetWindows,
  normalizeDir,
  normalizeStateOption,
  parsePaneList,
  resolveOptions,
  trimMap,
} from "../src/index.js"

function createMockEnv({
  panes = [],
  clients = ["/dev/ttys001"],
  sessionMap = {},
  location = { directory: "/repo", workspaceID: "ws-1" },
  options = {},
  env = { TMUX_PANE: "%1" },
  argv = ["node", "opencode"],
} = {}) {
  const tmuxCalls = []
  const bells = []
  const paneState = new Map(panes.map((p) => [p.winId, { ...p }]))

  const execTmux = async (args) => {
    tmuxCalls.push(args)
    const cmd = args[0]
    if (cmd === "list-panes") {
      return [...paneState.values()]
        .map((p) =>
          [
            p.winId,
            p.active ? "1" : "0",
            String(p.sessionAttached ?? 1),
            p.paneId ?? "%1",
            p.paneTty ?? "/dev/ttys001",
            p.cmd ?? "opencode",
            p.path ?? "/repo",
            p.ocState ?? "",
          ].join("\t")
        )
        .join("\n")
    }
    if (cmd === "set-option") {
      const winId = args[3]
      const target = paneState.get(winId)
      if (target) {
        if (args[1] === "-wu") {
          target.ocState = ""
        } else {
          target.ocState = args[5] ?? ""
        }
      }
      return ""
    }
    if (cmd === "list-clients") {
      return clients.join("\n")
    }
    if (cmd === "refresh-client") {
      return ""
    }
    return ""
  }

  const ctx = {
    location,
    session: {
      async get({ sessionID }) {
        if (sessionID in sessionMap) {
          const val = sessionMap[sessionID]
          if (val instanceof Error) throw val
          return val
        }
        return { id: sessionID, location }
      },
    },
  }

  const controller = createController(ctx, options, {
    execTmux,
    ringTtyBell: async (tty) => {
      bells.push(tty)
    },
    realpath: (p) => p,
    env,
    argv,
  })

  return { controller, tmuxCalls, bells, paneState, ctx }
}

describe("options and helpers", () => {
  it("normalizes stateOption and resolves default options", () => {
    assert.deepEqual(DEFAULT_OPTIONS, {
      stateOption: "@oc_state",
      bell: true,
      clearDoneIfViewed: true,
    })
    assert.equal(normalizeStateOption(undefined), "@oc_state")
    assert.equal(normalizeStateOption("   "), "@oc_state")
    assert.equal(normalizeStateOption("my_state"), "@my_state")
    assert.equal(normalizeStateOption("@custom"), "@custom")

    assert.deepEqual(resolveOptions(), DEFAULT_OPTIONS)
    assert.deepEqual(
      resolveOptions({ stateOption: "custom_opt", bell: false, clearDoneIfViewed: 0 }),
      {
        stateOption: "@custom_opt",
        bell: false,
        clearDoneIfViewed: false,
      }
    )
    assert.match(buildPaneFormat("my_state"), /#\{@my_state\}$/)
  })

  it("normalizes directories, session IDs, and trims maps", () => {
    assert.equal(normalizeDir("", (p) => p), "")
    assert.equal(normalizeDir("/", (p) => p), "/")
    assert.equal(normalizeDir("/tmp/work/", (p) => p), "/tmp/work")
    assert.equal(
      normalizeDir("/tmp/link/", () => "/real/path/"),
      "/real/path"
    )
    assert.equal(
      normalizeDir("/broken/", () => {
        throw new Error("ENOENT")
      }),
      "/broken"
    )

    assert.equal(getSessionID({ type: "form.created", data: { form: { sessionID: "s-form" } } }), "s-form")
    assert.equal(getSessionID({ type: "permission.asked", data: { sessionID: "s-perm" } }), "s-perm")

    const map = new Map([
      ["a", 1],
      ["b", 2],
      ["c", 3],
    ])
    trimMap(map, 2)
    assert.deepEqual([...map.keys()], ["b", "c"])
  })

  it("parses pane list and applies 4-tier matching with deduplication", () => {
    const raw = [
      "@1\t1\t1\t%1\t/dev/pts/1\tbash\t/other\t",
      "@2\t0\t1\t%2\t/dev/pts/2\topencode\t/repo\twait",
      "@2\t0\t1\t%3\t/dev/pts/3\topencode\t/repo\twait",
    ].join("\n")

    const panes = parsePaneList(raw, (p) => p)
    assert.equal(panes.length, 3)
    assert.equal(panes[0].currentOcState, null)
    assert.equal(panes[1].currentOcState, "wait")

    // Tier 1: TMUX_PANE when not service
    const byPane = matchTargetWindows(panes, {
      isService: false,
      tmuxPane: "%1",
      normLocationDir: "/repo",
    })
    assert.deepEqual(byPane.map((w) => w.winId), ["@1"])

    // Tier 2a: opencode + exact dir when --service ignores TMUX_PANE, deduplicates @2
    const byExact = matchTargetWindows(panes, {
      isService: true,
      tmuxPane: "%1",
      normLocationDir: "/repo",
    })
    assert.deepEqual(byExact.map((w) => w.winId), ["@2"])

    // Tier 2b: opencode + prefix dir (but /repo must not match /repo2)
    const subPanes = parsePaneList(
      [
        "@5\t0\t1\t%5\t/dev/pts/5\topencode\t/repo2/sub\t",
        "@6\t0\t1\t%6\t/dev/pts/6\topencode\t/repo/packages/a\t",
      ].join("\n"),
      (p) => p
    )
    const byPrefix = matchTargetWindows(subPanes, {
      isService: true,
      normLocationDir: "/repo",
    })
    assert.deepEqual(byPrefix.map((w) => w.winId), ["@6"])

    // Tier 2c: non-opencode exact path only when unique window
    const shellSingle = parsePaneList("@8\t0\t1\t%8\t/dev/pts/8\tzsh\t/repo\t", (p) => p)
    assert.deepEqual(
      matchTargetWindows(shellSingle, { isService: true, normLocationDir: "/repo" }).map(
        (w) => w.winId
      ),
      ["@8"]
    )

    const shellMulti = parsePaneList(
      "@8\t0\t1\t%8\t/dev/pts/8\tzsh\t/repo\t\n@9\t0\t1\t%9\t/dev/pts/9\tzsh\t/repo\t",
      (p) => p
    )
    assert.deepEqual(
      matchTargetWindows(shellMulti, { isService: true, normLocationDir: "/repo" }),
      []
    )
  })
})

describe("state machine and lifecycle", () => {
  it("handles run, wait, resume, done, err, interrupt, and delete transitions", async () => {
    const { controller, tmuxCalls, bells, paneState } = createMockEnv({
      panes: [{ winId: "@1", active: false, sessionAttached: 1, paneId: "%1", paneTty: "/dev/ttys009" }],
    })

    await controller.handleEvent({ type: "session.execution.started", data: { sessionID: "s1" } })
    assert.equal(paneState.get("@1").ocState, "run")

    // Redundant run suppressed without querying tmux again
    const beforeCalls = tmuxCalls.length
    await controller.handleEvent({ type: "session.execution.started", data: { sessionID: "s1" } })
    assert.equal(tmuxCalls.length, beforeCalls)

    // permission.asked -> wait + bell
    await controller.handleEvent({
      type: "permission.asked",
      data: { id: "perm-1", sessionID: "s1" },
    })
    assert.equal(paneState.get("@1").ocState, "wait")
    assert.deepEqual(bells, ["/dev/ttys009"])

    // permission.replied -> back to run
    await controller.handleEvent({
      type: "permission.replied",
      data: { requestID: "perm-1", sessionID: "s1" },
    })
    assert.equal(paneState.get("@1").ocState, "run")

    // form.created -> wait + bell, form.cancelled -> run
    await controller.handleEvent({
      type: "form.created",
      data: { form: { id: "form-1", sessionID: "s1" } },
    })
    assert.equal(paneState.get("@1").ocState, "wait")
    assert.equal(bells.length, 2)

    await controller.handleEvent({
      type: "form.cancelled",
      data: { id: "form-1", sessionID: "s1" },
    })
    assert.equal(paneState.get("@1").ocState, "run")

    // succeeded on inactive window -> done + bell
    await controller.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } })
    assert.equal(paneState.get("@1").ocState, "done")
    assert.equal(bells.length, 3)

    // failed -> err + bell
    await controller.handleEvent({ type: "session.execution.started", data: { sessionID: "s1" } })
    await controller.handleEvent({ type: "session.execution.failed", data: { sessionID: "s1" } })
    assert.equal(paneState.get("@1").ocState, "err")
    assert.equal(bells.length, 4)

    // interrupted clears err when idle
    await controller.handleEvent({ type: "session.execution.interrupted", data: { sessionID: "s1" } })
    assert.equal(paneState.get("@1").ocState, "")

    // form.created while idle -> wait, then session.deleted clears
    await controller.handleEvent({
      type: "form.created",
      data: { form: { id: "form-2", sessionID: "s1" } },
    })
    assert.equal(paneState.get("@1").ocState, "wait")
    await controller.handleEvent({ type: "session.deleted", data: { sessionID: "s1" } })
    assert.equal(paneState.get("@1").ocState, "")
  })

  it("respects clearDoneIfViewed option and suppresses bell when viewed", async () => {
    const viewedDefault = createMockEnv({
      panes: [{ winId: "@1", active: true, sessionAttached: 1, paneId: "%1", paneTty: "/dev/pts/1" }],
    })
    await viewedDefault.controller.handleEvent({
      type: "session.execution.started",
      data: { sessionID: "s1" },
    })
    assert.equal(viewedDefault.paneState.get("@1").ocState, "run")
    await viewedDefault.controller.handleEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "s1" },
    })
    assert.equal(viewedDefault.paneState.get("@1").ocState, "")
    assert.equal(viewedDefault.bells.length, 0)

    const viewedKeepDone = createMockEnv({
      panes: [{ winId: "@1", active: true, sessionAttached: 1, paneId: "%1", paneTty: "/dev/pts/1" }],
      options: { clearDoneIfViewed: false },
    })
    await viewedKeepDone.controller.handleEvent({
      type: "session.execution.started",
      data: { sessionID: "s1" },
    })
    await viewedKeepDone.controller.handleEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "s1" },
    })
    assert.equal(viewedKeepDone.paneState.get("@1").ocState, "done")
    assert.equal(viewedKeepDone.bells.length, 0)
  })

  it("ignores child session completion from session.created and session.get", async () => {
    const { controller, paneState } = createMockEnv({
      panes: [{ winId: "@1", active: false, sessionAttached: 1, paneId: "%1" }],
      sessionMap: {
        "child-lazy": { id: "child-lazy", parentID: "parent-1", location: { directory: "/repo", workspaceID: "ws-1" } },
      },
    })

    await controller.handleEvent({
      type: "session.created",
      data: { sessionID: "child-created", parentID: "parent-1" },
    })
    await controller.handleEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "child-created" },
    })
    assert.equal(paneState.get("@1").ocState ?? "", "")

    await controller.handleEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "child-lazy" },
    })
    assert.equal(paneState.get("@1").ocState ?? "", "")
  })

  it("coordinates multiple concurrent running sessions and pending asks", async () => {
    const { controller, paneState } = createMockEnv({
      panes: [{ winId: "@1", active: false, sessionAttached: 1, paneId: "%1" }],
    })

    await controller.handleEvent({ type: "session.execution.started", data: { sessionID: "s1" } })
    await controller.handleEvent({ type: "session.execution.started", data: { sessionID: "s2" } })
    assert.equal(paneState.get("@1").ocState, "run")

    // s1 succeeds while s2 is still running -> stay run
    await controller.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } })
    assert.equal(paneState.get("@1").ocState, "run")

    // two pending asks across sessions
    await controller.handleEvent({
      type: "permission.asked",
      data: { id: "ask-s1", sessionID: "s1" },
    })
    await controller.handleEvent({
      type: "form.created",
      data: { form: { id: "ask-s2", sessionID: "s2" } },
    })
    assert.equal(paneState.get("@1").ocState, "wait")

    // s1 fails -> clears ask-s1, but ask-s2 remains so state stays wait
    await controller.handleEvent({ type: "session.execution.failed", data: { sessionID: "s1" } })
    assert.equal(paneState.get("@1").ocState, "wait")

    // reply ask-s2 -> s2 is still running -> resumes run
    await controller.handleEvent({
      type: "form.replied",
      data: { id: "ask-s2", sessionID: "s2" },
    })
    assert.equal(paneState.get("@1").ocState, "run")

    // s2 succeeds -> now idle -> done
    await controller.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s2" } })
    assert.equal(paneState.get("@1").ocState, "done")
  })

  it("filters events by location ownership and invalidates cache on session.moved", async () => {
    let getCalls = 0
    let sessionLoc = { directory: "/other", workspaceID: "ws-other" }
    const panes = new Map([["@1", { winId: "@1", active: false, sessionAttached: 1, ocState: "" }]])

    const controller = createController(
      {
        location: { directory: "/repo", workspaceID: "ws-1" },
        session: {
          async get({ sessionID }) {
            getCalls += 1
            return { id: sessionID, location: sessionLoc }
          },
        },
      },
      {},
      {
        execTmux: async (args) => {
          if (args[0] === "list-panes") {
            return `@1\t0\t1\t%1\t/dev/pts/1\topencode\t/repo\t${panes.get("@1").ocState}`
          }
          if (args[0] === "set-option") {
            panes.get("@1").ocState = args[5] ?? ""
          }
          return ""
        },
        realpath: (p) => p,
        env: { TMUX_PANE: "%1" },
      }
    )

    // Foreign event.location ignored immediately
    await controller.handleEvent({
      type: "session.execution.started",
      location: { directory: "/foreign", workspaceID: "ws-2" },
      data: { sessionID: "s-foreign" },
    })
    assert.equal(panes.get("@1").ocState, "")

    // Foreign session via session.get ignored and cached
    await controller.handleEvent({ type: "session.execution.started", data: { sessionID: "s-move" } })
    assert.equal(getCalls, 1)
    assert.equal(panes.get("@1").ocState, "")

    // Move session into our location
    sessionLoc = { directory: "/repo", workspaceID: "ws-1" }
    await controller.handleEvent({ type: "session.moved", data: { sessionID: "s-move" } })
    assert.equal(getCalls, 2)

    await controller.handleEvent({ type: "session.execution.started", data: { sessionID: "s-move" } })
    assert.equal(panes.get("@1").ocState, "run")
  })

  it("supports custom stateOption and bell=false", async () => {
    const { controller, tmuxCalls, bells, paneState } = createMockEnv({
      panes: [{ winId: "@1", active: false, sessionAttached: 1, paneId: "%1", paneTty: "/dev/pts/1" }],
      options: { stateOption: "custom_oc", bell: false },
    })

    await controller.handleEvent({
      type: "permission.asked",
      data: { id: "p1", sessionID: "s1" },
    })

    assert.equal(paneState.get("@1").ocState, "wait")
    assert.equal(bells.length, 0)
    const setOptCall = tmuxCalls.find((c) => c[0] === "set-option")
    assert.deepEqual(setOptCall, ["set-option", "-w", "-t", "@1", "@custom_oc", "wait"])
    const listCall = tmuxCalls.find((c) => c[0] === "list-panes")
    assert.match(listCall[3], /#\{@custom_oc\}$/)
  })

  it("serializes async subscription events and disposes cleanly", async () => {
    assert.equal(defaultPlugin.id, "opencode-tmux-notifier")
    assert.equal(HANDLED_TYPES.size, 12)

    const order = []
    let ocState = ""
    let pushEvent
    let aborted = false

    const plugin = createPlugin({
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          await new Promise((r) => setTimeout(r, 10))
          return `@1\t0\t1\t%1\t/dev/pts/1\topencode\t/repo\t${ocState}`
        }
        if (args[0] === "set-option") {
          ocState = args[1] === "-wu" ? "" : args[5]
          order.push(ocState || "unset")
        }
        return ""
      },
      ringTtyBell: async () => {},
      realpath: (p) => p,
      env: { TMUX_PANE: "%1" },
      argv: ["node", "opencode"],
      retryDelayMs: 50,
    })

    const dispose = plugin.setup(
      {
        location: { directory: "/repo", workspaceID: "ws-1" },
        session: {
          async get({ sessionID }) {
            return { id: sessionID, location: { directory: "/repo", workspaceID: "ws-1" } }
          },
        },
        event: {
          async *subscribe({ signal }) {
            signal.addEventListener("abort", () => {
              aborted = true
              pushEvent?.({ done: true })
            })
            while (!signal.aborted) {
              const next = await new Promise((resolve) => {
                pushEvent = resolve
              })
              if (next.done) return
              yield next.value
            }
          },
        },
      },
      { bell: false }
    )

    await new Promise((r) => setTimeout(r, 5))
    pushEvent({ value: { type: "unknown.event", data: {} } })
    await new Promise((r) => setTimeout(r, 2))
    pushEvent({ value: { type: "session.execution.started", data: { sessionID: "s1" } } })
    await new Promise((r) => setTimeout(r, 2))
    pushEvent({ value: { type: "permission.asked", data: { id: "a1", sessionID: "s1" } } })
    await new Promise((r) => setTimeout(r, 2))
    pushEvent({ value: { type: "permission.replied", data: { requestID: "a1", sessionID: "s1" } } })
    await new Promise((r) => setTimeout(r, 2))
    pushEvent({ value: { type: "session.execution.succeeded", data: { sessionID: "s1" } } })

    await new Promise((r) => setTimeout(r, 80))
    await dispose()

    assert.equal(aborted, true)
    assert.deepEqual(order, ["run", "wait", "run", "done"])
  })
})
