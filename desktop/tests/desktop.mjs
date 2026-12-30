// Simulate the Windows bridge while the recording overlay takes focus.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { chromium } from "@playwright/test"
import { servePdf } from "./pdf.mjs"

const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 520, height: 320 } })
  page.setDefaultTimeout(5000)
  await page.route("https://tauri.localhost/**", route => {
    const path = new URL(route.request().url()).pathname
    return route.fulfill({ path: new URL(`../ui${path}`, import.meta.url).pathname })
  })
  await page.addInitScript(() => {
    window.calls = []
    window.__TAURI_INTERNALS__ = {
      async invoke(cmd, { op, value, shown }) {
        if (cmd === "asset") return btoa(window.asset)
        if (cmd === "snapshot" && window.composing) return {
          windows: true, session: null, composing: true, model: window.choice || "test/fast", title: "Voxpane", connected: true,
          models: [
            { id: "test/fast", audio: true, variants: ["high"], name: "Fast" },
            { id: "openai/text", audio: false, variants: ["max"], name: "Text model" },
            { id: "test/other", audio: true, variants: [], name: "Other" },
          ],
          elapsed: null, count: 0, scroll: {}, index: 0, listeningModel: "test/fast", status: "", page: null,
        }
        if (op === "recentModels") return new Promise(resolve => { window.showRecent = resolve })
        if (op === "model") window.choice = value
        if (cmd === "snapshot") return {
          windows: true, session: "ses_demo", model: "test/fast", title: "Test", connected: !window.interrupted,
          pinned: !!window.pinned, manualPin: !!window.manualPin,
          busy: false, interrupted: !!window.interrupted, progress: window.progress ?? [], failedTurn: window.failedTurn ? { unreadable: false, reason: null, ...window.failedTurn } : null, outage: window.outage ?? null,
          models: [{ id: "test/fast", audio: true, variants: [], name: "Fast" }],
          question: window.pendingQuestion, upload: window.pendingUpload, elapsed: window.working || window.pendingQuestion || window.pendingUpload ? 42000 : null, count: window.noPage ? 0 : window.pages ?? 1, scroll: { 0: 260 }, index: window.noPage ? 0 : (window.pages ?? 1) - 1, listeningModel: "", status: window.problem ?? "",
          page: window.noPage ? null : { html: window.answer ?? (shown === (window.pages ?? 1) - 1 ? null : "<p>Example</p>"), title: "Current answer", model: "test/fast", seconds: 3782.6 },
        }
        if (op === "escape" && window.canceling) return true
        if (op === "display") { window.displayed = value; return }
        if (op === "answerPreview") {
          window.dispatchEvent(new Event("blur"))
          if (window.noPreview) return null
          const image = document.createElement("canvas")
          image.width = 1040
          image.height = 400
          const ctx = image.getContext("2d")
          ctx.fillStyle = "#21a084"
          ctx.fillRect(240, 100, 320, 180)
          return image.toDataURL().split(",")[1]
        }
        if (op === "pin") [window.pinned, window.manualPin] = [value, !window.manualPin]
        if (op === "retryUpload") window.pendingUpload = { ...window.pendingUpload, progress: 0, error: null }
        if (op === "layout") (window.heights ??= []).push((window.layout = value).height)
        else window.calls.push({ op, value })
        if (op === "answer" && window.rejectAnswer) throw Error("Offline")
        if (op === "discardTake" && window.rejectDiscard) throw Error("Could not discard")
        if (op === "clipboard") return { name: "clipboard.txt", data: "YWJj", size: 3 }
        if (op === "mouseHold") return new Promise(resolve => { window.finishHold = resolve })
      },
    }
  })
  await page.addInitScript(() => {
    window.composing = true
    window.working = window.noPage = true
    window.pendingUpload = { progress: 1, waiting: 0, error: null }
  })
  await page.goto("https://tauri.localhost/index.html")
  const start = page.locator("#compose")
  // The default and microphone are usable before history arrives.
  await start.getByRole("radio", { name: /Fast/, checked: true }).waitFor()
  assert.ok(await page.locator("#talk").isEnabled())
  await page.evaluate(() => showRecent(["test/fast#high", "openai/text#max", "test/other#obsolete", "unavailable"]))
  await start.getByText("Text only").waitFor()
  assert.equal(await start.getByRole("radio").count(), 2)
  assert.equal(await start.locator(":checked").inputValue(), "test/fast")
  await start.getByRole("radio", { name: /Text model/ }).click()
  await page.locator("#sessionModel").getByText("Max").waitFor()
  assert.deepEqual(await page.evaluate(() => calls), [{ op: "model", value: "openai/text#max" }])
  await page.keyboard.press("ArrowLeft")
  await page.locator("#sessionModel").getByText("Fast").waitFor()
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("picker-choice", { detail: { model: "test/other" } })))
  await start.getByText("Other").waitFor()
  assert.equal(await start.locator(":checked").inputValue(), "test/other")
  await page.setViewportSize({ width: 320, height: 210 })
  await start.locator(":checked").scrollIntoViewIfNeeded()
  assert.ok(await start.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollTop > 0))
  assert.ok(await page.isVisible("#talk"))
  await page.setViewportSize({ width: 520, height: 320 })
  await page.evaluate(() => { window.composing = false; calls.length = 0; return refresh() })
  assert.ok(await start.isHidden())
  // Clicks on the title bar or an edge must not start a native window drag.
  for (const [y, call] of [[20, { op: "drag" }], [2, { op: "resize", value: "North" }]]) {
    await page.mouse.move(200, y)
    await page.mouse.down()
    await page.mouse.up()
    await page.mouse.move(230, y)
    assert.deepEqual(await page.evaluate(() => calls), [])
    await page.mouse.down()
    await page.mouse.move(260, y, { steps: 10 })
    await page.mouse.up()
    assert.deepEqual(await page.evaluate(() => calls.splice(0).map(({ op, value }) => value ? { op, value } : { op })), [call])
  }
  // The pin changes color while the user's choice overrides the mode.
  const pin = page.locator("#pin")
  const pinColor = () => pin.evaluate(e => getComputedStyle(e).color)
  const automatic = await pinColor()
  await pin.click()
  await page.locator('#pin.manual[aria-pressed="true"]').waitFor()
  assert.equal(await pinColor(), "rgb(255, 200, 112)")
  await pin.click()
  await page.locator('#pin:not(.manual)[aria-pressed="false"]').waitFor()
  assert.equal(await pinColor(), automatic)
  assert.deepEqual(await page.evaluate(() => calls.splice(0)), [{ op: "pin", value: true }, { op: "pin", value: false }])
  await page.locator("#waiting svg").waitFor()
  assert.equal(await page.textContent("#elapsed"), "0:42")
  assert.ok(await page.isHidden("#time"))
  await page.evaluate(() => { window.pendingUpload = null; return refresh() })
  await page.locator(".progress.sending").waitFor({ state: "hidden" })
  assert.ok(await page.isVisible("#waiting svg"))
  // The line in the title bar shows which windows are working on every page.
  const sweep = () => page.locator(".progress").evaluate(e => getComputedStyle(e, "::after").animationName)
  assert.equal(await sweep(), "progress")
  assert.ok(await page.evaluate(() => layout.height >= layout.top + layout.bottom + 190))
  const progress = (...texts) => page.evaluate(texts => {
    window.progress = texts.map((text, i) => ({ text, at: 6000 + i * 15_000 }))
    return refresh()
  }, texts)
  await progress("Checking <b>files</b>")
  assert.equal(await page.textContent("#waitingProgress"), "Checking <b>files</b>")
  assert.equal(await page.locator("#waitingProgress b").count(), 0)
  // Earlier messages stay above the latest, which has the logo and the clock next to it.
  const lines = page.locator("#waitingProgress p")
  const top = locator => locator.evaluate(e => e.getBoundingClientRect().top)
  await progress("Checking <b>files</b>", "Running tests")
  assert.deepEqual(await lines.allTextContents(), ["Checking <b>files</b>", "Running tests"])
  assert.deepEqual(await lines.evaluateAll(all => all.map(e => e.dataset.at)), ["0:06", "0:21"])
  assert.equal(await top(page.locator("#now")), await top(lines.last()))
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/desktop-progress.png` })
  // A long history shows the latest message, unless the user scrolled up to read.
  const many = Array.from({ length: 12 }, (_, i) => `Step ${i + 1}`)
  const scrolled = () => page.locator("#trail").evaluate(e => e.scrollTop)
  const end = () => page.locator("#trail").evaluate(async e => {
    await Promise.all(e.firstElementChild.getAnimations().map(a => a.finished))
    return e.scrollHeight - e.clientHeight
  })
  await progress(...many)
  assert.ok(await end() > 100)
  assert.equal(await scrolled(), await end())
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/desktop-progress-long.png` })
  await progress(...many, "Step 13")
  assert.equal(await scrolled(), await end())
  await page.locator("#trail").evaluate(e => new Promise(resolve => {
    e.addEventListener("scroll", () => requestAnimationFrame(resolve), { once: true })
    e.scrollTop = 40
  }))
  await progress(...many, "Step 13", "Step 14")
  assert.equal(await scrolled(), 40)
  // A message that doesn't fit starts at its beginning.
  await progress("Long ".repeat(400))
  assert.equal(await scrolled(), 0)
  await progress("Checking", "Long ".repeat(400))
  assert.ok(await scrolled() < 60)
  await progress("Checking files")
  const failure = id => page.evaluate(id => {
    window.failedTurn = id && { id, reason: window.reason }
    window.working = !id
    return refresh()
  }, id)
  const failed = page.locator("#turnError")
  await failure("msg_first")
  await failed.waitFor()
  assert.ok(await page.isHidden("nav"))
  assert.ok(await page.isHidden("#elapsed"))
  assert.ok(await page.isHidden("#stop"))
  assert.equal(await sweep(), "none")
  assert.equal(await page.textContent("#waitingProgress"), "")
  assert.equal(await page.textContent("#note"), "")
  assert.equal(await failed.innerText().then(t => t.split("\n")[0]), "OpenCode didn’t finish this request")
  await failed.getByRole("button", { name: "Try again" }).click()
  await page.waitForFunction(() => window.calls.at(-1).op === "tryAgain")
  await failure(null)
  // Without any content, the window itself says why it is empty.
  const center = page.locator("#center")
  await page.evaluate(() => {
    window.interrupted = true
    window.working = false
    window.outage = { text: "Can’t reach Devbox", fix: "retry", retry: 3900 }
    return refresh()
  })
  await center.getByText("Retrying in 4 s").waitFor()
  assert.ok(await page.isHidden("#waiting"))
  assert.ok(await page.isHidden("#note"))
  assert.equal(await page.evaluate(() => layout.height), 190 + 46 + 48)
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/desktop-outage-empty.png` })
  await center.getByRole("button", { name: "Retry" }).click()
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), { op: "reconnect", value: "retry" })
  await page.evaluate(() => {
    window.interrupted = window.outage = undefined
    window.problem = "Session not found."
    return refresh()
  })
  await center.getByText("Session not found.").waitFor()
  assert.equal(await center.getByRole("button").count(), 0)
  await page.evaluate(() => { window.problem = undefined; window.working = true; return refresh() })
  assert.ok(await center.isHidden())
  assert.ok(await failed.isHidden())
  assert.ok(await page.isVisible("#elapsed"))
  await page.evaluate(() => { window.noPage = false; window.progress = []; return refresh() })
  await page.locator("#waiting").waitFor({ state: "hidden" })
  assert.equal(await page.textContent("#waitingProgress"), "")
  assert.ok(await page.isVisible("#time"))
  assert.equal(await page.textContent("#time"), "Working…  0:42")
  await page.evaluate(() => { window.working = false; return refresh() })
  assert.equal(await page.textContent("#time"), "◷  63:02")
  await page.evaluate(() => { window.working = true; return refresh() })
  const revision = await page.evaluate(() => displayed.revision)
  // Progress on a follow-up leaves the answer alone and waits on the next page.
  await page.evaluate(() => contentEvent(displayed.revision, { type: "ready", height: 400 }))
  await progress("Checking results")
  const turned = (position, open) => page.waitForFunction(([position, open]) =>
    document.querySelector("#position").textContent === position && layout.modal === open
      && document.querySelector("#waiting").hidden !== open, [position, open])
  await turned("1 / 2", false)
  const unchanged = await page.evaluate(() => layout)
  assert.equal(await page.textContent("#waitingProgress"), "")
  assert.equal(await page.locator("#next.working").count(), 1)
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/desktop-followup.png` })
  assert.equal(await sweep(), "progress")
  await page.click("#next")
  await turned("2 / 2", true)
  assert.equal(await sweep(), "progress")
  assert.equal(await page.textContent("#waitingProgress"), "Checking results")
  assert.equal(await page.textContent("#elapsed"), "0:42")
  assert.equal(await page.evaluate(() => layout.height), unchanged.height)
  assert.ok(await page.locator("#next").isDisabled())
  assert.equal(await page.locator("#next.working").count(), 0)
  await progress("Running tests again")
  await turned("2 / 2", true)
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/desktop-followup-progress.png` })
  // There is no answer to capture behind the attachments.
  await page.click("#attach")
  await page.locator("#attachments").waitFor()
  assert.equal(await page.locator("#attachments .region").count(), 0)
  await page.keyboard.press("Escape")
  await page.locator("#attachments").waitFor({ state: "hidden" })
  await page.keyboard.press("ArrowLeft")
  await turned("1 / 2", false)
  await page.keyboard.press("ArrowRight")
  await turned("2 / 2", true)
  assert.equal(await page.evaluate(() => displayed.revision), revision)
  // A question needs the answer behind it. Afterwards the progress returns.
  await page.evaluate(() => {
    window.pendingQuestion = { id: "frm_work", fields: [{ key: "q0", title: "Go", text: "Continue?", multiple: false, options: [{ value: "Yes", text: "" }] }] }
    return refresh()
  })
  await page.locator("#answer-preview").waitFor()
  await page.locator("#waiting").waitFor({ state: "hidden" })
  await page.evaluate(() => { window.pendingQuestion = undefined; return refresh() })
  await turned("2 / 2", true)
  // The new answer takes its place, also for someone still reading the old one.
  for (const open of [true, false]) {
    await page.evaluate(() => { window.pages = 2; window.answer = "<p>New answer</p>"; return refresh() })
    await page.waitForFunction(() => displayed.index === 1)
    await page.evaluate(() => contentEvent(displayed.revision, { type: "ready", height: 90 }))
    await turned("2 / 3", false)
    assert.equal(await page.textContent("#waitingProgress"), "")
    await page.evaluate(() => { window.pages = 1; window.answer = "<p>Example</p>"; return refresh() })
    await page.evaluate(() => { delete window.answer; return refresh() })
    await turned("1 / 2", false)
    if (open) assert.equal(await page.locator("#next.working").count(), 1)
  }
  // A lost connection keeps the progress open, also until the first update afterwards.
  const connection = (interrupted, working) => page.evaluate(state => {
    Object.assign(window, state)
    return refresh()
  }, { interrupted, working })
  await page.click("#next")
  await turned("2 / 2", true)
  await connection(true, false)
  await turned("2 / 2", true)
  await connection(false, true)
  await turned("2 / 2", true)
  // Every window names the outage below its content, which does not move.
  const hint = page.locator("#note")
  const outage = value => page.evaluate(value => { window.outage = value; return refresh() }, value)
  await connection(true, false)
  const steady = await page.evaluate(() => layout)
  await outage({ text: "Can’t reach Devbox", fix: "retry", retry: 3900 })
  await hint.getByText("Can’t reach Devbox · retrying in 4 s").waitFor()
  await hint.getByText("Can’t reach Devbox · retrying in 3 s").waitFor()
  assert.deepEqual(await page.evaluate(() => layout), steady)
  assert.ok(await page.isHidden("#sessionModel"))
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/desktop-outage.png` })
  await page.click("#noteFix")
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), { op: "reconnect", value: "retry" })
  await outage({ text: "Reconnecting to Devbox…", fix: null, retry: null })
  await hint.getByText("Reconnecting to Devbox…").waitFor()
  assert.ok(await page.isHidden("#noteFix"))
  await outage({ text: "Devbox needs a new link", fix: "pair", retry: null })
  await page.getByRole("button", { name: "Pair again" }).click()
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), { op: "reconnect", value: "pair" })
  // Brief problems take the same place and leave on their own.
  await page.clock.install()
  await page.evaluate(() => { window.dispatchEvent(new CustomEvent("notice", { detail: "Stop timed out. Try again." })) })
  await hint.getByText("Stop timed out. Try again.").waitFor()
  assert.ok(await page.isHidden("#noteFix"))
  await page.clock.runFor(6100)
  await hint.getByText("Devbox needs a new link").waitFor()
  await page.clock.resume()
  // An unsent recording already says that there is no connection.
  await page.evaluate(() => { window.pendingUpload = { progress: 0, waiting: 0, error: "No connection" }; return refresh() })
  await page.locator("#uploadNote").getByText("Not sent · No connection").waitFor()
  assert.ok(await hint.isHidden())
  await page.evaluate(() => { window.pendingUpload = undefined; return refresh() })
  await outage(undefined)
  await connection(false, true)
  await turned("2 / 2", true)
  assert.ok(await hint.isHidden())
  assert.ok(await page.isVisible("#sessionModel"))
  // Whoever reads the answer meanwhile stays there.
  await connection(true, false)
  await page.keyboard.press("ArrowLeft")
  await page.waitForFunction(() => !layout.modal && document.querySelector("#waiting").hidden)
  await connection(false, true)
  await turned("1 / 2", false)
  // Without a new answer the last one returns.
  await page.click("#next")
  await turned("2 / 2", true)
  await page.evaluate(() => { window.working = false; return refresh() })
  await page.waitForFunction(() => !layout.modal)
  await page.locator("#waiting").waitFor({ state: "hidden" })
  assert.ok(await page.isHidden("nav"))
  // An execution failure is a revisitable last page, even across idle refreshes.
  await page.evaluate(() => { window.reason = "Usage limit reached" })
  await failure("msg_failed")
  await turned("2 / 2", true)
  await failed.getByText("Usage limit reached").waitFor()
  await failed.waitFor()
  assert.ok(await page.isHidden("#time"))
  assert.ok(await page.isVisible("#talk"))
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/desktop-failed.png` })
  await page.click("#prev")
  await turned("1 / 2", false)
  await page.evaluate(() => refresh())
  await turned("1 / 2", false)
  assert.equal(await page.locator("#next.working").count(), 0)
  assert.equal(await page.getAttribute("#next", "title"), "Show error")
  await page.keyboard.press("ArrowRight")
  await turned("2 / 2", true)
  await failed.waitFor()
  await page.evaluate(() => { window.failedTurn = { id: "msg_bad", unreadable: true }; return refresh() })
  await failed.getByText("This answer can’t be shown").waitFor()
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/desktop-unreadable.png` })
  await page.keyboard.press("ArrowLeft")
  await turned("1 / 2", false)
  // The first recording after an answer opens its progress.
  const deliver = item => page.evaluate(detail => {
    window.pendingUpload = detail
    window.dispatchEvent(new CustomEvent("upload", { detail }))
    return refresh()
  }, item)
  const going = { progress: .5, waiting: 0, error: null }
  await page.evaluate(() => { window.failedTurn = null; window.working = true })
  await deliver(going)
  await turned("2 / 2", true)
  assert.ok(await failed.isHidden())
  await deliver(null)
  await turned("2 / 2", true)
  // Whoever turns back can comment on the answer without leaving it again.
  await page.keyboard.press("ArrowLeft")
  await turned("1 / 2", false)
  await deliver(going)
  await deliver(null)
  await turned("1 / 2", false)
  // An answer that arrives during an upload stays on screen.
  await deliver(going)
  await page.evaluate(() => { window.pages = 2; window.answer = "<p>New answer</p>"; return refresh() })
  await page.evaluate(() => { delete window.answer; return refresh() })
  await turned("2 / 3", false)
  await deliver(null)
  await turned("2 / 3", false)
  // The next recording follows again, even if it was delivered before the snapshot.
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("upload", { detail: { progress: 1, waiting: 0, error: null } }))
    return refresh()
  })
  await turned("3 / 3", true)
  // A failed upload needs its buttons, not the progress.
  await deliver({ ...going, error: "Offline" })
  await turned("2 / 2", false)
  await deliver(null)
  await page.evaluate(() => {
    window.working = false
    window.pages = 1
    window.answer = "<p>Example</p>"
    return refresh()
  })
  await page.evaluate(() => { delete window.answer; return refresh() })
  await page.waitForFunction(() => !layout.modal && document.querySelector("nav").hidden)
  await progress(null)
  await page.evaluate(() => { calls.length = 0 })
  await page.hover("#talk")
  await page.mouse.down()
  await page.evaluate(() => {
    window.dispatchEvent(new Event("blur"))
    for (const type of ["pointercancel", "lostpointercapture"]) {
      document.querySelector("#talk").dispatchEvent(new PointerEvent(type, { pointerId: 1 }))
    }
  })
  await page.mouse.move(20, 250)
  await page.mouse.up()
  assert.equal(await page.locator("#talk.live").count(), 1)
  assert.deepEqual(await page.evaluate(() => calls.map(c => c.op)), ["mouseHold"])
  await page.evaluate(() => finishHold())
  assert.equal(await page.locator("#talk.live").count(), 0)

  const dialog = page.locator("#attachments")
  await page.waitForFunction(() => window.displayed?.y === 260)
  assert.equal(await page.locator("#title").textContent(), "Current answer")
  await page.click("#attach")
  await page.locator("#answer-preview").waitFor()
  assert.notEqual(await page.locator("#answer-preview").evaluate(img => getComputedStyle(img).filter), "none")
  await dialog.evaluate(d => Promise.all(d.getAnimations().map(a => a.finished)))
  const rect = await dialog.boundingBox()
  assert.ok(rect.y >= 0 && rect.y + rect.height <= page.viewportSize().height)
  assert.equal(await dialog.locator(".camera").count(), 0)
  assert.deepEqual(await dialog.locator(".sources button").allInnerTexts(), ["Files", "Paste", "Region"])
  assert.equal(await dialog.locator("progress").isVisible(), false)
  await page.keyboard.press("Control+v")
  await page.getByText("clipboard.txt").waitFor()
  assert.equal(await dialog.locator("progress").evaluate(p => p.value), 3)
  assert.equal(await dialog.locator(".thumbnail svg").count(), 1)
  const firstId = await page.evaluate(() => calls.at(-1).value[0].localId)
  assert.ok(Number.isSafeInteger(firstId))
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), {
    op: "attachments", value: [{ name: "clipboard.txt", data: "YWJj", size: 3, localId: firstId }],
  })
  await page.getByRole("button", { name: "Remove clipboard.txt" }).click()
  const chooser = page.waitForEvent("filechooser")
  await page.click("#attachments .choose")
  await page.evaluate(() => window.dispatchEvent(new Event("blur")))
  assert.ok(await dialog.isVisible())
  await (await chooser).setFiles({ name: "demo.txt", mimeType: "text/plain", buffer: Buffer.from("abc") })
  await page.getByText("demo.txt").waitFor()
  await page.click("#attachments h2")
  assert.ok(await dialog.isVisible())
  await page.mouse.click(15, 120)
  assert.ok(!await dialog.isVisible())
  await page.locator("#answer-preview").waitFor({ state: "detached" })
  assert.equal(await page.locator("#attach span").textContent(), "1")
  const select = async () => {
    await page.click("#attach")
    await dialog.locator(".region").click()
    await dialog.locator(".region-tools").waitFor()
    assert.ok(await dialog.getByText("Attach", { exact: true }).isDisabled())
  }
  await select()
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
  assert.equal(await page.locator("#attach span").textContent(), "1")
  await select()
  const stage = await dialog.locator(".region-stage").boundingBox()
  assert.equal(stage.width, 520)
  const drag = async (x, y, endX, endY) => {
    await page.mouse.move(stage.x + x, stage.y + y)
    await page.mouse.down()
    await page.mouse.move(stage.x + endX, stage.y + endY, { steps: 4 })
    await page.mouse.up()
  }
  await drag(240, 120, 100, 30)
  await drag(150, 70, 170, 90)
  await drag(260, 140, 280, 140)
  await dialog.getByText("320 × 180").waitFor()
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/desktop-region.png` })
  await dialog.getByText("Attach", { exact: true }).click()
  await dialog.waitFor({ state: "hidden" })
  assert.equal(await page.locator("#attach span").textContent(), "2")
  const [ordinary, crop] = await page.evaluate(() => calls.at(-1).value)
  assert.equal(ordinary.name, "demo.txt")
  assert.equal(crop.name, "region-1.png")
  assert.ok(crop.localId > ordinary.localId && ordinary.localId > firstId)
  await page.evaluate(detail => window.dispatchEvent(new CustomEvent("attachments-sent", { detail })), ordinary.localId)
  assert.deepEqual(await dialog.locator("li span").allTextContents(), ["region-1.png"])
  assert.equal(crop.region, true)
  assert.equal(crop.size, Buffer.from(crop.data, "base64").length)
  assert.deepEqual(await page.evaluate(async data => {
    const png = new Image()
    png.src = `data:image/png;base64,${data}`
    await png.decode()
    const canvas = document.createElement("canvas")
    canvas.width = png.width
    canvas.height = png.height
    const ctx = canvas.getContext("2d")
    ctx.drawImage(png, 0, 0)
    const pixel = (x, y) => [...ctx.getImageData(x, y, 1, 1).data]
    return [png.width, png.height, pixel(0, 0), pixel(319, 179)]
  }, crop.data), [320, 180, [33, 160, 132, 255], [33, 160, 132, 255]])
  await page.evaluate(() => { window.noPreview = true })
  await page.click("#attach")
  await dialog.waitFor()
  assert.equal(await page.locator("#answer-preview").count(), 0)
  assert.equal(await dialog.locator(".region").count(), 0)
  await page.evaluate(() => window.dispatchEvent(new Event("blur")))
  assert.ok(await dialog.isVisible())
  await page.keyboard.press("Escape")
  assert.ok(!await dialog.isVisible())

  // Only the button that the app added to a page opens other conversations.
  await page.evaluate(() => contentEvent(displayed.revision, { type: "follow", href: "resume:", download: false }))
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), { op: "resume", value: 0 })

  const question = page.locator("#question")
  const shown = question.locator(".question-field:not(.away)")
  const shot = async name => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/desktop-${name}.png` }) }
  const button = (name, exact = true) => question.getByRole("button", { name, exact })
  const ask = value => page.evaluate(q => { window.calls = []; window.pendingQuestion = q; return refresh() }, value)
  const calls = op => page.evaluate(op => window.calls.filter(c => c.op === op).map(c => c.value), op)
  const loaded = () => page.evaluate(() => contentEvent(displayed.revision, { type: "ready", height: 90 }))
  const option = (value, text = "") => ({ value, text })
  await page.evaluate(() => { window.noPreview = false })
  await page.setViewportSize({ width: 520, height: 560 })
  assert.equal(await question.isVisible(), false)
  const before = await page.evaluate(() => layout)
  const release = { id: "frm_a", fields: [{ key: "q0", title: "Release", text: "How should I publish the fix?", multiple: false, options: [
    option("Release v0.4.2 (Recommended)", "Leaves the existing tag untouched."), option("Local fix only"),
  ] }] }
  // The dialog waits for the page, then replaces the native view with a still.
  await ask(release)
  assert.equal(await page.evaluate(() => layout.modal), false)
  await loaded()
  await page.locator("#answer-preview").waitFor()
  await page.waitForFunction(() => layout.modal)
  await shown.getByText("How should I publish the fix?").waitFor()
  assert.equal(await page.evaluate(() => layout.bottom), before.bottom)
  assert.ok(await page.evaluate(() => layout.height) >= await question.locator(".question-dialog").evaluate(d => d.offsetHeight))
  assert.equal(await button("Skip").count(), 0)
  assert.equal(await question.locator(".question-send").isVisible(), false)
  assert.ok(await page.locator("footer").evaluate(f => f.getBoundingClientRect().bottom <= innerHeight))
  await shot("single")
  // Collapsed, the page is live again and only a bar takes space from it.
  await button("Show page").click()
  assert.equal((await calls("draft")).at(-1), null)
  await page.waitForFunction(bottom => !layout.modal && layout.bottom > bottom, before.bottom)
  assert.equal(await page.locator("#answer-preview").count(), 0)
  await shot("collapsed")
  await question.locator(".question-chip").click()
  await page.waitForFunction(() => layout.modal)
  assert.deepEqual((await calls("draft")).at(-1), { id: "frm_a", key: "q0" })
  await page.evaluate(() => { window.rejectAnswer = true })
  await button(/v0.4.2/, false).click()
  await question.getByText("Error: Offline").waitFor()
  await page.evaluate(() => { window.rejectAnswer = false })
  await button("Local fix only").click()
  await question.waitFor({ state: "hidden" })
  assert.deepEqual((await calls("answer")).at(-1), { id: "frm_a", answer: { q0: "Local fix only" }, voice: [] })
  await page.waitForFunction(bottom => !layout.modal && layout.bottom === bottom, before.bottom)
  assert.equal(await page.locator("#answer-preview").count(), 0)
  // A snapshot read before the reply must not bring the question back.
  await ask(release)
  assert.equal(await question.isVisible(), false)

  const several = { id: "frm_b", fields: [
    release.fields[0],
    { key: "q1", title: "Scope", text: "What belongs in the commit?", multiple: true, options: ["Code", "Tests", "Docs"].map(v => option(v)) },
    { key: "q2", title: "Project", text: "Which project is next?", multiple: false, options: Array.from({ length: 12 }, (_, i) => option(`Project ${i}`, "Edited yesterday.")) },
    { key: "q3", title: "Push", text: "Push it right away?", multiple: false, options: [option("Yes"), option("No")] },
  ] }
  await ask(several)
  await page.waitForFunction(() => layout.modal)
  const size = () => question.locator(".question-dialog").boundingBox()
  const first = await size()
  await button("Local fix only").click()
  await shown.getByText("What belongs in the commit?").waitFor()
  assert.deepEqual(await size(), first)
  for (const name of ["Code", "Docs", "Tests", "Docs"]) await button(name).click()
  await shot("multiple")
  // The bar, the arrows and the keyboard all move between questions.
  await button("Question 1, answered").click()
  assert.equal(await button("Local fix only").getAttribute("aria-pressed"), "true")
  await page.keyboard.press("ArrowRight")
  await button("Next").click()
  await shown.getByText("Which project is next?").waitFor()
  assert.equal(await question.locator(".question-field:not(.away) .more").count(), 1)
  await shot("long")
  await button("Next question").click()
  await button("Previous question").click()
  assert.deepEqual((await calls("draft")).at(-1), { id: "frm_b", key: "q2" })
  // A recording answers only the question on screen, then moves on.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("voice-recording", { detail: true })))
  await question.getByText("Answers this question").waitFor()
  await shot("recording")
  assert.deepEqual(await size(), first)
  await page.keyboard.press("ArrowLeft")
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("voice-recording", { detail: false }))
    window.dispatchEvent(new CustomEvent("question-take", { detail: { id: "frm_b", key: "q2" } }))
  })
  await shown.getByText("Push it right away?").waitFor()
  await button("Question 3, answered").click()
  await question.getByText("Answered by voice").waitFor()
  await shot("voice")
  assert.deepEqual(await size(), first)
  await page.evaluate(() => { window.rejectDiscard = true })
  await button("Discard recording").click()
  await question.getByText("Error: Could not discard").waitFor()
  assert.ok(await question.getByText("Answered by voice").isVisible())
  await page.evaluate(() => { window.rejectDiscard = false })
  await button("Discard recording").click()
  assert.deepEqual((await calls("discardTake")).at(-1), { id: "frm_b", key: "q2" })
  assert.equal(await button("Question 3").count(), 1)
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("question-take", { detail: { id: "frm_b", key: "q2" } })))
  await button("No").click()
  await shot("last")
  // Refreshes keep the selection. A small window keeps the buttons on screen.
  await ask({ id: "frm_b", fields: several.fields })
  await page.setViewportSize({ width: 340, height: 300 })
  const header = await page.locator("header").first().boundingBox()
  assert.ok((await size()).y >= header.y + header.height)
  await shot("small")
  await button("Send all").click()
  assert.deepEqual((await calls("answer")).at(-1), { id: "frm_b", answer: { q0: "Local fix only", q1: ["Code", "Tests"], q3: "No" }, voice: ["q2"] })
  await question.waitFor({ state: "hidden" })
  // Only the dialog microphone sends the current question and field.
  await page.setViewportSize({ width: 520, height: 560 })
  await ask({ ...release, id: "frm_c" })
  await page.waitForFunction(() => layout.modal)
  await page.locator("#talk").click()
  assert.deepEqual(await calls("mouseHold"), [null])
  await page.evaluate(() => finishHold())
  await page.locator("#talk.live").waitFor({ state: "detached" })
  await button("Answer by voice").hover()
  await page.mouse.down()
  assert.equal(await page.locator("#talk.live").count(), 0)
  assert.equal(await question.locator(".question-mic.live").count(), 1)
  await page.mouse.up()
  await page.evaluate(() => finishHold())
  assert.deepEqual(await calls("mouseHold"), [null, { id: "frm_c", key: "q0" }])
  await button("Answer by voice").press("Space")
  assert.deepEqual(await calls("press"), [{ id: "frm_c", key: "q0" }])
  // Without an answer the window shows only the question.
  await page.evaluate(() => { window.noPage = true })
  await ask({ ...release, id: "frm_d" })
  await page.waitForFunction(() => !layout.modal)
  assert.ok(await question.evaluate(q => q.classList.contains("bare")))
  await shot("bare")
  await ask(undefined)
  assert.equal(await question.isVisible(), false)

  // A recording on its way fills the line below the title bar and takes no space.
  const upload = page.locator("#upload"), note = page.locator("#uploadNote")
  await page.evaluate(() => { window.noPage = false; window.pendingQuestion = undefined; return refresh() })
  await page.waitForFunction(() => window.displayed)
  const free = await page.evaluate(() => layout.bottom)
  const send = value => page.evaluate(detail => {
    window.pendingUpload = detail
    window.dispatchEvent(new CustomEvent("upload", { detail }))
  }, value)
  const item = { progress: .35, waiting: 0, error: null }
  await send(item)
  const line = page.getByRole("progressbar", { name: "Sending recording" })
  await line.waitFor()
  await page.evaluate(() => refresh())
  await turned("2 / 2", true)
  await page.keyboard.press("ArrowLeft")
  await turned("1 / 2", false)
  assert.equal(await page.locator("#time").textContent(), "Sending…")
  assert.equal(await upload.isVisible(), false)
  assert.equal(await page.evaluate(() => layout.bottom), free)
  await page.waitForFunction(() => {
    const line = document.querySelector(".progress")
    return Math.abs(parseFloat(getComputedStyle(line, "::after").width) / line.offsetWidth - .35) < .1
  })
  await shot("upload")
  await ask({ ...release, id: "frm_e" })
  await page.waitForFunction(() => layout.modal)
  await shot("upload-question")
  await ask(undefined)
  await send({ ...item, waiting: 1, error: "No connection" })
  await note.getByText("2 not sent · No connection").waitFor()
  await page.locator(".progress.failed").waitFor()
  assert.equal(await page.evaluate(() => layout.bottom), free)
  assert.equal(await page.locator("#time").isVisible(), false)
  await shot("upload-failed")
  // The smallest window still offers both actions.
  const viewport = page.viewportSize()
  await page.setViewportSize({ width: 320, height: viewport.height })
  assert.ok(await page.locator("footer").evaluate(f => f.scrollWidth <= f.clientWidth))
  await shot("upload-failed-narrow")
  await page.setViewportSize(viewport)
  await upload.getByRole("button", { name: "Send" }).click()
  assert.equal((await calls("retryUpload")).length, 1)
  await send({ ...item, progress: 1 })
  await send(null)
  await line.waitFor({ state: "detached" })
  assert.equal(await upload.isVisible(), false)
  await page.waitForFunction(bottom => layout.bottom === bottom, free)
  await send({ ...item, error: "Interrupted" })
  await upload.getByRole("button", { name: "Discard" }).click()
  await note.getByText("Press again to discard").waitFor()
  assert.equal((await calls("discardUpload")).length, 0)
  await upload.getByRole("button", { name: "Discard" }).click()
  assert.equal((await calls("discardUpload")).length, 1)
  await send(null)
  await upload.waitFor({ state: "hidden" })
  // Losing the pointer keeps the recording. Only Escape discards it.
  const touch = (type, node = "#talk") => page.evaluate(([type, node]) => document.querySelector(node)
    .dispatchEvent(new PointerEvent(type, { pointerId: 1, isPrimary: true, pointerType: "touch", button: 0 })), [type, node])
  await page.evaluate(() => { document.querySelector("#talk").setPointerCapture = () => {} })
  await touch("pointerdown")
  await touch("pointercancel")
  await touch("pointerdown")
  await page.keyboard.press("Escape")
  await touch("pointerdown")
  await touch("pointerup")
  await page.waitForFunction(() => window.calls.filter(c => c.op === "release").length === 3)
  assert.deepEqual(await calls("release"), ["keep", "cancel", "send"])
  // A new conversation shows its progress while the recording is on its way. It never collapses.
  await page.addInitScript(() => {
    window.composing = false
    window.working = window.noPage = true
    window.pendingUpload = { progress: .5, waiting: 0, error: null }
  })
  await page.setViewportSize({ width: 520, height: 284 })
  await page.reload()
  await page.waitForFunction(() => window.heights?.length)
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("upload", { detail: null }))
    window.noPage = window.working = false
    window.pendingUpload = null
    return refresh()
  })
  // The window keeps its size until the answer has loaded.
  await page.waitForFunction(() => window.displayed)
  await page.evaluate(() => refresh())
  const heights = await page.evaluate(() => heights)
  assert.ok(Math.min(...heights) >= 284, heights.join())
  await page.evaluate(() => contentEvent(displayed.revision, { type: "ready", height: 90 }))
  await page.waitForFunction(() => layout.page && layout.height < 284)
  // The child webview restores the initial fragment and handles local links itself.
  const child = await browser.newPage()
  child.setDefaultTimeout(5000)
  await child.setContent(`<style>#panel:not(:target){display:none}</style>
    <a href="#Gr%C3%B6%C3%9Fe">Jump</a> <a href="#50%">Literal</a>
    <a href="#panel">Show</a> <div id="panel">Settings</div>
    <div style="height:1200px"></div><p id="Größe">Target</p>
    <div style="height:1200px"></div><p id="50%">Percent</p>`)
  await child.evaluate(() => {
    window.__TAURI_INTERNALS__ = {
      invoke: async (_, { value }) => {
        if ("height" in value) window.opened = value.height
        return value.type === "ready" ? { y: 0, hash: "#Gr%C3%B6%C3%9Fe" } : null
      },
    }
  })
  await child.addScriptTag({ path: new URL("../ui/dist/content.js", import.meta.url).pathname })
  await child.waitForFunction(() => window.scrollY > 0)
  assert.equal(await child.locator(":target").getAttribute("id"), "Größe")
  const historyLength = await child.evaluate(() => history.length)
  const target = await child.evaluate(() => window.scrollY)
  await child.getByText("Literal").click()
  assert.ok(await child.evaluate(() => window.scrollY) > target)
  await child.getByText("Jump").click()
  assert.equal(await child.evaluate(() => window.scrollY), target)
  assert.equal(await child.locator("#panel").isVisible(), false)
  await child.getByText("Show").click()
  await child.locator("#panel:target").waitFor()
  // Ctrl zooms the native view, and the window keeps its size.
  await child.evaluate(() => {
    window.sent = []
    window.__TAURI_INTERNALS__.invoke = async (_, { value }) => { sent.push(value) }
  })
  const opened = await child.evaluate(() => opened)
  const zooms = () => child.evaluate(() => sent.splice(0).filter(e => e.type === "zoom").map(e => e.zoom))
  await child.keyboard.press("Control++")
  const [larger] = await zooms()
  assert.ok(larger > 1.1 && larger < 1.2)
  await child.keyboard.down("Control")
  await child.mouse.wheel(0, 100)
  await child.keyboard.up("Control")
  await child.waitForFunction(() => sent.some(e => e.type === "zoom"))
  assert.ok((await zooms()).at(-1) < larger)
  await child.keyboard.press("Control+0")
  assert.deepEqual(await zooms(), [1])
  await child.keyboard.press("Control++")
  // The bridge is simulated, so change the layout like the native zoom does.
  const normal = child.viewportSize()
  await child.setViewportSize({ width: 300, height: normal.height })
  await child.waitForTimeout(500)
  assert.ok(await child.evaluate(() => !sent.some(e => e.type === "size")))
  // Content that grows afterwards still makes room for itself.
  const grown = await child.evaluate(async () => {
    document.querySelector('[style="height:1200px"]').style.height = "1300px"
    while (!sent.some(e => e.type === "size")) await new Promise(resolve => setTimeout(resolve, 20))
    return sent.find(e => e.type === "size").height
  })
  await child.setViewportSize(normal)
  assert.ok(Math.abs(grown - opened - 100 * larger) <= 2, `${opened} ${grown}`)
  assert.equal(await child.evaluate(() => history.length), historyLength)
  await checkPdf(page, child)
  console.log("Passed: Windows mouse hold, focus changes, file selection, outside dismissal, questions, uploads, anchors and PDFs")
} finally {
  await browser.close()
}

