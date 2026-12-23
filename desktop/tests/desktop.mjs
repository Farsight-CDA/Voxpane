// Simulate the Windows bridge while the recording overlay takes focus.
import assert from "node:assert/strict"
import { chromium } from "@playwright/test"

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
      async invoke(cmd, { op, value }) {
        if (cmd === "snapshot") return {
          windows: true, session: "ses_demo", model: "test/fast", title: "Test", connected: true,
          models: [{ id: "test/fast", audio: true, variants: [], name: "Fast" }],
          elapsed: null, count: 1, scroll: { 0: 260 }, index: 0, listeningModel: "", status: "",
          page: { html: "<p>Example</p>", title: "Current answer", model: "test/fast", seconds: 1 },
        }
        if (op === "display") { window.displayed = value; return }
        if (op === "answerPreview") {
          if (window.noPreview) return null
          return document.createElement("canvas").toDataURL().split(",")[1]
        }
        if (op !== "layout") window.calls.push({ op, value })
        if (op === "clipboard") return { name: "clipboard.txt", data: "YWJj", size: 3 }
        if (op === "mouseHold") return new Promise(resolve => { window.finishHold = resolve })
      },
    }
  })
  await page.goto("https://tauri.localhost/index.html")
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
  assert.equal(await page.locator("#answer-preview").evaluate(img => getComputedStyle(img).filter), "blur(2px) grayscale(0.4)")
  await dialog.evaluate(d => Promise.all(d.getAnimations().map(a => a.finished)))
  const rect = await dialog.boundingBox()
  assert.ok(Math.abs(rect.y + rect.height / 2 - 160) <= 1)
  assert.equal(await dialog.locator(".camera").count(), 0)
  assert.deepEqual(await dialog.locator(".sources button").allInnerTexts(), ["Files", "Paste"])
  assert.equal(await dialog.locator("progress").isVisible(), false)
  await page.keyboard.press("Control+v")
  await page.getByText("clipboard.txt").waitFor()
  assert.equal(await dialog.locator("progress").evaluate(p => p.value), 3)
  assert.equal(await dialog.locator(".thumbnail svg").count(), 1)
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), {
    op: "attachments", value: [{ name: "clipboard.txt", data: "YWJj", size: 3 }],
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
  await page.evaluate(() => { window.noPreview = true })
  await page.click("#attach")
  await dialog.waitFor()
  assert.equal(await page.locator("#answer-preview").count(), 0)
  await page.evaluate(() => window.dispatchEvent(new Event("blur")))
  assert.ok(!await dialog.isVisible())
  console.log("Passed: Windows mouse hold, focus changes, file selection and outside dismissal")
} finally {
  await browser.close()
}
