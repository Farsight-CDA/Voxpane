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
    await page.addInitScript(settings => {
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
          session: "one", title: "Test conversation", count: 0, index: 0, scroll: {}, busy: true, elapsed: 42000,
        }),
      }
      window.__TAURI_INTERNALS__ = {
        async invoke(command, { op, value }) {
          if (command === "snapshot") return structuredClone(state)
          if (op === "devices") return []
          if (op === "save") state.settings = value
          if (op === "model" || op === "listeningModel") state[op] = value
        },
      }
    }, settings)
    await page.goto(new URL("../ui/index.html", import.meta.url).href)
    await page.click(settings ? "#modelTab" : "#sessionModel")
    const panel = page.locator(settings ? "#defaultPicker" : "#sessionPicker")
    if (!settings) await panel.getByText("Test conversation").waitFor()
    const cards = panel.locator(".modelCard:visible")
    await cards.nth(1).click()
    assert.equal(await panel.locator(".groupTitle").count(), 0)
    assert.equal(await panel.locator("label[data-provider]").count(), 1)
    await panel.getByText("Low", { exact: true }).click()
    const finish = () => settings ? panel.getByText("Done").click() : page.keyboard.press("Escape")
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
    await finish()
    await cards.nth(1).waitFor({ state: "hidden" })
    assert.equal(await cards.count(), 1)
    await cards.first().click()
    assert.equal(await panel.getByRole("searchbox").inputValue(), "")
    await panel.locator(".textOnly label").click()
    await finish()
    await cards.nth(1).getByText("Low").waitFor()
    if (!settings) {
      await page.locator("#sessionModel[title^='Session: test/text']").waitFor()
      assert.ok(await page.locator("#stop").isEnabled())
      assert.ok(await page.locator("#waiting").isVisible())
    }
    assert.deepEqual(errors, [])
    await page.close()
  }
} finally {
  await browser.close()
}
