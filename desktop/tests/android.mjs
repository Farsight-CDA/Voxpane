// Run with Node and Playwright after building the frontend. The native bridge
// is simulated so a test can control the exact order of network events.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { chromium } from "@playwright/test"
import { servePdf } from "./pdf.mjs"

const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 412, height: 915 }, hasTouch: true })
  const saved = {}
  await page.exposeFunction("preferences", (op, input) => {
    if (op === "saveDock") saved.dock = input
    if (op === "saveModel") saved.model = input.model
    if (op === "saveQuality") saved.quality = input.quality
    if (op === "saveListener") saved.listeningModel = input.model
    if (op === "saveSessions" && input.profile === "one") saved.open = input.ids
    return saved
  })
  page.setDefaultTimeout(5000)
  // Check what the layout must achieve, not exact sizes and gaps. Those are free to change.
  const below = (upper, lower) => upper.y + upper.height <= lower.y + 1
  const onScreen = box => {
    const { width, height } = page.viewportSize()
    return box.x >= -1 && box.y >= -1 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1
  }
  const config = JSON.parse(await readFile(new URL("../tauri.android.conf.json", import.meta.url)))
  await page.route("https://tauri.localhost/**", route => {
    const path = new URL(route.request().url()).pathname
    return route.fulfill({
      path: new URL(`../ui${path}`, import.meta.url).pathname,
      headers: { "Content-Security-Policy": config.app.security.csp },
    })
  })
  const assets = []
  await page.route("https://answer.localhost/**", route => {
    const path = new URL(route.request().url()).pathname
    assets.push(path)
    if (path.startsWith("/pdf/")) return servePdf(route)
    if (path.endsWith(".css")) return route.fulfill({
      contentType: "text/css", body: `b { background-image:url(../../tile.svg); color:rgb(1,2,3) }`,
    })
    return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"/>' })
  })
  await page.addInitScript(() => {
    window.calls = []
    window.busy = true
    window.background = { ses_c: { title: "Third", model: "voice/b#low", busy: true } }
    window.responses = []
    window.wake = window.release = () => {}
    window.addEventListener("voice-refresh", () => {
      window.news = true
      window.release()
    })
    window.profiles = [{ id: "one", server: "https://example.org", name: "Devbox", mode: "device" }]
    window.recording = { progress: 0, waiting: 0, error: null }
    window.emit = (event, upload = null, session = window.resumed?.id || "ses_a", answered = null) => {
      window.outbox = upload
      window.dispatchEvent(new CustomEvent("voice-upload", { detail: { event, session, upload, answered } }))
    }
    window.__TAURI_INTERNALS__ = {
      async invoke(_, { op, input }) {
        window.calls.push(op)
        if (op === "camera") return window.photo ?? {}
        if (op === "gallery") {
          window.galleryLimit = input.limit
          return { files: window.picked ?? [] }
        }
        if (op === "clipboard") return { name: "clipboard.png", data: "YWJj", size: 3 }
        if (op === "answerPreview") {
          const visible = selector => getComputedStyle(document.querySelector(selector)).visibility !== "hidden"
          if (visible("#talk") || visible("#position") || visible("#attachments") ||
              getComputedStyle(document.querySelector("main")).filter !== "none") throw Error("Obscured preview")
          window.captureBounds = input
          const canvas = document.createElement("canvas")
          canvas.width = 824
          canvas.height = 1600
          return { data: canvas.toDataURL().split(",")[1] }
        }
        if (op === "settingsVisible") window.settingsBackEnabled = input.visible
        if (op === "profiles") {
          if (window.selected === "two" && !window.profiles.some(p => p.id === "two")) {
            window.profiles.push({ id: "two", name: "Home", server: "https://home.example", mode: "passkey" })
          }
          return { profiles: window.profiles, selected: window.selected }
        }
        if (op === "scan" || op === "clipboardText") return { text: window.text }
        if (op === "releases") window.visited = op
        if (op === "cancelConnect") window.cancel?.()
        if (op === "connect") {
          window.target = input.id
          window.accepted = input.accepted
          await window.connectDelay
          if (window.failure) return { id: input.id, profiles: window.profiles, failure: window.failure }
        }
        if (op === "connect" && window.cancelled) return null
        if (op === "connect" && window.offline) throw Error("Server unavailable")
        if (op === "protect") {
          if (window.cancelUnlock) throw Error("Cancelled")
          Object.assign(window.profiles.find(p => p.id === input.id), input)
          return { profiles: window.profiles }
        }
        if (op === "forget") {
          window.profiles = window.profiles.filter(p => p.id !== input.id)
          return { profiles: window.profiles }
        }
        if (op === "pair") {
          window.paired = input
          if (window.holdPair && await new Promise(resolve => {
            window.cancel = () => resolve(true)
            window.finishPair = () => resolve(false)
          })) return null
          if (window.expired) throw "Link expired. Run the command again."
          const known = window.profiles.find(p => p.id === input.id)
          if (!known) window.profiles.push({ id: "two", name: input.name, mode: "session", server: "https://other.example" })
          if (window.failure) return { id: "two", profiles: window.profiles, failure: window.failure }
        }
        if (op === "connect" || op === "pair") return {
          id: input.id || (op === "pair" ? "two" : "one"), profiles: window.profiles, warning: "",
          server: op === "pair" ? "https://other.example" : "https://example.org", models: [
          { id: "voice/a", name: "A", variants: ["high"], audio: true },
          { id: "voice/b", name: "B", variants: ["low", "max"], audio: true },
          { id: "voice/c", name: "C", variants: [], audio: true },
          ...Array.from({ length: 15 }, (_, i) => ({ id: `openai/demo${i}`, name: `Example ${i}`, variants: [], audio: false })),
        ], settings: await window.preferences(op, input) }
        if (op === "recentModels") await window.recentDelay
        if (op === "recentModels" && window.recentError) throw Error("Unknown method")
        if (op === "recentModels") return window.recent ?? ["voice/b#max", "openai/demo3", "voice/a", "voice/c"]
        if (op === "wake") window.wake()
        if (op === "sessionModel") {
          if (window.rejectSave) throw Error("Server unavailable")
          if (window.saving) throw Error("Overlapping writes")
          window.saving = true
          await new Promise(resolve => setTimeout(resolve, 100))
          window.saving = false
          window.lastChange = input
        }
        if (op === "saveQuality" && window.rejectSave) throw Error("Could not save")
        if (op === "saveDock" || op === "saveQuality" || op === "saveModel" || op === "saveListener" || op === "saveSessions") return window.preferences(op, input)
        if (op === "send") {
          window.sent = input
          if (window.silent) return null
          if (window.hold) return input.draft
          if (input.keep) return { upload: window.outbox = { ...window.recording, error: "Interrupted" } }
          // Delivery continues after the microphone is released.
          if (!window.manual) setTimeout(() => {
            if (!window.resumed) window.emit("created")
            window.emit("delivered", null, undefined, input.draft?.id)
          }, 20)
          return { upload: window.recording }
        }
        if (op === "document" && input.source === "report.PDF") return "https://answer.localhost/pdf/viewer.html"
        if (op === "document") return `https://answer.localhost/doc${input.index}/${input.source ?? "inline.html"}`
        if (op === "link") window.visited = input.url
        if (op === "page") {
          if (input.index !== 0) throw Error("Wrong snapshot")
          if (input.path === "sub/details.html") return `<div style="height:1200px"></div>
            <style>#panel:not(:target){display:none}</style>
            <a id="Größe" href="#panel">Show panel</a><img src="detail.svg">
            <div id="panel">Panel contents</div><a href="../stats.html">Statistics</a>`
          if (input.path === "stats.html") return `<a href="stats.html" download>Save HTML</a>
            <p><a download href="report.PDF">Save PDF</a></p><p><a href="report.PDF#page=3">Read PDF</a></p>`
          throw Error("Missing page")
        }
        if (op === "download") {
          window.download = input
          return { saved: true }
        }
        if (op === "resume") {
          await window.resumeDelay
          if (input.id === "ses_deleted") return { deleted: true }
          if (input.id === "ses_offline" && !window.online) throw Error("Server unavailable")
          window.resumed = input
          if (input.id === "ses_helper") return { title: "Voxpane voice question", lastAnswerId: "msg_old",
            model: "voice/a", upload: null, elsewhere: [], busy: false,
            pages: window.unanswered ? [] : [{ title: "Open session", html: `<p>Other</p><a href="resume:">Open session</a>`, resume: ["ses_b"], blank: true }] }
          return { title: input.id === "ses_a" ? "Back again" : "Other", lastAnswerId: "msg_old",
            model: window.lastChange?.id === input.id ? window.lastChange.model : "voice/a",
            upload: null, elsewhere: window.elsewhere ?? [],
            pages: [{ html: "Session restored" }], busy: false }
        }
        if (op === "new") {
          window.resumed = undefined
          return { upload: null, elsewhere: window.elsewhere ?? [] }
        }
        if (op === "tryAgain") window.again = input
        if (op === "retryUpload") window.emit("changed", { ...window.recording, progress: .1 })
        if (op === "discardTake") window.discardedTake = input
        if (op === "discardUpload") {
          window.discarded = input
          if (!input.session) window.emit("changed")
        }
        if (op === "stop") {
          window.busy = false
          return null
        }
        if (op === "answer") {
          window.answered = input
          await window.answering
        }
        if (op === "updates") {
          // Hold the request until something is new, like the server. Only one may wait.
          if (window.asking) throw Error("Overlapping requests")
          window.asking = true
          window.followed = input.others.map(o => o.id)
          try {
            for (;;) {
              const others = input.others.map(({ id, state }) => {
                const status = window.background[id] ?? { error: "Unavailable" }
                const next = JSON.stringify(status)
                return next !== state && { id, state: next, title: id, model: "voice/a", busy: false, lastAnswerId: "msg_old", ...status }
              }).filter(Boolean)
              if (input.fresh || window.news || others.length) {
                window.news = false
                const next = await window.responses.shift()
                if (next && "retry" in next) {
                  // The native app then asks for any answer, to see that the server is back.
                  window.news = true
                  return next
                }
                return { others, current: next ?? {
                  busy: window.busy, pages: [], resume: [], progress: window.progress, elapsed: window.workedFor,
                  title: "Voxpane voice question", lastAnswerId: "msg_old", question: window.asked, upload: window.outbox,
                } }
              }
              if (await new Promise(resolve => {
                window.release = () => resolve(false)
                window.wake = () => resolve(true)
              })) return null
            }
          } finally { window.asking = false }
        }
      },
    }
  })
  // Without anything to report, the microphone needs no explanation.
  const idle = async () => {
    await page.locator("#talk:enabled").waitFor()
    assert.equal(await page.locator("footer").textContent(), "")
  }
  await page.goto("https://tauri.localhost/android.html")
  await idle()
  assert.deepEqual(await page.evaluate(() => calls), ["profiles","connect","permission","recentModels"])
  const settings = page.getByRole("button", { name: "Settings" })
  const subtitle = page.locator("#currentModel")
  assert.equal(await subtitle.textContent(), "A")
  assert.ok(below(await page.locator("#title").boundingBox(), await subtitle.boundingBox()))
  // A new conversation offers the latest models. The choice does not change the default.
  const start = page.locator("#start")
  const radio = (panel, value) => panel.locator(`input[value="${value}"]`)
  const offers = () => start.locator("input").evaluateAll(all => all.map(i => i.value + (i.checked ? " *" : "")))
  // Without a listening model, a text model could not hear the first message.
  assert.deepEqual(await offers(), ["voice/b#max", "voice/a *", "voice/c"])
  saved.listeningModel = "voice/c"
  await page.reload()
  await idle()
  await start.waitFor()
  assert.deepEqual(await offers(), ["voice/b#max", "openai/demo3", "voice/a *", "voice/c"])
  assert.equal(await start.getByText("Native audio").count(), 3)
  assert.equal(await start.getByText("Text only").count(), 1)
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/android-start.png` })
  await radio(start, "openai/demo3").tap()
  assert.equal(await subtitle.textContent(), "Example 3")
  // The listening model is a setting and not part of this choice.
  assert.equal(await start.locator("button").count(), 0)
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/android-start-text.png` })
  assert.equal(await subtitle.textContent(), "Example 3")
  assert.equal(saved.model, undefined)
  await page.tap("#switcher")
  await page.tap("#new")
  await page.waitForFunction(() => document.querySelector("#start input[value='voice/a']").checked)
  assert.equal(await subtitle.textContent(), "A")
  // The whole list can be reached above the microphone on a small phone.
  const large = page.viewportSize()
  await page.setViewportSize({ width: 360, height: 400 })
  await start.evaluate(s => s.scrollTo(0, s.scrollHeight))
  assert.ok(below(await start.locator(".startModel").last().boundingBox(), await page.locator("#talk").boundingBox()))
  await page.setViewportSize(large)
  await start.evaluate(s => s.scrollTo(0, 0))
  await radio(start, "voice/b#max").tap()
  assert.equal(await subtitle.textContent(), "B · max")
  await settings.tap()
  await page.locator("#preferences").waitFor()
  assert.equal(await page.evaluate(() => window.settingsBackEnabled), true)
  const back = () => page.evaluate(() => window.dispatchEvent(new Event("settings-back")))
  const manage = page.locator("#manageProfiles")
  const currentProfile = page.locator("#currentProfile")
  await currentProfile.getByText("Devbox").waitFor()
  await manage.waitFor()
  // Even a single connection leads to adding another one.
  assert.ok(await currentProfile.getByRole("button").isEnabled())
  assert.equal(await page.getByRole("tab").count(), 0)
  const version = page.locator("#version")
  assert.ok(await version.textContent())
  assert.ok(onScreen(await version.boundingBox()))
  await page.locator("#appSettings").evaluate(panel => panel.style.minHeight = "120vh")
  assert.ok((await version.boundingBox()).y > page.viewportSize().height)
  await version.scrollIntoViewIfNeeded()
  assert.ok((await version.boundingBox()).y < page.viewportSize().height)
  await page.locator("#appSettings").evaluate(panel => panel.style.removeProperty("min-height"))
  // Without a saved choice, phones record at standard quality.
  const quality = page.locator("#quality")
  assert.ok(await radio(quality, "medium").isChecked())
  await page.evaluate(() => { window.rejectSave = true })
  await radio(quality, "high").tap()
  await page.getByText("Could not save").waitFor()
  assert.ok(await radio(quality, "medium").isChecked())
  await page.evaluate(() => { window.rejectSave = false })
  await radio(quality, "low").tap()
  const defaults = page.locator("#defaultPicker")
  const picker = page.locator("#sessionPicker")
  async function checkLayout(panel) {
    const list = panel.getByRole("radiogroup", {name: "Model", exact: true})
    assert.ok(await list.evaluate(node => node.scrollHeight > node.clientHeight))
    const levels = await panel.getByRole("radiogroup", {name: "Reasoning"}).boundingBox()
    assert.ok(levels.y + levels.height <= page.viewportSize().height)
  }
  const primary = panel => panel.locator(".modelCard").first()
  const listener = panel => panel.locator(".modelCard").last()
  assert.equal(await listener(defaults).isVisible(), false)
  await primary(defaults).getByText("New conversations").waitFor()
  await primary(defaults).tap()
  await page.getByText("Devbox · New conversations").waitFor()
  assert.equal(await manage.isVisible(), false)
  await checkLayout(defaults)
  const headings = defaults.locator(".groupTitle:visible")
  assert.deepEqual(await headings.allTextContents(), ["Native audio", "Requires listening model"])
  await page.fill("#defaultSearch", "openai example 12")
  assert.deepEqual(await headings.allTextContents(), ["Requires listening model"])
  assert.equal(await defaults.locator("label[data-provider]:visible").count(), 1)
  await page.fill("#defaultSearch", "voice/b")
  assert.deepEqual(await headings.allTextContents(), ["Native audio"])
  assert.equal(await defaults.locator("label[data-provider]:visible").count(), 1)
  await page.fill("#defaultSearch", "nothing")
  assert.equal(await headings.count(), 0)
  await defaults.getByText("No matching models").waitFor()
  await page.fill("#defaultSearch", "")
  await radio(defaults,"high").tap()
  await page.tap("#backDefaults")
  await primary(defaults).getByText("High").waitFor()
  await manage.tap()
  await page.locator("#profileList").getByText("Devbox").waitFor()
  await back()
  await manage.waitFor()
  assert.equal(await page.locator("#menu").isVisible(), false)
  await page.tap("#done")
  assert.equal(await subtitle.textContent(), "A · high")
  assert.equal(await page.evaluate(() => window.settingsBackEnabled), false)
  await page.tap("#attach")
  await page.locator("#attachments").waitFor()
  assert.equal(await page.evaluate(() => calls.includes("start")), false)
  assert.equal(await page.evaluate(() => calls.includes("clipboard")), false)
  const sheet = page.locator("#attachments")
  await sheet.evaluate(d => Promise.all(d.getAnimations().map(a => a.finished)))
  assert.ok(onScreen(await sheet.boundingBox()))
  assert.equal(await sheet.locator("small").isVisible(), false)
  assert.deepEqual(await sheet.locator(".sources button").allInnerTexts(), ["Camera", "Gallery", "Files", "Paste"])
  const buttonsY = (await sheet.locator(".camera").boundingBox()).y
  await page.tap("#attachments .camera")
  assert.equal(await page.locator("#attachments li").count(), 0)
  await page.evaluate(() => {
    const data = document.createElement("canvas").toDataURL("image/jpeg").split(",")[1]
    window.photo = { name: "photo.jpg", data, size: atob(data).length }
  })
  await page.tap("#attachments .camera")
  await sheet.locator(".thumbnail img").evaluate(img => img.decode())
  assert.equal(await sheet.locator("progress").evaluate(p => p.value), await page.evaluate(() => window.photo.size))
  assert.equal((await sheet.locator(".camera").boundingBox()).y, buttonsY)
  const heading = await sheet.locator("h2").boundingBox()
  await page.mouse.move(heading.x + 5, heading.y + 5)
  await page.mouse.down()
  await page.mouse.move(heading.x + 5, heading.y + 115, { steps: 5 })
  await page.mouse.up()
  await sheet.waitFor({ state: "hidden" })
  await page.tap("#attach")
  await sheet.evaluate(d => Promise.all(d.getAnimations().map(a => a.finished)))
  await page.tap("#attachments .clipboard")
  await page.getByText("clipboard.png").waitFor()
  assert.equal(await page.locator("#attachments li").count(), 2)
  await page.getByRole("button", { name: "Remove photo.jpg" }).tap()
  await page.getByRole("button", { name: "Remove clipboard.png" }).tap()
  await page.tap("#attachments .gallery")
  assert.equal(await page.evaluate(() => window.galleryLimit), 16)
  assert.equal(await page.locator("#attachments li").count(), 0)
  await page.evaluate(() => {
    window.picked = ["a.jpg", "b.jpg"].map(name => ({ ...window.photo, name }))
  })
  await page.tap("#attachments .gallery")
  await page.getByText("b.jpg").waitFor()
  assert.equal(await page.locator("#attachments li").count(), 2)
  await page.evaluate(() => {
    window.picked = Array.from({ length: 15 }, (_, i) => ({ ...window.photo, name: `${i}.jpg` }))
  })
  await page.tap("#attachments .gallery")
  await page.getByText("Select up to 16 files.").waitFor()
  assert.equal(await page.evaluate(() => window.galleryLimit), 14)
  assert.equal(await page.locator("#attachments li").count(), 2)
  for (const name of ["a.jpg", "b.jpg"]) await page.getByRole("button", { name: `Remove ${name}` }).tap()
  await page.setInputFiles("#attachments input", Array.from({ length: 16 }, (_, i) =>
    ({ name: `item-${i}.txt`, mimeType: "text/plain", buffer: Buffer.from("x") })))
  await sheet.locator("li").nth(15).waitFor({ state: "attached" })
  assert.ok(onScreen(await sheet.boundingBox()))
  assert.ok(await sheet.locator("ul").evaluate(l => l.scrollHeight > l.clientHeight))
  assert.equal((await sheet.locator(".camera").boundingBox()).y, buttonsY)
  await page.evaluate(() => window.dispatchEvent(new Event("settings-back")))
  await sheet.waitFor({ state: "hidden" })
  await page.tap("#attach")
  for (let i = 0; i < 16; i++) await sheet.locator("li button").first().click()
  await page.locator("#attachments input").evaluate(input => {
    const selection = new DataTransfer()
    selection.items.add(new File([new Uint8Array(64 * 1024 * 1024)], "full.bin"))
    input.files = selection.files
    input.dispatchEvent(new Event("change"))
  })
  const removeFull = page.getByRole("button", { name: "Remove full.bin" })
  await removeFull.waitFor()
  await page.tap("#attachments .clipboard")
  assert.match(await page.locator("#attachments [role=alert]").textContent(), /64 MiB/)
  await page.setInputFiles("#attachments input", { name: "extra", mimeType: "text/plain", buffer: Buffer.from("x") })
  assert.match(await page.locator("#attachments [role=alert]").textContent(), /64 MiB/)
  await removeFull.click()
  await page.setInputFiles("#attachments input", [
    { name: "one.txt", mimeType: "text/plain", buffer: Buffer.from("one") },
    { name: "two.txt", mimeType: "text/plain", buffer: Buffer.from("two") },
  ])
  await page.getByRole("button", { name: "Remove two.txt" }).click()
  await page.tap("#attachments h2")
  assert.ok(await page.locator("#attachments").isVisible())
  await page.touchscreen.tap(10, 100)
  await page.locator("#attachments").waitFor({ state: "hidden" })
  assert.equal(await page.locator("#attach span").textContent(), "1")
  await page.hover("#talk")
  await page.mouse.down()
  await page.locator("#talk.live").waitFor()
  assert.equal(await page.locator("footer").textContent(), "")
  await page.mouse.up()
  await page.waitForFunction(() => window.calls.includes("updates"))
  const fileId = await page.evaluate(() => window.sent.files[0].localId)
  assert.ok(Number.isSafeInteger(fileId))
  assert.deepEqual(await page.evaluate(() => window.sent.files), [{ name: "one.txt", data: "b25l", size: 3, localId: fileId }])
  assert.equal(await page.locator("#attach span").textContent(), "")
  await page.locator("#switcher[aria-busy=true]").waitFor()
  const waiting = page.locator("#waiting")
  await waiting.getByRole("timer").filter({ hasText: /^0:0[1-9]$/ }).waitFor()
  const progress = (...texts) => page.evaluate(texts => {
    window.busy = texts.length > 0
    window.progress = texts.map((text, i) => ({ text, at: 6000 + i * 15_000 }))
    window.dispatchEvent(new Event("voice-refresh"))
  }, texts)
  await progress("Checking files")
  await waiting.getByText("Checking files").waitFor()
  assert.equal(await page.locator("footer").textContent(), "")
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/android-waiting.png` })
  // The request began long before this app was opened.
  await page.evaluate(() => { window.workedFor = 3_782_000 })
  await progress("Checking more files")
  await waiting.getByRole("timer").filter({ hasText: /^63:0[2-9]$/ }).waitFor()
  await page.evaluate(() => { delete window.workedFor })
  await page.emulateMedia({ reducedMotion: "reduce" })
  assert.equal(await waiting.locator("svg").evaluate(e => getComputedStyle(e).animationName), "none")
  await page.emulateMedia({ reducedMotion: "no-preference" })
  const failTurn = (id, resume = []) => page.evaluate(({ id, resume }) => {
    window.busy = false
    window.responses.push({ model: "voice/a", busy: false, title: "Voxpane voice question",
      pages: [], resume, failedTurn: { id, unreadable: false, reason: "Usage limit reached" }, lastAnswerId: "msg_old" })
    window.dispatchEvent(new Event("voice-refresh"))
  }, { id, resume })
  const failed = page.locator("#turnError")
  await failTurn("msg_first")
  await failed.waitFor()
  assert.ok(await page.isHidden("#position"))
  assert.ok(await page.isHidden("#stop"))
  assert.ok(await page.isHidden("#elapsed"))
  assert.equal(await page.textContent("#waitingProgress"), "")
  assert.equal(await page.textContent("footer"), "")
  await failed.getByText("Usage limit reached").waitFor()
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/android-failed.png` })
  await page.evaluate(() => { window.busy = true })
  await failed.getByRole("button", { name: "Try again" }).tap()
  await failed.waitFor({ state: "hidden" })
  await page.locator("#stop").waitFor()
  assert.deepEqual(await page.evaluate(() => window.again), { id: "msg_first" })
  // An unreadable answer is reported once the background work has ended.
  const unreadable = busy => page.evaluate(busy => {
    window.busy = busy
    window.responses.push({ model: "voice/a", busy, title: "Voxpane voice question", pages: [], resume: [], lastAnswerId: "msg_old",
      failedTurn: busy ? { id: "msg_bad", unreadable: true, reason: null } : null })
    window.dispatchEvent(new Event("voice-refresh"))
  }, busy)
  await unreadable(true)
  await page.waitForFunction(() => !window.responses.length)
  assert.ok(await failed.isHidden())
  await unreadable(false)
  await failed.getByText("This answer can’t be shown").waitFor()
  await progress("Checking files")
  await waiting.getByText("Checking files").waitFor()
  assert.ok(await failed.isHidden())
  assert.ok(await page.isVisible("#elapsed"))
  await page.tap("#switcher")
  await page.locator("#sessions [aria-current=true][aria-busy=true]").waitFor()
  await page.locator("#sessions .edit-session").tap()
  await primary(picker).tap()
  await page.evaluate(() => {
    window.responses.push(new Promise(resolve => {
      window.finishRead = () => resolve({ model: "voice/a", busy: true,
        title: "Voxpane voice question", pages: [], resume: [], lastAnswerId: "" })
    }))
    window.dispatchEvent(new Event("voice-refresh"))
  })
  await page.waitForFunction(() => !window.responses.length)
  await radio(picker, "openai/demo0").tap()
  await page.locator("#backModels:enabled").waitFor()
  assert.deepEqual(await page.evaluate(() => window.lastChange), { id: "ses_a", model: "openai/demo0" })
  await page.evaluate(() => window.finishRead())
  await page.tap("#backModels")
  await page.tap("#backModels")
  assert.equal(await subtitle.textContent(), "Example 0")
  await page.locator("#sessions [aria-current=true][aria-busy=true]").waitFor()
  // System back closes only the list. The next one may leave the app.
  assert.equal(await page.evaluate(() => window.settingsBackEnabled), true)
  await page.evaluate(() => window.dispatchEvent(new Event("settings-back")))
  await page.locator("#menu").waitFor({ state: "hidden" })
  await page.waitForFunction(() => !window.settingsBackEnabled)
  await page.click("#talk", { delay: 250 })
  await page.waitForFunction(() => window.calls.filter(c => c === "send").length === 2)
  await page.tap("#stop")
  await page.locator("#stop").waitFor({ state: "hidden" })
  await waiting.waitFor({ state: "hidden" })
  assert.equal(await page.textContent("#waitingProgress"), "")
  assert.equal(await page.locator("#switcher").getAttribute("aria-busy"), "false")
  await page.evaluate(() => {
    window.responses.push(
      { error: "Offline", retry: true, delay: 10 },
      { error: "Offline", retry: true, delay: 1500 },
      { busy: false, title: "Voice dashboard", lastAnswerId: "msg_old", pages: [{
        title: "First view", html: '<b>First answer</b><img src="inline.svg"><a href="sub/details.html#Gr%C3%B6%C3%9Fe">Details</a>',
      }, {
        title: "Second view",
        html: `<link rel="stylesheet" href="sub/css/theme.css"><b>Background result</b>
          <img src="sub/preview.svg"><img hidden src="https://answer.localhost/doc0/other.svg">
          <input type="range" style="width:90%"><a href="file.apk">Download</a>`,
      }], resume: [] },
    )
    window.dispatchEvent(new Event("voice-refresh"))
  })
  const outage = page.locator("#linkBar")
  await outage.getByText(/^Can’t reach .+ · retrying in [12] s$/).waitFor()
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/android-outage.png` })
  await outage.getByRole("button", { name: "Retry" }).tap()
  await page.frameLocator("iframe").getByText("Background result").waitFor()
  assert.ok(await outage.isHidden())
  await page.waitForFunction(() => {
    const doc = document.querySelector("iframe").contentDocument
    return doc.readyState === "complete" && doc.querySelector("img")?.naturalWidth === 7
  })
  assert.deepEqual(assets.sort(), ["/doc1/sub/css/theme.css", "/doc1/sub/preview.svg", "/doc1/tile.svg"])
  assert.equal(await page.locator("#title").textContent(), "Second view")
  const frame = page.locator("iframe")
  await frame.evaluate(f => {
    f.contentDocument.body.style.minHeight = "1800px"
    f.contentWindow.scrollTo(0, 330)
  })
  await progress("Running tests")
  await page.locator("#position.working").getByText("2/3").waitFor()
  assert.equal(await waiting.isVisible(), false)
  assert.equal(await frame.evaluate(f => f.contentWindow.scrollY), 330)
  assert.equal(await page.textContent("#title"), "Second view")
  await progress()
  await page.locator("#position").getByText("2/2").waitFor()
  assert.equal(await page.locator("#position.working").count(), 0)
  await page.tap("#attach")
  await page.locator("#attachments").waitFor()
  assert.notEqual(await page.locator("main").evaluate(m => getComputedStyle(m).filter), "none")
  assert.equal(await frame.evaluate(f => f.contentWindow.scrollY), 330)
  await page.tap("#attachments .attachment-heading .dismiss")
  assert.equal(await page.locator("main").evaluate(m => getComputedStyle(m).filter), "none")
  assert.equal(await frame.evaluate(f => f.contentWindow.scrollY), 330)
  await frame.evaluate(f => {
    f.contentDocument.body.style.minHeight = ""
    f.contentWindow.scrollTo(0, 0)
  })
  await page.frameLocator("iframe").getByText("Download").tap()
  assert.deepEqual(await page.evaluate(() => window.download), { index: 1, path: "file.apk" })
  await settings.tap()
  await primary(defaults).tap()
  await back()
  await manage.waitFor()
  await back()
  await page.locator("#preferences").waitFor({ state: "hidden" })
  assert.equal(await page.evaluate(() => window.settingsBackEnabled), false)
  await page.frameLocator("iframe").getByText("Background result").waitFor()
  assert.equal(await page.locator("#prev,#next,header #position").count(), 0)
  const counter = await page.locator("#position").boundingBox()
  assert.ok(onScreen(counter))
  assert.ok(onScreen(await page.locator("iframe").boundingBox()))
  const cdp = await page.context().newCDPSession(page)
  const region = sheet.locator(".region")
  await page.tap("#attach")
  await region.tap()
  await sheet.locator(".region-tools").waitFor()
  await page.evaluate(() => window.dispatchEvent(new Event("settings-back")))
  await sheet.waitFor({ state: "hidden" })
  assert.equal(await page.textContent(".attachment-count"), "")
  const capture = async () => {
    await page.tap("#attach")
    await region.tap()
    await sheet.locator(".region-stage img").waitFor()
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 65, y: 200 }] })
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 300, y: 450 }] })
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/android-region.png` })
    await sheet.getByText("Attach", { exact: true }).tap()
    await sheet.waitFor({ state: "hidden" })
  }
  async function swipe(from, to, y = 300) {
    for (const [type, x] of [["touchStart", from], ["touchMove", to], ["touchEnd", null]]) {
      await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: x ? [{ x, y }] : [] })
    }
  }
  async function spread(from, to) {
    for (const [type, d] of [["touchStart", from], ["touchMove", to], ["touchEnd", null]]) {
      await cdp.send("Input.dispatchTouchEvent", { type,
        touchPoints: d ? [{ x: 200 - d, y: 300, id: 0 }, { x: 200 + d, y: 300, id: 1 }] : [] })
    }
  }
  const slider = await page.frameLocator("iframe").locator("input").boundingBox()
  await swipe(110, 305, slider.y + slider.height / 2)
  await page.getByText("2/2").waitFor()
  await swipe(110, 305)
  await page.frameLocator("iframe").getByText("First answer").waitFor()
  await page.getByText("1/2").waitFor()
  await page.waitForFunction(() => document.querySelector("iframe").contentDocument.querySelector("img")?.naturalWidth === 7)
  assert.ok(assets.includes("/doc0/inline.svg"))
  assert.equal(await page.locator("#title").textContent(), "First view")
  const answer = page.frameLocator("iframe")
  // While OpenCode works, its progress is one swipe after the last answer.
  const at = async (position, open) => {
    await page.locator("#position").getByText(position, { exact: true }).waitFor()
    await waiting.waitFor({ state: open ? "visible" : "hidden" })
  }
  await progress("Checking results")
  await at("1/3", false)
  await swipe(305, 110)
  await answer.getByText("Background result").waitFor()
  await at("2/3", false)
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/android-followup.png` })
  await swipe(305, 110)
  await at("3/3", true)
  await waiting.getByText("Checking results").waitFor()
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/android-followup-progress.png` })
  const steps = ["Checking results", "One of them needs a closer look, so I am reading the log", "Running tests"]
  await progress(...steps)
  await waiting.getByText("Running tests").waitFor()
  assert.deepEqual(await page.locator("#waitingProgress p").allTextContents(), steps)
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/android-progress.png` })
  await swipe(305, 110)
  await at("3/3", true)
  await swipe(110, 305)
  await at("2/3", false)
  await answer.getByText("Background result").waitFor()
  await swipe(305, 110)
  await at("3/3", true)
  // Without a new answer the last one returns.
  await progress()
  await at("2/2", false)
  assert.equal(await page.locator("iframe").evaluate(f => f.inert), false)
  // A failure opens once, survives idle refreshes and supports both swipe directions.
  await failTurn("msg_failed", ["ses_a"])
  await at("3/3", true)
  await failed.waitFor()
  assert.ok(await page.isVisible("#talk"))
  assert.equal(await page.locator("iframe").evaluate(f => f.inert), true)
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/android-failed.png` })
  await swipe(110, 305)
  await at("2/3", false)
  const beforeIdle = await page.evaluate(() => window.calls.filter(op => op === "updates").length)
  await progress()
  await page.waitForFunction(n => window.calls.filter(op => op === "updates").length > n, beforeIdle)
  await at("2/3", false)
  assert.equal(await page.locator("#position.working").count(), 0)
  await swipe(305, 110)
  await at("3/3", true)
  await failed.waitFor()
  await progress("New request")
  await waiting.getByText("New request").waitFor()
  assert.ok(await failed.isHidden())
  await progress()
  await at("2/2", false)
  await swipe(110, 305)
  await answer.getByText("First answer").waitFor()
  await at("1/2", false)
  await answer.getByText("Details").tap()
  await answer.locator("#Größe:target").waitFor()
  await page.waitForFunction(() => document.querySelector("iframe").contentWindow.scrollY > 0)
  assert.equal(await answer.locator("#panel").isVisible(), false)
  await answer.getByText("Show panel").tap()
  await answer.locator("#panel:target").waitFor()
  assert.ok(assets.includes("/doc0/sub/detail.svg"))
  // A linked page has its own title and names the answer in place of the model.
  const origin = page.locator("#origin")
  assert.equal(await origin.textContent(), "from First view")
  assert.ok(await page.isHidden("#currentModel"))
  await answer.getByText("Statistics").tap()
  await answer.getByText("Save HTML").tap()
  assert.deepEqual(await page.evaluate(() => window.download), { index: 0, path: "stats.html" })
  await answer.getByText("Save PDF").tap()
  assert.deepEqual(await page.evaluate(() => window.download), { index: 0, path: "report.PDF" })
  assert.ok(!assets.includes("/pdf/viewer.js"))
  await answer.getByText("Read PDF").tap()
  const pdfPage = answer.locator('section[data-index="2"]')
  await pdfPage.locator(".textLayer span").first().waitFor()
  assert.equal(await page.locator("#title").textContent(), "report.PDF")
  assert.equal(await origin.textContent(), "from First view")
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/android-pdf.png` })
  assert.equal(await page.evaluate(() => document.querySelector("iframe").contentDocument), null)
  await pdfPage.locator("a").first().waitFor()
  assert.equal(await pdfPage.locator("a").count(), 2)
  assert.ok(Math.abs((await pdfPage.boundingBox()).y - (await page.locator("iframe").boundingBox()).y - 8) < 2)
  assert.ok(await answer.locator("canvas").count() < 7)
  await pdfPage.locator('a[title^="https"]').tap()
  await page.waitForFunction(() => window.visited === "https://example.org/pdf")
  await pdfPage.locator('a[title="Go to destination"]').tap()
  await answer.getByText("Sample text on page 16", { exact: true }).waitFor()
  await pdfPage.locator("canvas").waitFor({ state: "detached" })
  const viewer = page.frames().find(f => f.url().includes("/pdf/viewer.html"))
  const pdfMic = await page.locator("#talk").boundingBox()
  await spread(40, 80)
  await viewer.waitForFunction(() => document.querySelector('[data-index="15"] canvas')?.width >= 790)
  assert.deepEqual(await page.locator("#talk").boundingBox(), pdfMic)
  assert.equal(await page.evaluate(() => visualViewport.scale), 1)
  await page.tap("#attach")
  await region.tap()
  await sheet.locator(".region-tools").waitFor()
  await page.evaluate(() => window.dispatchEvent(new Event("settings-back")))
  await sheet.waitFor({ state: "hidden" })
  assert.ok(await viewer.evaluate(() => new DOMMatrix(document.body.style.transform).a > 1.5))
  await page.evaluate(() => window.dispatchEvent(new Event("settings-back")))
  await answer.getByText("Save HTML").waitFor()
  assert.equal(await page.locator("#title").textContent(), "stats")
  assert.equal(await page.locator("iframe").getAttribute("sandbox"), "allow-same-origin")
  assert.equal(await page.evaluate(() => window.settingsBackEnabled), true)
  await page.evaluate(() => window.dispatchEvent(new Event("settings-back")))
  await answer.getByText("Statistics").waitFor()
  await page.evaluate(() => window.dispatchEvent(new Event("settings-back")))
  await answer.getByText("First answer").waitFor()
  assert.equal(await page.locator("#title").textContent(), "First view")
  assert.ok(await origin.isHidden() && await page.isVisible("#currentModel"))
  await page.waitForFunction(() => !window.settingsBackEnabled)
  await page.getByText("1/2").waitFor()
  // Two fingers enlarge the answer around the point between them, but not the app.
  const zoomed = () => page.evaluate(() => {
    const { document: doc, scrollX } = document.querySelector("iframe").contentWindow
    return { scale: new DOMMatrix(doc.body.style.transform).a, x: scrollX, app: visualViewport.scale }
  })
  const button = await page.locator("#talk").boundingBox()
  await spread(40, 80)
  const enlarged = await zoomed()
  assert.ok(enlarged.scale > 1.5 && enlarged.x > 0, JSON.stringify(enlarged))
  assert.equal(enlarged.app, 1)
  assert.deepEqual(await page.locator("#talk").boundingBox(), button)
  await capture()
  assert.deepEqual(await zoomed(), enlarged)
  const bounds = await frame.boundingBox()
  assert.deepEqual(await page.evaluate(() => window.captureBounds),
    { top: bounds.y / 915, bottom: (bounds.y + bounds.height) / 915, left: 0, right: 1 })
  await capture()
  assert.equal(await page.textContent(".attachment-count"), "2")
  await page.tap("#attach")
  for (const name of ["region-1.png", "region-2.png"]) {
    await sheet.getByRole("button", { name: `Remove ${name}` }).tap()
  }
  await sheet.locator(".attachment-heading .dismiss").tap()
  // A swipe only moves the enlarged answer, even at its edge.
  const drag = async (from, to) => {
    const touch = (type, x) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: x ? [{ x, y: 300 }] : [] })
    await touch("touchStart", from)
    for (let i = 1; i <= 8; i++) {
      await touch("touchMove", from + (to - from) * i / 8)
      await page.waitForTimeout(16)
    }
    await touch("touchEnd")
    await page.waitForTimeout(400)
  }
  for (let i = 0; i < 3; i++) {
    await drag(305, 110)
    assert.equal(await page.textContent("#position"), "1/2")
    const moved = await zoomed()
    assert.ok(moved.x > enlarged.x && moved.scale === enlarged.scale, JSON.stringify(moved))
  }
  await spread(80, 20)
  assert.deepEqual(await zoomed(), { scale: 1, x: 0, app: 1 })
  for (const large of [true, false]) {
    for (let i = 0; i < 2; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 200, y: 500 }] })
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    }
    await page.waitForFunction(large => !!document.querySelector("iframe").contentDocument.body.style.transform === large, large)
  }
  await swipe(305, 110)
  await page.frameLocator("iframe").getByText("Background result").waitFor()
  const mic = await page.locator("#talk").boundingBox()
  assert.ok(below(mic, counter))
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{x: mic.x + 32, y: mic.y + 32}] })
  for (let i = 1; i <= 16; i++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{
      x: mic.x + 32 - i * 19, y: mic.y + 32 - i * 24,
    }] })
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  await page.waitForFunction(() => window.calls.includes("cancel"))
  assert.ok((await page.locator("#talk").boundingBox()).x < page.viewportSize().width / 4)
  assert.deepEqual(await page.locator("#position").boundingBox(), counter)
  // Questions rise over the answer with their own microphone on the right.
  const question = page.locator("#question")
  const shown = question.locator(".question-field:not(.away)")
  const shot = async name => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/android-${name}.png` }) }
  const choice = (name, exact = true) => question.getByRole("button", { name, exact })
  const ask = value => page.evaluate(question => {
    window.busy = !!question
    window.asked = question
    window.dispatchEvent(new Event("voice-refresh"))
  }, value)
  const fields = [{ key: "q0", title: "Release", text: "How should I publish the fix?", multiple: false, options: [
    { value: "Release v0.4.2 (Recommended)", text: "Leaves the existing tag untouched." }, { value: "Local fix only", text: "" },
  ] }]
  await ask({ id: "frm_a", fields })
  await shown.getByText("How should I publish the fix?").waitFor()
  assert.equal(await page.locator("footer").textContent(), "")
  assert.ok(onScreen(await question.locator(".question-dialog").boundingBox()))
  assert.ok((await choice("Answer by voice").boundingBox()).x > page.viewportSize().width / 2)
  assert.equal(await page.locator("#talk").isVisible(), false)
  assert.ok(await page.locator("#stop").isVisible())
  await shot("single")
  await choice("Show page").tap()
  await page.locator("#talk").waitFor()
  const bar = await question.boundingBox()
  assert.ok(onScreen(bar))
  await page.waitForFunction(top => document.querySelector("#talk").getBoundingClientRect().bottom < top, bar.y)
  await page.frameLocator("iframe").getByText("Background result").waitFor()
  await shot("collapsed")
  await question.locator(".question-chip").tap()
  await choice(/v0.4.2/, false).tap()
  await question.waitFor({ state: "hidden" })
  const answered = () => page.evaluate(() => {
    const { id, answer, voice } = window.answered
    return { id, answer, voice }
  })
  assert.deepEqual(await answered(), { id: "frm_a", answer: { q0: "Release v0.4.2 (Recommended)" }, voice: [] })
  // Each recording answers one part. The native app keeps it until everything is sent.
  const parts = [...fields, { ...fields[0], key: "q1", text: "What belongs in the commit?", multiple: true }, { ...fields[0], key: "q2", text: "Push it right away?" }]
  await ask({ id: "frm_b", fields: parts })
  await shown.getByText("How should I publish the fix?").waitFor()
  // Neither a normal upload nor a late acknowledgement of a previous reply closes this dialog.
  await page.evaluate(() => {
    window.emit("delivered")
    window.emit("delivered", null, undefined, "frm_a")
  })
  assert.ok(await question.isVisible())
  await choice("Local fix only").tap()
  await shown.getByText("What belongs in the commit?").waitFor()
  await shot("multiple")
  await page.evaluate(() => { window.hold = true })
  const { x, y, width, height } = await choice("Answer by voice").boundingBox()
  await page.mouse.move(x + width / 2, y + height / 2)
  await page.mouse.down()
  await question.getByText("Answers this question").waitFor()
  await shot("recording")
  await page.mouse.up()
  await shown.getByText("Push it right away?").waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent.draft), { id: "frm_b", key: "q1" })
  // Only the bin discards the recording. The finger can leave it again.
  const count = name => page.evaluate(name => calls.filter(c => c === name).length, name)
  const center = async selector => {
    const box = await page.locator(selector).boundingBox()
    return [box.x + box.width / 2, box.y + box.height / 2]
  }
  const cancels = await count("cancel"), sends = await count("send")
  await page.mouse.move(x + width / 2, y + height / 2)
  await page.mouse.down()
  await question.getByText("Answers this question").waitFor()
  await page.mouse.move(...await center("#discard"))
  await question.getByText("Release to discard").waitFor()
  await page.waitForTimeout(400)
  await shot("question-discard")
  await page.mouse.move(150, 300)
  await question.getByText("Answers this question").waitFor()
  assert.equal(await count("cancel"), cancels)
  await page.mouse.move(...await center("#discard"))
  await page.mouse.up()
  await page.waitForFunction(n => calls.filter(c => c === "cancel").length > n, cancels)
  // Without a finger on it, the locked recording goes on until a button is pressed.
  await page.mouse.move(x + width / 2, y + height / 2)
  await page.mouse.down()
  await question.getByText("Answers this question").waitFor()
  await page.mouse.move(...await center("#lock"))
  await question.getByText("Release to lock").waitFor()
  await page.mouse.up()
  await question.getByText("Recording 0:01").waitFor()
  await shot("question-locked")
  assert.equal(await count("send"), sends)
  await page.locator("#discard").tap()
  await page.locator("#discard").waitFor({ state: "hidden" })
  assert.equal(await count("cancel"), cancels + 2)
  assert.equal(await count("send"), sends)
  // Keep the attachment local until Send all, even if a part is recorded again.
  await page.tap("#attach")
  await sheet.locator(".clipboard").tap()
  await sheet.locator(".attachment-heading .dismiss").tap()
  // Replacing a spoken answer with an option discards only this part.
  await choice("Answer by voice").click({ delay: 250 })
  await question.getByText("Answered by voice").waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent.files), [])
  await page.evaluate(() => { window.hold = false })
  await choice("Local fix only").tap()
  assert.deepEqual(await page.evaluate(() => window.discardedTake), { id: "frm_b", key: "q2" })
  assert.equal(await count("send"), sends + 1)
  await shot("last")
  // Only the files submitted with this reply should disappear on acknowledgement.
  await page.evaluate(() => { window.answering = new Promise(resolve => { window.finishAnswer = resolve }) })
  await choice("Send all").tap()
  assert.deepEqual(await page.evaluate(() => window.answered.files.map(f => f.name)), ["clipboard.png"])
  await page.tap("#attach")
  await sheet.locator(".clipboard").tap()
  await page.evaluate(() => { window.photo = new Promise(resolve => { window.finishPhoto = resolve }) })
  await sheet.locator(".camera").tap()
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("attachments-sent", { detail: window.answered.files[0].localId }))
    finishAnswer()
    window.answering = undefined
  })
  await question.waitFor({ state: "hidden" })
  // The new photo fits only once the acknowledged clipboard entry is excluded.
  await page.evaluate(() => finishPhoto({ name: "next.jpg", data: "YWJj", size: 64 * 1024 * 1024 - 3 }))
  await sheet.getByText("next.jpg").waitFor()
  assert.equal(await sheet.locator("li").count(), 2)
  await sheet.locator(".attachment-heading .dismiss").tap()
  assert.deepEqual(await answered(), { id: "frm_b", answer: { q0: "Local fix only", q2: "Local fix only" }, voice: ["q1"] })
  // Sending the parts of an answer does not block other conversations.
  await ask({ id: "frm_slow", fields })
  await page.evaluate(() => { window.answering = new Promise((_, reject) => { window.failAnswer = () => reject("No connection") }) })
  await choice("Local fix only").tap()
  await page.waitForFunction(() => window.answered.id === "frm_slow")
  assert.ok(await page.locator("#switcher").isEnabled())
  assert.ok(await question.locator(".question-dialog").evaluate(d => d.inert))
  await page.evaluate(() => { failAnswer(); window.answering = undefined })
  await question.getByText("No connection").waitFor()
  // A new question must not accept a tap that cannot be sent yet.
  await page.evaluate(() => { window.answering = new Promise(resolve => { window.finishAnswer = resolve }) })
  await choice("Local fix only").tap()
  await ask({ id: "frm_next", fields: [{ ...fields[0], text: "Next question?" }] })
  await shown.getByText("Next question?").waitFor()
  assert.ok(await question.locator(".question-dialog").evaluate(d => d.inert))
  await page.evaluate(() => { finishAnswer(); window.answering = undefined })
  await choice("Local fix only").tap()
  await question.waitFor({ state: "hidden" })
  assert.equal((await answered()).id, "frm_next")
  // A single question is settled by the recording itself.
  await ask({ id: "frm_c", fields })
  await choice("Answer by voice").click({ delay: 250 })
  await question.waitFor({ state: "hidden" })
  assert.deepEqual(await page.evaluate(() => window.sent.draft), { id: "frm_c", key: "q0" })
  // A read that still contains the question must not bring it back.
  const reads = await page.evaluate(() => {
    window.emit("delivered", null, undefined, "frm_a")
    window.dispatchEvent(new Event("voice-refresh"))
    return calls.filter(c => c === "updates").length
  })
  await page.waitForFunction(n => calls.filter(c => c === "updates").length > n, reads)
  // The app checks a working conversation again, even without another event.
  await page.evaluate(() => window.dispatchEvent(new Event("voice-refresh")))
  await page.waitForFunction(n => calls.filter(c => c === "updates").length > n + 1, reads)
  assert.equal(await question.isVisible(), false)
  await page.evaluate(() => { window.asked = undefined })
  await page.evaluate(() => {
    window.busy = false
    window.dispatchEvent(new Event("voice-refresh"))
  })
  await page.locator("#stop").waitFor({ state: "hidden" })
  assert.deepEqual(await page.locator("#position").boundingBox(), counter)
  // The line below the title bar fills up and takes no space.
  const upload = page.locator("#upload"), note = page.locator("#uploadNote")
  const later = page.evaluate.bind(page)
  await later(() => { window.manual = true })
  await page.click("#talk", { delay: 250 })
  const line = page.getByRole("progressbar", { name: "Sending recording" })
  await line.waitFor()
  assert.ok(await page.locator("#stop").isVisible())
  assert.equal(await upload.isVisible(), false)
  await later(() => emit("changed", { ...recording, progress: .4, waiting: 1 }))
  assert.equal(await line.getAttribute("aria-valuenow"), "40")
  await page.waitForFunction(() => Math.abs(parseFloat(getComputedStyle(document.querySelector(".progress"), "::after").width) / innerWidth - .4) < .1)
  await shot("upload")
  // Another recording can follow while this one is still on its way.
  assert.ok(await page.locator("#talk").isEnabled())
  await later(() => emit("failed", { ...recording, progress: .4, error: "No connection" }))
  await note.getByText("Not sent · No connection").waitFor()
  assert.equal(await page.locator("#stop").isVisible(), false)
  await shot("upload-failed")
  // A small phone with a long title and more to say still shows everything.
  const viewport = page.viewportSize()
  await page.setViewportSize({ width: 360, height: 740 })
  const short = await page.locator("#title").textContent()
  await later(() => {
    document.querySelector("#title").textContent = "Refactor the upload queue for long recordings"
    emit("failed", { ...recording, progress: .4, waiting: 2, error: "OpenCode error 500" })
  })
  await note.getByText("3 not sent · OpenCode error 500").waitFor()
  assert.ok(await note.evaluate(n => n.scrollWidth <= n.clientWidth))
  const [titleBar, noteBar, stageBox] = await Promise.all(["#conversation header", "#uploadBar", "#stage"].map(s => page.locator(s).boundingBox()))
  assert.ok(below(titleBar, noteBar) && below(noteBar, stageBox))
  await shot("upload-failed-narrow")
  // A question opens below the row, so both can be answered.
  await ask({ id: "frm_unsent", fields })
  await question.locator(".question-dialog").waitFor()
  assert.ok(below(noteBar, await question.boundingBox()))
  await upload.getByRole("button", { name: "Send" }).click({ trial: true })
  await shot("upload-failed-question")
  await ask(undefined)
  await question.waitFor({ state: "hidden" })
  await later(title => {
    document.querySelector("#title").textContent = title
    emit("failed", { ...recording, progress: .4, error: "No connection" })
  }, short)
  await page.setViewportSize(viewport)
  await page.tap("#switcher")
  const kept = page.locator(".session-row.active")
  await kept.getByText("Recording not sent").waitFor()
  await kept.locator(".close-session").tap()
  await kept.getByText("Close again to discard the recording").waitFor()
  await page.tap("#close")
  await upload.getByRole("button", { name: "Send" }).tap()
  await line.waitFor()
  assert.equal(await upload.isVisible(), false)
  // The list shows uploads of every conversation and follows them.
  await page.tap("#switcher")
  await kept.getByText("Sending recording").waitFor()
  await later(() => emit("changed", { ...recording, progress: .6 }))
  assert.equal(await kept.locator(".open-session").evaluate(r => r.style.getPropertyValue("--sent")), "0.6")
  await later(() => {
    window.remote = (event, upload = null) => window.dispatchEvent(new CustomEvent("voice-upload", { detail: { event, session: "ses_remote", upload } }))
    remote("created", recording)
    remote("changed", { ...recording, progress: .3 })
  })
  const remoteRow = page.locator(".session-row").filter({ hasText: "Sending recording" }).and(page.locator(":not(.active)"))
  await remoteRow.waitFor()
  await shot("sessions")
  assert.equal(await remoteRow.locator(".open-session").evaluate(r => r.style.getPropertyValue("--sent")), "0.3")
  await later(() => remote("failed", { ...recording, progress: .3, error: "No connection" }))
  const stuck = page.locator(".session-row:not(.active)").filter({ hasText: "Recording not sent" })
  await stuck.waitFor()
  await page.locator("#switcher.unsent").waitFor()
  await shot("sessions-failed")
  await stuck.locator(".close-session").tap()
  await page.locator(".session-row:not(.active)").getByText("Close again to discard the recording").waitFor()
  await page.locator(".session-row:not(.active) .close-session").tap()
  await page.locator(".session-row:not(.active)").waitFor({ state: "detached" })
  assert.deepEqual(await later(() => window.discarded), { session: "ses_remote" })
  await page.locator("#switcher:not(.unsent)").waitFor()
  // A conversation closed during its upload does not come back with the next progress.
  await later(() => { remote("changed", recording); remote("delivered") })
  assert.equal(await page.locator(".session-row:not(.active)").count(), 0)
  await page.tap("#close")
  // The spinner is enough to show that the agent is working.
  assert.equal(await later(() => {
    emit("changed", { ...recording, progress: 1 })
    emit("delivered")
    return document.querySelector("footer").textContent
  }), "")
  await line.waitFor({ state: "detached" })
  // The first recording after an answer opens its progress. Whoever turns back
  // can comment on the answer without leaving it again.
  await at("3/3", true)
  await swipe(110, 305)
  await at("2/3", false)
  await later(() => emit("delivered"))
  await at("2/3", false)
  // While the agent works, only the spinner next to the title moves.
  const moving = (selector, pseudo) => page.locator(selector).evaluate((e, pseudo) => getComputedStyle(e, pseudo).animationName, pseudo)
  assert.equal(await moving("#switcher[aria-busy=true]", "::before"), "processing")
  assert.equal(await moving(".progress", "::after"), "none")
  assert.equal(await waiting.isVisible(), false)
  await shot("working")
  // A status read started before recording completes while the microphone is live.
  await later(() => {
    window.responses.push(new Promise(resolve => {
      window.finishRead = () => resolve({ busy: false, lastAnswerId: "msg_old",
        pages: [], resume: [], upload: null })
    }))
    window.dispatchEvent(new Event("voice-refresh"))
  })
  await page.waitForFunction(() => !window.responses.length)
  const beforeInterruption = await count("updates")
  // Leaving the app keeps the recording and asks before sending it.
  await page.hover("#talk")
  await page.mouse.down()
  await page.locator("#talk.live").waitFor()
  await later(() => finishRead())
  await later(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true })
    document.dispatchEvent(new Event("visibilitychange"))
  })
  await note.getByText("Not sent · Interrupted").waitFor()
  await page.mouse.up()
  assert.equal(await later(() => window.sent.keep), true)
  await later(() => {
    delete document.hidden
    document.dispatchEvent(new Event("visibilitychange"))
  })
  await page.waitForFunction(n => calls.filter(c => c === "updates").length > n, beforeInterruption)
  assert.equal(await note.textContent(), "Not sent · Interrupted")
  await upload.getByRole("button", { name: "Discard" }).tap()
  await note.getByText("Press again to discard").waitFor()
  await shot("upload-discard")
  await upload.getByRole("button", { name: "Discard" }).tap()
  await upload.waitFor({ state: "hidden" })
  await later(() => { window.manual = false })
  await page.waitForTimeout(5100)
  await later(() => { window.dispatchEvent(new Event("voice-refresh")) })
  await page.locator("#stop").waitFor({ state: "hidden" })
  await page.evaluate(() => { window.silent = true })
  await page.click("#talk", { delay: 250 })
  await page.getByText("Too short or quiet · Nothing sent").waitFor()
  await page.frameLocator("iframe").getByText("Background result").waitFor()
  await page.getByText("2/2").waitFor()
  assert.equal(await page.locator("#stop").isVisible(), false)
  // A finger that wanders while speaking neither moves the button nor ends the recording.
  const footer = page.locator("footer")
  const touch = (type, ...point) => cdp.send("Input.dispatchTouchEvent",
    { type, touchPoints: point.length ? [{ x: point[0], y: point[1] }] : [] })
  const press = async () => {
    await touch("touchStart", ...await center("#talk"))
    await page.locator("#talk.live").waitFor()
    await page.waitForTimeout(400)
  }
  const home = await center("#talk")
  const before = { cancel: await count("cancel"), send: await count("send"), haptic: await count("haptic") }
  await press()
  await shot("hold")
  await touch("touchMove", home[0] + 70, home[1] - 70)
  assert.ok(await page.locator("#talk.live").isVisible())
  await touch("touchEnd")
  await page.waitForFunction(n => calls.filter(c => c === "send").length > n, before.send)
  assert.equal(await count("cancel"), before.cancel)
  assert.deepEqual(await center("#talk"), home)
  await page.locator("#talk:enabled").waitFor()
  await press()
  await touch("touchMove", ...await center("#lock"))
  await footer.getByText("Release to lock").waitFor()
  await page.waitForTimeout(200)
  await shot("hold-lock")
  await touch("touchMove", ...await center("#discard"))
  await footer.getByText("Release to discard").waitFor()
  await page.waitForTimeout(200)
  await shot("hold-discard")
  await touch("touchMove", ...await center("#lock"))
  await touch("touchEnd")
  await footer.getByText("Recording 0:01").waitFor()
  await shot("locked")
  assert.equal(await count("haptic"), before.haptic + 3)
  assert.equal(await count("send"), before.send + 1)
  // The answer can still be read meanwhile, but nothing else may take over.
  assert.ok(await page.locator("#switcher").isDisabled())
  await page.getByRole("button", { name: "Send recording" }).tap()
  await page.waitForFunction(n => calls.filter(c => c === "send").length === n + 2, before.send)
  await page.getByRole("button", { name: "Hold to talk" }).waitFor()
  // Leaving the app ends a locked recording, too.
  await press()
  await touch("touchMove", ...await center("#lock"))
  await touch("touchEnd")
  await footer.getByText("Recording 0:01").waitFor()
  await later(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true })
    document.dispatchEvent(new Event("visibilitychange"))
  })
  await page.waitForFunction(n => calls.filter(c => c === "send").length === n + 3, before.send)
  assert.equal(await later(() => window.sent.keep), true)
  await later(() => {
    delete document.hidden
    document.dispatchEvent(new Event("visibilitychange"))
  })
  // The targets fit on the screen and stay clear of the hint wherever the button is.
  const resize = async width => {
    await page.setViewportSize({ width, height: 915 })
    // The button follows the new size a frame later.
    await page.waitForTimeout(100)
  }
  for (const width of [412, 360]) {
    await resize(width)
    for (const [dx, dy] of [[0, 0], [.5, 0], [1, 0], [1, .1], [1, .2], [0, .5], [0, 1], [.5, 1], [1, 1]]) {
      const from = await center("#talk")
      const area = await page.locator("#overlay").boundingBox()
      await touch("touchStart", ...from)
      const to = [area.x + 33 + dx * (area.width - 66), area.y + 33 + dy * (area.height - 66)]
      await touch("touchMove", from[0], from[1] + (from[1] > 450 ? -60 : 60))
      await touch("touchMove", ...to)
      await touch("touchEnd")
      await page.locator("#talk:enabled").waitFor()
      const [cx, cy] = await center("#talk")
      assert.ok(Math.hypot(cx - to[0], cy - to[1]) < 20, `${dx} ${dy}`)
      await press()
      await touch("touchMove", ...await center("#discard"))
      await page.waitForTimeout(200)
      const boxes = await Promise.all(["footer", "#discard", "#lock", "#talk"].map(s => page.locator(s).boundingBox()))
      await shot(`dock-${width}-${dx}-${dy}`)
      for (const [i, a] of boxes.entries()) {
        assert.ok(onScreen(a), `${width} ${dx} ${dy} ${i}`)
        for (const b of boxes.slice(i + 1)) assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x
          || a.y + a.height <= b.y || b.y + b.height <= a.y, `${width} ${dx} ${dy} ${JSON.stringify([a, b])}`)
      }
      await touch("touchEnd")
      await page.locator("#talk:enabled").waitFor()
    }
  }
  await resize(412)
  // Later checks expect the button on the left.
  const last = await center("#talk")
  await touch("touchStart", ...last)
  for (const x of [last[0] - 60, 200, 30]) await touch("touchMove", x, 500)
  await touch("touchEnd")
  await page.locator("#talk:enabled").waitFor()
  await page.tap("#switcher")
  await page.tap("#new")
  // The first recording takes the chosen model along and replaces the list.
  assert.deepEqual(await offers(), ["voice/b#max", "openai/demo3", "voice/a#high *", "voice/c"])
  await radio(start, "voice/b#max").tap()
  await later(() => { window.silent = false; window.manual = true })
  await page.click("#talk", { delay: 250 })
  await start.waitFor({ state: "hidden" })
  assert.equal(await later(() => window.sent.model), "voice/b#max")
  assert.equal(await waiting.isVisible(), false)
  await later(() => { emit("created"); return emit("delivered") })
  assert.equal(await subtitle.textContent(), "B · max")
  await waiting.waitFor()
  await ask({ id: "frm_first", fields })
  await question.waitFor()
  await waiting.waitFor({ state: "hidden" })
  await ask(null)
  await later(() => { window.manual = false; window.recent = ["openai/demo3"] })
  await page.locator("#switcher:enabled").tap()
  await page.tap("#new")
  await start.waitFor()
  await page.waitForFunction(() => document.querySelectorAll("#start input").length === 2)
  assert.deepEqual(await offers(), ["voice/a#high *", "openai/demo3"])
  // Every new conversation asks again, but the list stays as it is once the user has chosen.
  const asks = () => count("recentModels")
  const loads = await asks()
  await later(() => {
    window.recent = ["voice/c"]
    window.recentDelay = new Promise(resolve => { window.answerRecent = resolve })
  })
  await page.tap("#switcher")
  assert.equal(await asks(), loads)
  await page.tap("#new")
  await page.waitForFunction(n => calls.filter(c => c === "recentModels").length === n + 1, loads)
  await page.locator("#switcher:enabled").waitFor()
  await radio(start, "openai/demo3").tap()
  await later(() => { answerRecent(); window.recentDelay = undefined })
  await page.waitForTimeout(50)
  assert.deepEqual(await offers(), ["voice/a#high", "openai/demo3 *"])
  await page.tap("#switcher")
  await page.tap("#new")
  await radio(start, "voice/c").waitFor()
  assert.deepEqual(await offers(), ["voice/a#high *", "voice/c"])
  await page.tap("#switcher")
  await page.getByRole("button", { name: "Voice dashboard", exact: true }).tap()
  await page.frameLocator("iframe").getByText("Session restored").waitFor()
  assert.equal(await subtitle.textContent(), "Example 0")
  const opening = page.locator("#opening")
  const splash = opening.locator(".splash")
  assert.equal(await splash.evaluate(e => getComputedStyle(e).opacity), "0")
  await page.evaluate(() => {
    window.resumeDelay = new Promise(resolve => { window.finishResume = resolve })
    window.responses.push({ busy: false, lastAnswerId: "msg_old", pages: [], resume: ["ses_b", "ses_c", "ses_d", "ses_e"] })
    window.dispatchEvent(new Event("voice-refresh"))
  })
  await page.locator("#conversation[inert]").waitFor()
  assert.equal(await page.locator("footer").evaluate(e => getComputedStyle(e).opacity), "0")
  assert.match(await moving("#opening", "::after"), /sweep/)
  assert.equal(await splash.evaluate(e => getComputedStyle(e).opacity), "0")
  await shot("opening-line")
  await page.waitForFunction(() => getComputedStyle(document.querySelector("#opening .splash")).opacity === "1")
  assert.equal(await page.locator("#elapsed").isVisible(), false)
  await shot("opening-logo")
  await page.emulateMedia({ reducedMotion: "reduce" })
  assert.equal(await moving("#opening", "::after"), "none")
  assert.equal(await moving("#opening svg"), "none")
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await page.evaluate(() => window.finishResume())
  await page.getByText("Other", { exact: true }).waitFor()
  await page.waitForFunction(() => getComputedStyle(document.querySelector("#opening")).opacity === "0")
  assert.equal(await page.locator("#conversation").evaluate(e => e.inert), false)
  assert.deepEqual(await page.evaluate(() => window.resumed), {id: "ses_b"})
  // One request follows the others too. Only conversations with news come back.
  const others = ids => page.waitForFunction(ids => window.asking && window.followed.toSorted().join() === ids.join(), ids)
  await others(["ses_a", "ses_c", "ses_d", "ses_e"])
  await page.tap("#switcher")
  for (const id of ["ses_d", "ses_e"]) await page.getByRole("button", { name: `Close conversation: ${id}` }).tap()
  const third = page.locator(".session-row").filter({hasText: "Third"})
  await third.getByText("Low").waitFor()
  assert.ok(await third.locator(".edit-session").isEnabled())
  await third.locator("[aria-busy=true]").waitFor()
  assert.doesNotMatch(await page.locator("#sessions").innerText(), /Conversation \d|Voxpane voice question/)
  await page.evaluate(() => {
    window.background.ses_c = { title: "Renamed", model: "voice/b#max" }
    window.dispatchEvent(new Event("voice-refresh"))
  })
  const renamed = page.locator(".session-row").filter({hasText: "Renamed"})
  await renamed.getByText("Max").waitFor()
  assert.equal(await page.locator("#switcher.unread").count(), 0)
  await page.evaluate(() => {
    window.background.ses_c.lastAnswerId = "msg_new"
    window.dispatchEvent(new Event("voice-refresh"))
  })
  await renamed.locator(".unread[aria-busy=false]").waitFor()
  await page.locator("#switcher.unread").waitFor()
  const active = page.locator(".session-row.active")
  await active.locator(".edit-session").tap()
  await primary(picker).tap()
  await checkLayout(picker)
  await radio(picker,"openai/demo0").tap()
  await page.tap("#backModels")
  await listener(picker).tap()
  await page.locator("#detailTitle").getByText("For all conversations on this connection").waitFor()
  assert.equal(await picker.locator(".groupTitle").count(), 0)
  assert.equal(await picker.locator("label[data-provider]").count(), 3)
  await radio(picker,"voice/b").tap()
  await radio(picker,"low").tap()
  await page.tap("#backModels")
  assert.equal(saved.listeningModel, "voice/b#low")
  await listener(picker).getByText("Low").waitFor()
  await primary(picker).tap()
  await page.fill("#sessionSearch", "voice")
  assert.equal(await picker.locator("label[data-provider]:visible").count(), 3)
  await page.fill("#sessionSearch", "")
  await radio(picker,"voice/c").tap()
  assert.equal(await picker.getByRole("radiogroup", { name: "Reasoning" }).isVisible(), false)
  await radio(picker,"voice/a").tap()
  await page.locator("#backModels:enabled").waitFor()
  await page.evaluate(() => { window.rejectSave = true })
  await radio(picker,"voice/b").tap()
  await page.getByText("Error: Server unavailable").waitFor()
  assert.ok(await radio(picker,"voice/a").isChecked())
  assert.equal(await subtitle.textContent(), "A")
  await page.evaluate(() => { window.rejectSave = false })
  await radio(picker,"voice/b").tap()
  await radio(picker,"max").tap()
  await radio(picker,"voice/c").tap()
  await radio(picker,"voice/b").tap()
  assert.ok(await radio(picker,"max").isChecked())
  await page.tap("#backModels")
  assert.equal(await listener(picker).isVisible(), false)
  await page.tap("#backModels")
  await active.getByText("Max").waitFor()
  assert.equal(await subtitle.textContent(), "B · max")
  assert.deepEqual(await page.evaluate(() => window.lastChange), {id: "ses_b", model: "voice/b#max"})
  const other = page.locator(".session-row").filter({hasText: "Back again"})
  await other.locator(".edit-session").tap()
  await primary(picker).tap()
  await radio(picker,"voice/a").tap()
  await radio(picker,"high").tap()
  await page.locator("#backModels:enabled").waitFor()
  await page.evaluate(() => window.dispatchEvent(new Event("settings-back")))
  await primary(picker).waitFor()
  await page.tap("#backModels")
  await other.getByText("High").waitFor()
  assert.equal(await page.evaluate(() => window.settingsBackEnabled), true)
  await other.locator(".edit-session").tap()
  await page.tap("#doneModels")
  await page.locator("#menu").waitFor({state:"hidden"})
  await page.tap("#switcher")
  assert.deepEqual(await page.evaluate(() => window.lastChange), {id: "ses_a", model: "voice/a#high"})
  assert.equal(await subtitle.textContent(), "B · max")
  assert.ok(await radio(defaults,"high").isChecked())
  assert.equal(await page.evaluate(() => calls.filter(c => c === "saveModel").length), 1)
  await page.getByRole("button", { name: "Close conversation: Renamed" }).tap()
  assert.equal(await page.locator("#switcher.unread").count(), 0)
  await page.evaluate(() => {
    window.background.ses_a = { title: "Back again", lastAnswerId: "msg_background", model: "voice/a#high" }
    window.dispatchEvent(new Event("voice-refresh"))
  })
  await other.locator(".unread").waitFor()
  await page.getByRole("button", { name: "Close conversation: Other" }).tap()
  await page.locator("#title").getByText("Back again", { exact: true }).waitFor()
  assert.equal(await page.locator("#switcher.unread").count(), 0)
  assert.equal(await subtitle.textContent(), "A · high")
  await page.tap("#switcher")
  await page.getByRole("button", { name: "Close conversation: Back again" }).tap()
  await idle()
  await page.tap("#switcher")
  assert.equal(await page.locator("#sessions button").count(), 0)
  await page.tap("#close")
  assert.deepEqual(await page.evaluate(() => window.calls.filter(c => ["send", "stop"].includes(c))),
    ["send", "send", "stop", "send", "send", "send", "send", "send", "send", "send", "send", "send", "send"])
  assert.equal(saved.model, "voice/a#high")
  assert.equal(saved.dock.x, 0)
  assert.equal(saved.quality, "low")
  assert.equal(await page.evaluate(() => window.sent.quality), "low")
  assert.deepEqual(saved.open, [])
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await idle()
  assert.ok(await radio(defaults,"high").isChecked())
  assert.ok(await radio(quality, "low").isChecked())
  assert.equal(await subtitle.textContent(), "A · high")
  await page.waitForFunction(() => document.getElementById("talk").getBoundingClientRect().left < innerWidth / 4)
  await page.evaluate(() => { window.silent = true })
  // Tapping the microphone twice records twice. Only the paperclip opens attachments.
  await page.dblclick("#talk")
  await page.getByText("Too short or quiet · Nothing sent").waitFor()
  assert.equal(await page.locator("#stop").isVisible(), false)
  assert.equal(await page.evaluate(() => calls.includes("updates")), false)
  assert.equal(await sheet.isVisible(), false)
  saved.open = ["ses_offline", "ses_a"]
  await page.reload()
  await page.getByText(/Could not open conversation.*Server unavailable/).waitFor()
  assert.deepEqual(saved.open, ["ses_offline", "ses_a"])
  assert.equal(await page.evaluate(() => calls.includes("saveSessions")), false)
  saved.open = ["ses_deleted", "ses_a", "ses_c", "ses_unavailable"]
  await page.reload()
  await page.waitForFunction(() => window.resumed?.id === "ses_a")
  assert.deepEqual(saved.open, ["ses_a", "ses_c", "ses_unavailable"])
  await page.tap("#switcher")
  assert.equal(await page.locator("#sessions .open-session").count(), 3)
  assert.equal(await page.evaluate(() => calls.includes("send")), false)
  // In the background nothing asks for news. Returning continues with one request.
  const hide = hidden => page.evaluate(hidden => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden })
    document.dispatchEvent(new Event("visibilitychange"))
  }, hidden)
  await others(["ses_c", "ses_unavailable"])
  await hide(true)
  await page.waitForFunction(() => !window.asking)
  const hiddenReads = await count("updates")
  await page.evaluate(() => window.dispatchEvent(new Event("voice-refresh")))
  await page.waitForTimeout(200)
  assert.equal(await count("updates"), hiddenReads)
  await hide(false)
  await others(["ses_c", "ses_unavailable"])
  // Closing one stops following it with the next request.
  await page.getByRole("button", { name: "Close conversation: ses_unavailable" }).tap()
  await page.evaluate(() => window.dispatchEvent(new Event("voice-refresh")))
  await others(["ses_c"])
  // A conversation that only opened another one closes, whether its command arrives live or was missed.
  await page.addInitScript(() => { window.busy = false })
  const helper = async () => {
    saved.open = ["ses_helper", "ses_a"]
    await page.reload()
    await opened("ses_helper")
  }
  const command = (resume, extra = {}) => page.evaluate(update => {
    window.responses.push({ busy: false, lastAnswerId: "msg_new", pages: [], ...update })
    window.dispatchEvent(new Event("voice-refresh"))
  }, { resume, ...extra })
  const opened = id => page.waitForFunction(id => window.resumed?.id === id, id)
  const list = ids => page.waitForFunction(async ids => JSON.stringify((await window.preferences("")).open) === JSON.stringify(ids), ids)
  await helper()
  await shot("missed-command")
  await page.frameLocator("iframe").getByText("Open session").tap()
  await opened("ses_b")
  await list(["ses_b", "ses_a"])
  await page.addInitScript(() => { window.unanswered = true })
  // Even before the first page, minimize the question to send a separate message.
  await helper()
  await idle()
  await ask({ id: "frm_bare", fields: parts })
  await choice("Minimize question").tap()
  await page.click("#talk", { delay: 250 })
  await page.waitForFunction(() => window.sent && !window.outbox && calls.includes("updates"))
  assert.equal(await page.evaluate(() => window.sent.draft), null)
  await question.locator(".question-chip").tap()
  await shown.getByText("How should I publish the fix?").waitFor()
  const live = async (resume, extra) => {
    await helper()
    await idle()
    await command(resume, extra)
  }
  // A single PDF link is the answer itself. Swipe back to the previous
  // answer without an intermediate HTML page or an Android Back entry.
  await live([], { pages: [
    { html: "Before PDF" },
    { title: "Report", html: ' <a href="./report.PDF#page=3"><strong>Open</strong></a> ' },
  ] })
  await pdfPage.locator(".textLayer span").first().waitFor()
  assert.equal(await page.textContent("#title"), "report.PDF")
  assert.equal(await page.textContent("#position"), "2/2")
  assert.ok(await page.evaluate(() => !window.settingsBackEnabled))
  await swipe(110, 305)
  await answer.getByText("Before PDF").waitFor()
  assert.equal(await page.textContent("#position"), "1/2")
  await live(["ses_b"])
  await opened("ses_b")
  await list(["ses_b", "ses_a"])
  // Visible text, background work or a question keeps it open.
  for (const extra of [{ pages: [{ html: "Text" }] }, { busy: true }, { question: { id: "frm_a", fields: [] } }]) {
    await live(["ses_b"], extra)
    await opened("ses_b")
    await list(["ses_b", "ses_helper", "ses_a"])
  }
  // A failed command stays on offer after the next update. Deleted conversations are skipped.
  await live(["ses_deleted", "ses_offline"])
  await page.getByText(/Could not open conversation.*Server unavailable/).waitFor()
  assert.equal(await page.locator("#conversation").evaluate(e => e.inert), false)
  assert.equal(await page.locator("footer").evaluate(e => getComputedStyle(e).opacity), "1")
  await page.evaluate(() => window.dispatchEvent(new Event("voice-refresh")))
  await page.waitForTimeout(300)
  await page.getByText(/Could not open conversation.*Server unavailable/).waitFor()
  await page.evaluate(() => { window.online = true })
  await page.locator("#retry").tap()
  await opened("ses_offline")
  await list(["ses_offline", "ses_a"])
  saved.open = []
  saved.model = "unavailable"
  // Without the latest models, the default remains.
  await page.addInitScript(() => { window.recentError = true })
  await page.reload()
  await idle()
  await start.waitFor()
  assert.deepEqual(await offers(), ["voice/a *"])
  assert.ok(await radio(defaults,"voice/a").isChecked())
  await settings.tap()
  await primary(defaults).tap()
  await radio(defaults,"openai/demo0").tap()
  await page.tap("#backDefaults")
  await listener(defaults).tap()
  await page.getByText("Devbox · All conversations").waitFor()
  assert.equal(await defaults.locator("label[data-provider]").count(), 3)
  await radio(defaults,"voice/c").tap()
  await page.tap("#backDefaults")
  assert.equal(saved.listeningModel, "voice/c")
  await manage.tap()
  await page.tap("#addProfile")
  assert.equal(await page.evaluate(() => window.settingsBackEnabled), true)
  await back()
  await page.locator("#connections").waitFor()
  await page.tap("#addProfile")
  const step = name => page.locator("section:not([hidden])").getByRole("button", { name }).tap()
  const linkError = text => page.locator("#linkError").getByText(text).waitFor()
  // The QR code lists every address of the server. Only HTTPS works from here.
  const qr = (...urls) => JSON.stringify({ code: "abc_1", urls })
  for (const [text, hint] of [
    ["hello", "This is not a pairing link."],
    [qr("http://127.0.0.1:4096"), "This link only works on the server itself."],
    [qr("http://127.0.0.1:4096", "http://192.168.0.4:4096"), "Voxpane needs HTTPS. Run opencode pair --remote."],
  ]) {
    await page.evaluate(text => { window.text = text }, text)
    await step("Scan QR code")
    await linkError(hint)
  }
  assert.equal(await page.evaluate(() => window.paired), undefined)
  // Closing the scanner changes nothing.
  await page.evaluate(() => { window.text = undefined })
  await step("Scan QR code")
  assert.ok(await page.locator("#pairing").isVisible())
  await page.evaluate(text => { window.text = text; window.holdPair = true }, qr("http://127.0.0.1:4096", "https://other.example/"))
  await step("Scan QR code")
  await page.locator("#stageView").getByText("other.example").waitFor()
  assert.deepEqual(await page.evaluate(() => window.paired),
    { link: "https://other.example/auth/connect/abc_1", id: "", name: "other.example", mode: "session" })
  await step("Cancel")
  await page.locator("#pairing").waitFor()
  await page.evaluate(() => {
    window.holdPair = false
    window.expired = true
    window.text = " https://other.example/auth/connect/test\n"
  })
  await step("Paste link")
  await linkError("Link expired. Run the command again.")
  // The link is used up once it was accepted. Trying again only needs the connection.
  const fail = failure => page.evaluate(failure => { window.failure = failure }, { attempts: 1, elapsedMs: 90, detail: "Failed", ...failure })
  await page.evaluate(() => { window.expired = false })
  await fail({ missing: true })
  await step("Paste link")
  await page.getByText("Voxpane plugin missing").waitFor()
  await page.locator("#stageView").getByText(/^opencode plugin add/).waitFor()
  const versions = { app: "0.12.0", plugin: "0.11.4", older: "plugin", compatible: false }
  await fail({ versions })
  await step("Try again")
  await page.getByText("Update the plugin").waitFor()
  // Only a different patch version can be used anyway.
  assert.equal(await page.getByText("Connect anyway").count(), 0)
  await fail({ versions: { ...versions, plugin: "0.12.3", older: "app", compatible: true } })
  await step("Try again")
  await page.getByText("Update Voxpane").waitFor()
  await step("Download")
  await page.waitForFunction(() => window.visited === "releases")
  await page.evaluate(() => { window.failure = null })
  await step("Connect anyway")
  // A new connection gets its name and protection after it works.
  await page.locator("#naming").waitFor()
  assert.deepEqual(await page.evaluate(() => [window.target, window.accepted]), ["two", "0.12.3"])
  await page.fill("#newName", "Other server")
  await page.locator("#newStorage").getByText("Device unlock").tap()
  await page.locator("#newStorages").getByText("Passkey").tap()
  await page.evaluate(() => { window.cancelUnlock = true })
  await step("Done")
  await page.locator("#saveError").getByText("Cancelled").waitFor()
  await page.evaluate(() => { window.cancelUnlock = false })
  await step("Done")
  await idle()
  assert.equal(await page.evaluate(() => window.profiles[1].mode), "passkey")
  await settings.tap()
  await currentProfile.getByText("other.example", { exact: true }).waitFor()
  const configure = name => page.getByRole("button", { name: `Connection settings: ${name}` }).tap()
  await manage.tap()
  await configure("Other server")
  const protection = page.locator("#editStorage [aria-checked=true]")
  const protect = async name => {
    await page.locator("#editStorage").getByText(name).tap()
    await protection.getByText(name).waitFor()
  }
  await page.evaluate(() => { window.cancelUnlock = true })
  await page.locator("#editStorage").getByText("YubiKey").tap()
  await page.locator("#profileStatus").getByText(/Cancelled/).waitFor()
  assert.equal(await protection.innerText(), "Passkey")
  assert.equal(await page.evaluate(() => window.profiles[1].mode), "passkey")
  await page.evaluate(() => { window.cancelUnlock = false })
  await protect("Don’t save")
  await page.evaluate(() => window.dispatchEvent(new Event("settings-back")))
  await page.locator("#profileEditor").waitFor({ state: "hidden" })
  await page.locator("#profileList").getByText("other.example · Not saved").waitFor()
  assert.equal(await page.locator("#profileList button").count(), 2)
  await page.tap("#backSettings")
  // Connections are switched from the current one. A failure keeps it and the list.
  const sheetOpen = () => page.locator("#switchProfile").isVisible()
  const choose = name => page.locator("#switchList button").filter({ hasText: name }).tap()
  await currentProfile.tap()
  assert.match(await page.locator("#switchList [aria-current]").innerText(), /Other server/)
  await page.evaluate(() => window.dispatchEvent(new Event("settings-back")))
  assert.equal(await sheetOpen(), false)
  await currentProfile.tap()
  await page.evaluate(() => { window.offline = true })
  await choose("Devbox")
  await page.locator("#switchStatus.error").getByText(/Server unavailable/).waitFor()
  await currentProfile.getByText("Other server").waitFor()
  await page.evaluate(() => { window.offline = false; window.cancelled = true })
  await choose("Devbox")
  await page.locator("#switchStatus").waitFor({ state: "hidden" })
  assert.ok(await sheetOpen())
  await page.evaluate(() => { window.cancelled = false })
  await choose("Devbox")
  await idle()
  assert.equal(await sheetOpen(), false)
  await settings.tap()
  await currentProfile.getByText("example.org", { exact: true }).waitFor()
  await manage.tap()
  await configure("Other server")
  await protect("Device unlock")
  await page.fill("#editName", "Staging")
  await page.tap("#closeProfile")
  await page.locator("#profileList").getByText("Staging").waitFor()
  assert.match(await page.locator("#profileList [aria-current]").innerText(), /Devbox/)
  await configure("Staging")
  await page.tap("#forget")
  await page.locator("#removeProfile button[value=cancel]").tap()
  assert.equal(await page.evaluate(() => window.profiles.length), 2)
  await page.tap("#forget")
  await page.locator("#removeProfile button[value=remove]").tap()
  await page.waitForFunction(() => window.profiles.length === 1)
  await configure("Devbox")
  await page.tap("#forget")
  await page.locator("#removeProfile button[value=remove]").tap()
  await page.locator("#pairing").waitFor()
  // Without any connection there are no settings to return to.
  await page.waitForFunction(() => !window.settingsBackEnabled)
  assert.equal(await page.locator("#cancelPair").isVisible(), false)
  // Let startup finish while the user is in Settings. It must not steal focus.
  await page.addInitScript(() => {
    window.connectDelay = new Promise(resolve => { window.finishConnect = resolve })
    window.selected = "two"
  })
  await page.reload()
  await page.locator("#stageView").getByText("Home").waitFor()
  assert.equal(await page.evaluate(() => window.target), "two")
  const shots = async name => {
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/android-${name}.png`, animations: "disabled" })
  }
  await shots("connecting")
  await page.tap("#startupSettings")
  await manage.tap()
  await back()
  await manage.waitFor()
  assert.equal(await currentProfile.isVisible(), false)
  assert.equal(await defaults.isVisible(), false)
  await page.evaluate(() => window.finishConnect())
  await currentProfile.getByText("Home", { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => calls.includes("permission")), false)
  await page.tap("#done")
  await idle()
  await page.reload()
  await page.tap("#startupSettings")
  await page.tap("#done")
  await page.locator("#stageView").getByText("Cancel").waitFor()
  await page.evaluate(() => {
    window.failure = { status: 503, detail: "503 Service Unavailable", network: true, attempts: 4, elapsedMs: 9050 }
    window.finishConnect()
  })
  await page.getByText("Can’t reach Home").waitFor()
  const details = page.locator("#stageView details")
  assert.equal(await details.evaluate(d => d.open), false)
  await shots("unreachable")
  await details.locator("summary").tap()
  await page.getByText("503 Service Unavailable").waitFor()
  await page.getByText("4 in 9.1 s").waitFor()
  await shots("details")
  await page.evaluate(() => {
    window.failure = { status: 401, detail: "401 Unauthorized", network: false, attempts: 1, elapsedMs: 91 }
  })
  await step("Switch connection")
  await page.locator("#switchList").getByText("Devbox").waitFor()
  await back()
  assert.equal(await sheetOpen(), false)
  await step("Try again")
  await page.getByText("Home needs a new link").waitFor()
  assert.equal(await page.evaluate(() => window.target), "two")
  await shots("denied")
  await page.tap("#startupSettings")
  await manage.tap()
  await page.locator("#profileList").getByText("Devbox").waitFor()
  await back()
  await manage.waitFor()
  await back()
  await page.getByText("Home needs a new link").waitFor()
  await page.waitForFunction(() => !window.settingsBackEnabled)
  // A new link keeps the name and protection of the connection.
  await page.evaluate(() => {
    window.failure = null
    window.text = "https://home.example/auth/connect/new"
  })
  await step("Paste link")
  await idle()
  assert.deepEqual(await page.evaluate(() => window.paired),
    { link: "https://home.example/auth/connect/new", id: "two", name: "Home", mode: "passkey" })
  // A failed switch explains itself and keeps the current connection.
  await settings.tap()
  await currentProfile.tap()
  await page.evaluate(() => {
    window.failure = { status: 503, detail: "503 Service Unavailable", network: true, attempts: 4, elapsedMs: 9050 }
  })
  await choose("Devbox")
  await page.getByText("Can’t reach Devbox").waitFor()
  await back()
  await currentProfile.getByText("Home", { exact: true }).waitFor()
  await page.evaluate(() => { window.failure = null })
  await currentProfile.tap()
  await choose("Devbox")
  await idle()
  assert.equal(await page.evaluate(() => window.target), "one")
  // After a cancelled unlock, another connection can be chosen right away.
  await page.addInitScript(() => { window.connectDelay = undefined; window.cancelled = true })
  await page.reload()
  await page.locator("#switchList").getByText("Devbox").waitFor()
  await page.evaluate(() => { window.cancelled = false })
  await choose("Devbox")
  await idle()
  console.log("Passed: recording, sessions, settings, profile switching, protection changes and removal")
} finally {
  await browser.close()
}