async function checkPdf(page, child) {
  const file = "sub/long-multi-page-report-for-the-current-answer.pdf"
  const follow = download => page.evaluate(({ file, download }) =>
    contentEvent(displayed.revision, { type: "follow", href: file + "#page=3", download }), { file, download })
  await follow(true)
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), { op: "download", value: { index: 0, path: file } })
  await follow(false)
  assert.equal(await page.locator("#title").textContent(), file.slice(4))
  assert.equal(await page.evaluate(() => displayed.hash), "#page=3")
  await page.evaluate(() => refresh())
  assert.equal(await page.locator("#title").textContent(), file.slice(4))
  const origin = page.locator("#origin")
  assert.equal(await origin.textContent(), "from Current answer")
  assert.ok(await page.isVisible("#document") && await page.isHidden("header img"))
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/desktop-linked.png` })
  await page.click("#prev")
  await page.waitForFunction(() => !displayed.source)
  assert.ok(await origin.isHidden() && await page.isHidden("#document"))
  assert.equal(await page.locator("#title").textContent(), "Current answer")
  // Escape leaves one page after the other, from the title bar or from the content.
  const open = (href, title) => page.evaluate(async ({ href, title }) => {
    window.asset = `<title>${title}</title><p>Page</p>`
    await contentEvent(displayed.revision, { type: "scroll", y: 40 })
    await contentEvent(displayed.revision, { type: "follow", href, download: false })
  }, { href, title })
  const source = () => page.evaluate(() => displayed.source)
  await open("sub/costs.html", "Costs")
  assert.equal(await page.textContent("#title"), "Costs")
  assert.equal(await origin.textContent(), "from Current answer")
  await open("long.pdf", "")
  assert.equal(await source(), "sub/long.pdf")
  await page.keyboard.press("Escape")
  await page.waitForFunction(() => displayed.source === "sub/costs.html" && displayed.y === 40)
  assert.equal(await page.textContent("#title"), "Costs")
  // A link back to an earlier page does not make the way to the answer longer.
  await open("other.html", "Other")
  await open("costs.html", "Costs")
  await page.evaluate(() => contentEvent(displayed.revision, { type: "key", key: "Escape" }))
  await page.waitForFunction(() => !displayed.source)
  assert.equal(await page.textContent("#title"), "Current answer")
  // On the answer itself, Escape does nothing. Canceling a recording keeps the page, too.
  const revision = () => page.evaluate(() => displayed.revision)
  const shown = await revision()
  await page.keyboard.press("Escape")
  await page.waitForTimeout(100)
  assert.equal(await revision(), shown)
  await open("costs.html", "Costs")
  await page.evaluate(() => { window.canceling = true })
  await page.keyboard.press("Escape")
  await page.waitForTimeout(100)
  assert.equal(await source(), "costs.html")
  await page.evaluate(() => { window.canceling = false })
  await page.keyboard.press("ArrowLeft")
  await page.waitForFunction(() => !displayed.source)
  const show = html => page.evaluate(async html => {
    window.answer = html
    await refresh()
    delete window.answer
    return displayed.source
  }, html)
  const link = `<a href="${file}#page=3"><strong>Report</strong></a>`
  assert.equal(await show(`\n${link} `), file)
  assert.equal(await page.evaluate(() => displayed.hash), "#page=3")
  assert.ok(await page.isHidden("nav"))
  await page.evaluate(() => refresh())
  assert.equal(await page.textContent("#title"), file.slice(4))
  for (const html of [
    `${link} Details`, link + link, `<a download href="${file}">Save</a>`,
    `<a href="${file}"><img src="preview.png"></a>`,
    '<a href="https://example.org/report.pdf">External</a>',
    '<a href="//example.org/report.pdf">External</a>',
  ]) {
    assert.equal(await show(html), undefined)
    assert.equal(await page.textContent("#title"), "Current answer")
  }
  await child.route("https://answer.localhost/**", servePdf)
  await child.goto("https://answer.localhost/pdf/viewer.html")
  await child.evaluate(() => {
    window.__TAURI_INTERNALS__ = {
      invoke: async (_, { value }) => value.type === "ready" ? { y: 0, hash: "#page=3" } : null,
    }
  })
  await child.evaluate(await readFile(new URL("../ui/dist/content.js", import.meta.url), "utf8"))
  const line = child.getByText("Sample text on page 3", { exact: true })
  await line.waitFor()
  const box = await line.boundingBox()
  await child.mouse.move(box.x + 1, box.y + box.height / 2)
  await child.mouse.down()
  await child.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 10 })
  await child.mouse.up()
  assert.equal(await child.evaluate(() => getSelection().toString()), "Sample text on page 3")
  // The whole page is visible, in the middle of the window.
  const sheet = number => child.locator(`section[data-index="${number - 1}"]`).boundingBox()
  const { width, height } = child.viewportSize()
  const whole = await sheet(3)
  assert.ok(Math.abs(whole.y - 8) < 1 && Math.abs(whole.height - (height - 16)) < 1, JSON.stringify(whole))
  assert.ok(Math.abs(whole.x + whole.width / 2 - width / 2) < 10)
  if (process.env.SHOTS) await child.screenshot({ path: `${process.env.SHOTS}/desktop-pdf.png` })
  // Zooming keeps the spot under the pointer and sharpens the page.
  const spot = async () => {
    const page = await sheet(3)
    return [(500 - page.x) / page.width, (300 - page.y) / page.height]
  }
  const before = await spot()
  await child.mouse.move(500, 300)
  await child.keyboard.down("Control")
  for (let i = 0; i < 8; i++) await child.mouse.wheel(0, -100)
  await child.keyboard.up("Control")
  await child.waitForFunction(width => document.querySelector('[data-index="2"] canvas')?.width > 2 * width, whole.width)
  const large = await sheet(3)
  assert.ok(large.width > width)
  // A page that fits is centered, so only the height stays the same until it is wider than the window.
  const during = await spot()
  assert.ok(Math.abs(during[1] - before[1]) < .01, `${before} ${during}`)
  const words = await line.boundingBox()
  assert.ok(Math.abs(words.width / box.width - large.width / whole.width) < .1)
  if (process.env.SHOTS) await child.screenshot({ path: `${process.env.SHOTS}/desktop-pdf-zoomed.png` })
  await child.keyboard.down("Control")
  await child.mouse.wheel(0, -100)
  await child.keyboard.up("Control")
  await child.waitForFunction(width => document.querySelector('[data-index="2"]').clientWidth > 1.1 * width, large.width)
  for (const [i, value] of (await spot()).entries()) assert.ok(Math.abs(value - during[i]) < .01, `${during} ${value}`)
  await child.keyboard.press("Control+0")
  assert.ok(Math.abs((await sheet(3)).height - whole.height) < 1)
  // A low window keeps the text readable, and a narrow one never cuts off the page.
  await child.setViewportSize({ width: 1280, height: 400 })
  await child.waitForFunction(() => Math.abs(document.querySelector("section").getBoundingClientRect().height - 640) < 1)
  await child.setViewportSize({ width: 320, height: 400 })
  await child.waitForFunction(() => Math.abs(document.querySelector("section").getBoundingClientRect().width - 304) < 16)
  assert.ok(await child.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
  await child.setViewportSize({ width, height })
  await child.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  await child.getByText("Sample text on page 20", { exact: true }).waitFor()
  assert.equal(await child.evaluate(() => getSelection().toString()), "Sample text on page 3")
  // Another window size does not change the place where the user continues to read.
  const place = await child.evaluate(() => {
    window.scrollTo(0, document.querySelector('[data-index="6"]').offsetTop + 200)
    return pdfView.position()
  })
  assert.equal(Math.floor(place / 10_000), 6)
  await child.setViewportSize({ width: 700, height: 900 })
  await child.goto("https://answer.localhost/pdf/viewer.html")
  await child.evaluate(y => {
    window.__TAURI_INTERNALS__ = { invoke: async (_, { value }) => value.type === "ready" ? { y, hash: "" } : null }
  }, place)
  await child.evaluate(await readFile(new URL("../ui/dist/content.js", import.meta.url), "utf8"))
  await child.waitForFunction(place => window.pdfView && Math.abs(pdfView.position() - place) < 30, place)
}
