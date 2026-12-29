// Run with Playwright after building the frontend.
import assert from "node:assert/strict"
import { chromium } from "@playwright/test"

const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 264, height: 231 }, deviceScaleFactor: 1.5 })
  page.setDefaultTimeout(4000)
  const errors = []
  page.on("pageerror", e => errors.push(e.message))
  const shot = async (name, selector = "body") => {
    await page.mouse.move(0,0)
    if (process.env.SHOTS) await page.locator(selector).screenshot({
      path: `${process.env.SHOTS}/live-${name}.png`, animations:"disabled", omitBackground:true,
    })
  }
  await page.addInitScript(() => {
    const entries = [
      {id:"one", name:"Devbox", local:false},
      {id:"two", name:"Local", local:true},
      {id:"three", name:"Work", local:false},
    ]
    window.calls = []
    window.state = {
      profiles:{entries, selected:"one"}, windows:true, status:"",
      models:[], listeningModel:"", connectionId:"", active:false, connected:false, saved:false,
      settings:{shortcut:"Ctrl+Shift+K", mic:"", quality:"medium", feedback_delay:75, modifier_delay:100, escape_delay:50, model:""},
      tray:{ kind:"locked", id:"one", name:"Devbox", text:"Unlock required", command:"select", action:"Unlock & connect…" },
    }
    window.__TAURI_INTERNALS__ = {async invoke(command, {op,value}) {
      if (command === "snapshot") {
        const copy = structuredClone(state)
        state.settingsPage = null
        return copy
      }
      calls.push([op,value])
      if (op === "devices") return ["Desktop microphone"]
      if (op === "autostart") return true
    }}
  })
  const update = (tray, patch = {}) => page.evaluate(async ([tray,patch]) => {
    Object.assign(state.tray,tray)
    Object.assign(state,patch)
    await window.refresh()
  }, [tray,patch])
  await page.goto(new URL("../ui/tray.html",import.meta.url).href)
  await page.getByText("Unlock required").waitFor()
  await page.click("#quick")
  assert.deepEqual(await page.evaluate(() => calls), [["select",null]])
  const failure = {id:"one", kind:"offline", server:"https://dev.example.org", detail:"503 Service Unavailable",
    models:{status:503, network:true, attempts:4, elapsedMs:8620, detail:"503 Service Unavailable"}}
  const offline = {kind:"offline", text:"Server unreachable", action:"Connection settings…", command:"connections", failure}
  await update(offline)
  await shot("offline","#menu")
  const denied = {kind:"denied", text:"Access denied", action:"Pair again…", command:"pair",
    failure:{...failure, kind:"denied", detail:"403 Forbidden", models:{...failure.models, status:403, attempts:1, elapsedMs:201}}}
  await update(denied)
  await shot("denied","#menu")
  await page.click("#quick")
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), ["pair",null])
  const ready = {kind:"ready", text:"Connected", action:"Disconnect", command:"disconnect", failure:null}
  await update(ready)
  await page.focus("#quick")
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("Enter")
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), ["settings",null])
  await update({kind:"recording", recording:true, command:"", text:"Recording"})
  assert.equal(await page.locator("#quick").isVisible(),false)
  await page.setViewportSize({width:680,height:550})
  await page.goto(new URL("../ui/index.html",import.meta.url).href)
  await page.locator("#selectedState").getByText("Unlock required").waitFor()
  assert.equal(await page.locator("#modelTab").isVisible(),false)
  assert.equal(await page.evaluate(() => calls.some(([op]) => op === "select")),false)
  await shot("locked-settings")
  await update(offline)
  await page.getByRole("button",{name:"Try again"}).click()
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), ["select",{id:"one"}])
  await page.click("#technical summary")
  await page.getByText("4 in 8.6 s").waitFor()
  await shot("details")
  await update({kind:"retry", switching:true, text:"Retrying in 4 s", command:"cancel", action:"Stop retrying", failure:null})
  await page.click("#selectedAction")
  assert.equal(await page.evaluate(() => calls.at(-1)[0]),"cancelConnect")
  await page.click("#recordingTab")
  assert.equal(await page.inputValue("#quality"), "medium")
  await page.selectOption("#quality", "high")
  assert.equal(await page.evaluate(() => calls.at(-1)[1].quality), "high")
  assert.equal(await page.inputValue("#feedbackDelay"), "75")
  await page.focus("#feedbackRange")
  await page.keyboard.press("Home")
  assert.equal(await page.inputValue("#feedbackDelay"), "0")
  assert.equal(await page.evaluate(() => calls.at(-1)[1].feedback_delay), 0)
  await page.fill("#feedbackDelay", "125")
  await page.keyboard.press("Tab")
  assert.equal(await page.inputValue("#feedbackRange"), "125")
  assert.equal(await page.evaluate(() => calls.at(-1)[1].feedback_delay), 125)
  assert.equal(await page.inputValue("#escapeDelay"), "50")
  await page.focus("#escapeRange")
  await page.keyboard.press("End")
  assert.equal(await page.inputValue("#escapeDelay"), "250")
  assert.equal(await page.evaluate(() => calls.at(-1)[1].escape_delay), 250)
  assert.equal(await page.evaluate(() => calls.at(-1)[1].quality), "high")
  await page.fill("#escapeDelay", "251")
  await page.keyboard.press("Tab")
  assert.equal(await page.inputValue("#escapeDelay"), "250")
  assert.equal(await page.evaluate(() => calls.at(-1)[1].feedback_delay), 125)
  await page.focus("#recordingTab")
  await update({...denied,switching:false})
  assert.ok(await page.locator("#recordingPanel").isVisible())
  await page.keyboard.press("Home")
  assert.ok(await page.locator("#connection").isVisible())
  await shot("access")
  await page.click("#selectedAction")
  await page.locator("#link").waitFor()
  await page.click("#addProfile")
  const connected = {
    active:true, connected:true, saved:true, server:"https://dev.example.org", connectionId:"one", settingsPage:"default",
    models:[{id:"anthropic/sonnet", name:"Claude Sonnet 4.5", audio:false, variants:["low","medium","high"]},
      {id:"openai/gpt", name:"GPT-5", audio:true, variants:[]}],
    settings:{shortcut:"Ctrl+Shift+K", mic:"", quality:"medium", feedback_delay:125, modifier_delay:100, escape_delay:50, model:"anthropic/sonnet#high"},
    listeningModel:"openai/gpt",
  }
  await update(ready,connected)
  await page.getByText("New conversations",{exact:true}).waitFor()
  await shot("profile")
  await page.locator("#defaultPicker .modelCard").first().click()
  await shot("picker")
  await page.keyboard.press("Escape")
  await page.click("#editCurrent")
  assert.equal(await page.inputValue("#profileName"),"Devbox")
  assert.equal(await page.locator("#removeProfile").isVisible(),false)
  await page.click("#cancelEdit")
  await shot("connections")
  await page.click("#recordingTab")
  await shot("recording")
  await page.click("#generalTab")
  await page.locator("#launch").waitFor()
  assert.equal(await page.locator("#recordingPanel p, #generalPanel p").count(), 0)
  for (const id of ["pick", "quality", "feedbackDelay", "escapeRange", "alwaysOnTop"])
    assert.ok(await page.locator(`#${id}`).evaluate(e => e.closest("[title]")), id)
  await shot("general")
  await update({}, {settingsPage:"connections"})
  await page.locator("#selectedAction").waitFor()
  await update({}, {settingsPage:"pair"})
  await page.locator("#link").waitFor()
  assert.deepEqual(errors,[])
  console.log("Passed: tray actions, profile switching, connection details, keyboard navigation and settings")
} finally {
  await browser.close()
}
