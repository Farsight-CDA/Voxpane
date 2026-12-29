// Run with Playwright after building the frontend. Exercise both desktop windows.
import assert from "node:assert/strict"
import { chromium } from "@playwright/test"

const browser = await chromium.launch()
try {
  for (const settings of [true, false]) {
    const page = await browser.newPage({ viewport: { width: settings ? 750 : 400, height: 520 } })
    page.setDefaultTimeout(4000)
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    await page.context().route("https://tauri.localhost/**", route => route.fulfill({
      path: new URL(`../ui${new URL(route.request().url()).pathname}`, import.meta.url).pathname,
    }))
    await page.context().addInitScript(settings => {
      if (window.opener) {
        window.__TAURI_INTERNALS__ = {
          async invoke(command, { op, value }) {
            if (command === "snapshot") return window.opener.__TAURI_INTERNALS__.invoke(command, {})
            if (op === "pickerSize") window.sizeRequest = value
            if (op === "escape") {
              window.opener.dispatchEvent(new CustomEvent("picker-closed", { detail: true }))
            }
            if (op === "model" || op === "listeningModel") {
              window.opener.dispatchEvent(new CustomEvent("picker-choice", {
                detail: { listening: op === "listeningModel", model: value },
              }))
            }
          },
        }
        return
      }
      const state = {
        status: "Ready", connected: true, model: "test/text", listeningModel: "test/audio",
        models: [
          { id: "test/text", name: "Text", audio: false, variants: ["high"] },
          { id: "test/audio", name: "Audio", audio: true, variants: ["low"] },
        ],
        ...(settings ? {
          active: true, saved: true, connectionId: "one", profiles: { entries: [{ id:"one", name:"Devbox", local:true }], selected: "one" },
          tray: { id:"one", kind:"ready", text:"Connected", command:"disconnect", action:"Disconnect" },
          settings: { model: "test/text", mic: "", shortcut: "", forward: 0 },
        } : {
          session: "one", title: "Test conversation", count: 0, index: 0, scroll: {}, busy: true, progress: [], elapsed: 42000,
        }),
      }
      window.__TAURI_INTERNALS__ = {
        async invoke(command, { op, value }) {
          if (command === "snapshot") return structuredClone(state)
          if (op === "devices") return []
          if (op === "save") state.settings = value
          if (op === "layout") window.insets = value
          if (op === "openPicker") {
            window.anchor = value
            window.picker = window.open("picker.html", "_blank", "popup,width=384,height=240")
          }
          if (op === "refreshPicker") await window.picker.refresh?.()
          if (op === "model" || op === "listeningModel") {
            if (window.writes) {
              window.writes.push(value)
              await window.hold
            }
            state[op] = value
          }
        },
      }
    }, settings)
    await page.goto("https://tauri.localhost/index.html")
    const opening = settings ? page : page.waitForEvent("popup")
    await page.click(settings ? "#currentTab" : "#sessionModel")
    const picker = await opening
    const panel = picker.locator(settings ? "#defaultPicker" : "#sessionPicker")
    if (!settings) {
      picker.setDefaultTimeout(4000)
      picker.on("pageerror", error => errors.push(error.message))
      await panel.locator(".modelCard").first().waitFor()
      assert.equal(await panel.getByText("Test conversation").count(), 0)
      assert.deepEqual(await panel.locator(".modelCards").boundingBox(), await panel.boundingBox())
      assert.equal(await panel.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)")
      assert.equal(await page.locator("#sessionPicker").count(), 0)
      assert.equal(await page.evaluate(() => anchor.left), (await page.locator("#sessionModel").boundingBox()).x)
      assert.equal(await page.evaluate(() => insets.bottom), 48)
      assert.deepEqual(await picker.evaluate(() => sizeRequest), { height: Math.ceil((await panel.boundingBox()).height), margin: 6 })
    }
    const cards = panel.locator(".modelCard:visible")
    await cards.nth(1).click()
    assert.equal(await panel.locator(".groupTitle").count(), 0)
    assert.equal(await panel.locator("label[data-provider]").count(), 1)
    await panel.getByText("Low", { exact: true }).click()
    const finish = () => settings ? panel.getByText("Done").click() : picker.keyboard.press("Escape")
    await finish()
    await cards.nth(1).getByText("Low").waitFor()
    await cards.first().click()
    assert.deepEqual(await panel.locator(".groupTitle:visible").allTextContents(), ["Native audio", "Requires listening model"])
    if (settings) {
      await panel.locator(".nativeAudio label").click()
      await panel.getByText("Cancel").click()
      assert.equal(await cards.count(), 2)
      await cards.first().click()
    }
    await panel.getByRole("searchbox").fill("Audio")
    assert.deepEqual(await panel.locator(".groupTitle:visible").allTextContents(), ["Native audio"])
    await panel.locator("label[data-provider]:visible").click()
    if (!settings) await page.locator("#sessionModel[title^='Session: test/audio']").waitFor()
    await finish()
    await cards.nth(1).waitFor({ state: "hidden" })
    assert.equal(await cards.count(), 1)
    if (!settings) assert.deepEqual(await cards.first().boundingBox(), await panel.boundingBox())
    await cards.first().click()
    assert.equal(await panel.getByRole("searchbox").inputValue(), "")
    await panel.locator(".textOnly label").click()
    await finish()
    await cards.nth(1).getByText("Low").waitFor()
    if (!settings) {
      await page.locator("#sessionModel[title^='Session: test/text']").waitFor()
      assert.ok(await page.locator("#stop").isEnabled())
      assert.ok(await page.locator("#waiting").isVisible())
      assert.equal(await page.evaluate(() => insets.bottom), 48)
      // Queue two choices, then dismiss the popup before the first write finishes.
      await page.evaluate(() => {
        window.writes = []
        window.hold = new Promise(resolve => { window.release = resolve })
      })
      await cards.first().click()
      await panel.locator(".nativeAudio label").click()
      await panel.getByRole("radiogroup", { name: "Reasoning" }).getByText("Low").click()
      await finish()
      await picker.keyboard.press("Escape")
      await page.locator("#sessionModel[aria-expanded=false]").waitFor()
      await picker.close()
      assert.deepEqual(await page.evaluate(() => writes), ["test/audio"])
      await page.evaluate(() => release())
      await page.locator("#sessionModel[title^='Session: test/audio#low']").waitFor()
      assert.deepEqual(await page.evaluate(() => writes), ["test/audio", "test/audio#low"])
      assert.equal(await page.evaluate(() => document.activeElement.id), "sessionModel")
    }
    assert.deepEqual(errors, [])
    await page.close()
  }
} finally {
  await browser.close()
}
