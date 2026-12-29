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
      {id:"two", name:"This computer", local:true},
      {id:"three", name:"Work", local:false},
    ]
    window.calls = []
    window.state = {
      profiles:{entries, selected:"one"}, windows:true, pairing:null, status:"",
      models:[], listeningModel:"", connectionId:"", active:false, connected:false, saved:false,
      settings:{shortcut:"Ctrl+Shift+K", mic:"", quality:"medium", feedback_delay:75, modifier_delay:100, escape_delay:50, model:""},
      tray:{ kind:"locked", id:"one", name:"Devbox", text:"Unlock required", command:"select", action:"Unlock & connect…" },
    }
    window.__TAURI_INTERNALS__ = {async invoke(command, {op,value}) {
      if (command === "snapshot" && location.pathname.endsWith("tray.html"))
        return structuredClone({tray:state.tray, profiles:state.profiles.entries})
      if (command === "snapshot") {
        const copy = structuredClone(state)
        state.settingsPage = state.switchTo = null
        return copy
      }
      calls.push([op,value])
      if (op === "devices") return ["Desktop microphone"]
      if (op === "autostart") return true
      if (op === "clipboardText") return state.clipboard ?? ""
      if (op === "pair") {
        state.pairing = null
        const result = await new Promise(resolve => { window.answer = resolve })
        if (result === "cancel") return false
        if (result.error) throw result.error
        if (result.models) {
          state.pairing = {kind:"version", server:"https://new.example.org", detail:"Failed", models:{attempts:1, elapsedMs:80, ...result.models}}
          throw "Failed"
        }
        Object.assign(state, {connectionId:value.id || "new", active:true, connected:true, saved:false, server:"https://new.example.org"})
        Object.assign(state.tray, {id:value.id || "new", kind:"ready", text:"Connected", failure:null})
        return true
      }
      if (op === "cancelConnect" && window.answer) window.answer("cancel")
      if (op === "remember") {
        state.saved = true
        if (!state.profiles.entries.some(p => p.id === state.connectionId))
          state.profiles.entries.push({id:state.connectionId, name:value.name, local:false})
      }
      if (op === "select" && state.connects) {
        const {id, name} = state.profiles.entries.find(p => p.id === value.id)
        state.connectionId = id
        Object.assign(state.tray, {id, name, failure:null})
      } else if (op === "select" && state.active) {
        state.tray.failure = {id:value.id, kind:"offline", detail:"503 Service Unavailable"}
        throw "503 Service Unavailable"
      }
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
  assert.ok(await page.getByRole("menuitem",{name:"Work"}).isDisabled())
  await update({...ready, recording:false})
  // The tray lists only the other connections.
  assert.deepEqual(await page.locator("#connections button").allInnerTexts(), ["This computer","Work"])
  await shot("tray","#menu")
  await page.getByRole("menuitem",{name:"Work"}).click()
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), ["switch","three"])
  await page.setViewportSize({width:680,height:550})
  await page.goto(new URL("../ui/index.html",import.meta.url).href)
  await page.getByText("Devbox is locked").waitFor()
  assert.equal(await page.locator("#defaultPicker").isVisible(),false)
  assert.equal(await page.evaluate(() => calls.some(([op]) => op === "select")),false)
  await shot("locked-settings")
  await update(offline)
  await page.getByRole("button",{name:"Try again"}).click()
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), ["select",{id:"one", accepted:undefined}])
  await page.getByText("Technical details").click()
  await page.getByText("4 in 8.6 s").waitFor()
  await shot("details")
  await update({kind:"retry", switching:true, text:"Retrying in 4 s", command:"cancel", action:"Stop retrying", failure:null})
  await page.getByText("Retrying in 4 s").waitFor()
  await page.getByRole("button",{name:"Cancel"}).click()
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
  assert.ok(await page.locator("#current").isVisible())
  await shot("access")
  await page.getByRole("button",{name:"Reconnect"}).click()
  await page.getByText("Reconnect Devbox").waitFor()
  await page.locator("#link").waitFor()
  await page.click("#back")
  await page.locator("#profiles").waitFor()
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
  // A failed switch keeps the connection and the menu open.
  const menu = page.locator("#switchMenu")
  assert.equal(await page.locator("#currentStage").isVisible(),false)
  await page.click("#switch")
  assert.match(await menu.locator("[aria-current]").innerText(),/Devbox/)
  await shot("menu")
  await menu.getByText("Work").click()
  await menu.getByText("503 Service Unavailable").waitFor()
  assert.equal(await page.locator("#currentTab").innerText(),"Devbox")
  await page.keyboard.press("Escape")
  assert.equal(await menu.isVisible(),false)
  await page.getByText("Can’t connect to Work").waitFor()
  await page.evaluate(() => { state.connects = true })
  await page.click("#switch")
  await menu.getByText("Work").click()
  await page.locator("#currentTab").getByText("Work").waitFor()
  assert.equal(await menu.isVisible(),false)
  assert.equal(await page.evaluate(() => calls.some(([op]) => op === "close")),false)
  await page.click("#switch")
  await page.click("#disconnect")
  assert.equal(await page.evaluate(() => calls.findLast(([op]) => op !== "devices")[0]),"disconnect")
  // The list of connections only edits them.
  await page.click("#connectionTab")
  await shot("connections")
  const selects = await page.evaluate(() => calls.filter(([op]) => op === "select").length)
  await page.locator("#profiles").getByText("Work").click()
  assert.equal(await page.inputValue("#profileName"),"Work")
  await page.keyboard.press("Escape")
  // This computer is always there and keeps its name.
  assert.equal(await page.locator("#profiles button").count(),2)
  assert.equal(await page.locator("#profiles > div").innerText(),"This computer")
  await page.locator("#profiles").getByText("Devbox").click()
  assert.ok(await page.locator("#removeProfile").isVisible())
  assert.equal(await page.evaluate(() => calls.filter(([op]) => op === "select").length),selects)
  // Removing asks once more. Leaving the page saves a new name.
  await page.click("#removeProfile")
  await page.getByText("Remove from this computer").waitFor()
  assert.equal(await page.evaluate(() => calls.some(([op]) => op === "forget")),false)
  await page.fill("#profileName","Server")
  await page.click("#back")
  await page.locator("#profiles").waitFor()
  await page.waitForFunction(() => calls.some(([op,value]) => op === "rename" && value.name === "Server"))
  await page.click("#recordingTab")
  await shot("recording")
  await page.click("#generalTab")
  await page.locator("#launch").waitFor()
  assert.equal(await page.locator("#recordingPanel p, #generalPanel p").count(), 0)
  for (const id of ["pick", "quality", "feedbackDelay", "escapeRange", "alwaysOnTop"])
    assert.ok(await page.locator(`#${id}`).evaluate(e => e.closest("[title]")), id)
  await shot("general")
  await update({}, {settingsPage:"connections"})
  await page.locator("#switch").waitFor()
  await update({}, {settingsPage:"pair"})
  await page.locator("#link").waitFor()
  await page.click("#back")
  await page.click("#currentTab")
  // Pasting only fills in the link. A failure keeps it to try again.
  await page.click("#switch")
  await page.click("#switchAdd")
  await page.getByText("opencode pair --remote").waitFor()
  assert.ok(await page.locator("#submitLink").isDisabled())
  const pairs = () => page.evaluate(() => calls.filter(([op]) => op === "pair").map(([,value]) => value))
  const paste = async text => {
    await page.evaluate(text => { state.clipboard = text }, text)
    await page.click("#paste")
    await page.waitForFunction(text => document.getElementById("link").value === text, text)
  }
  for (const [text, hint] of [
    ["hello", "This is not a pairing link."],
    ["https://new.example.org/auth/connect/a?b=c", "This is not a pairing link."],
    ["http://127.0.0.1:4096/auth/connect/abc", "This link only works on the server itself."],
    ["http://192.168.0.4:4096/auth/connect/abc", "Voxpane needs HTTPS. Run opencode pair --remote."],
  ]) {
    await paste(text)
    await page.click("#submitLink")
    await page.locator("#linkError").getByText(hint).waitFor()
  }
  const link = "https://new.example.org/auth/connect/abc"
  await paste(link)
  assert.deepEqual(await pairs(), [])
  await shot("link")
  const answer = value => page.evaluate(value => window.answer(value), value)
  await page.click("#submitLink")
  await page.locator("#pairStage").getByText("new.example.org").waitFor()
  await shot("pairing")
  await page.locator("#pairStage").getByText("Cancel").click()
  await page.locator("#submitLink:enabled").click()
  await answer({error:"Link expired. Run the command again."})
  await page.locator("#linkError").getByText("Link expired").waitFor()
  assert.equal(await page.inputValue("#link"), link)
  await page.click("#submitLink")
  await answer({models:{missing:true}})
  await page.getByText("Voxpane plugin missing").waitFor()
  await page.locator("#pairStage").getByText(/^opencode plugin add/).waitFor()
  await shot("plugin")
  await page.locator("#pairStage").getByText("Try again").click()
  const versions = {app:"0.12.0", plugin:"0.11.4", older:"plugin", compatible:false}
  await answer({models:{versions}})
  await page.getByText("Update the plugin").waitFor()
  await page.getByText("0.11.4").waitFor()
  // Only a different patch version can be used anyway.
  assert.equal(await page.getByText("Connect anyway").count(), 0)
  await shot("version")
  await page.locator("#pairStage").getByText("Try again").click()
  await answer({models:{versions:{...versions, plugin:"0.12.3", older:"app", compatible:true}}})
  await page.getByText("Update Voxpane").waitFor()
  await page.locator("#pairStage").getByText("Download").click()
  assert.equal(await page.evaluate(() => calls.at(-1)[0]),"releases")
  await page.getByText("Connect anyway").click()
  assert.deepEqual((await pairs()).at(-1), {link, id:"", accepted:"0.12.3"})
  await answer({})
  // A new connection can be saved right away.
  await page.locator("#protection").waitFor()
  assert.equal(await page.inputValue("#newName"),"new.example.org")
  await shot("save")
  await page.fill("#newName","New server")
  await page.click("#remember")
  await page.locator("#currentTab").getByText("New server").waitFor()
  assert.ok(await page.locator("#current").isVisible())
  // A new link for a saved connection keeps its name.
  await update({...denied, id:"one", failure:{...denied.failure, id:"one"}}, {active:false, connected:false, connectionId:""})
  await page.getByRole("button",{name:"Reconnect"}).click()
  await page.fill("#link", link)
  await page.keyboard.press("Enter")
  await page.locator("#pairStage").getByText("Devbox").waitFor()
  await answer({})
  await page.locator("#currentTab").getByText("Devbox").waitFor()
  assert.equal((await pairs()).at(-1).id,"one")
  assert.deepEqual(await page.evaluate(() => calls.findLast(([op]) => op === "remember")[1]), {name:"Devbox"})
  // Without another connection, only the problem matters.
  await update({id:"two", kind:"local", text:"OpenCode isn’t running", failure:{id:"two", kind:"local", detail:"No server"}},
    {active:false, connected:false, connectionId:"", models:[], profiles:{entries:[{id:"two", name:"This computer", local:true}], selected:"two"}})
  await page.locator("#currentStage").getByText("OpenCode isn’t running").waitFor()
  assert.equal(await page.locator("#switch").isVisible(),false)
  await shot("local")
  // Settings opened by the tray only for a switch close again afterwards.
  await page.addInitScript(() => {
    Object.assign(state, {active:true, connected:true, saved:true, connects:true, connectionId:"one", server:"https://dev.example.org", switchTo:"three"})
    Object.assign(state.tray, {kind:"ready", command:"disconnect", text:"Connected"})
  })
  await page.reload()
  await page.waitForFunction(() => calls.at(-1)?.[0] === "close")
  assert.deepEqual(await page.evaluate(() => calls.find(([op]) => op === "select")), ["select",{id:"three", accepted:undefined}])
  assert.equal(await page.evaluate(() => calls.some(([op]) => op === "refresh")),false)
  assert.deepEqual(errors,[])
  console.log("Passed: tray actions, profile switching, connection details, keyboard navigation and settings")
} finally {
  await browser.close()
}
