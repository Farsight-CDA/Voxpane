import { afterAll, expect, mock, test } from "bun:test"
import { link, mkdir, mkdtemp, readdir, rm, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Resolve from the plugin so a second SDK installation cannot bypass the service mocks.
const pluginModule = name => Bun.resolveSync(name, join(import.meta.dir, "../plugin/voxpane"))
const identity = value => value
mock.module(pluginModule("@opencode/plugin"), () => ({
  Plugin: { define: identity },
}))
mock.module(pluginModule("@opencode/plugin/rpc"), () => ({ Rpc: { define: identity } }))
const listMessages = mock()
mock.module(pluginModule("@opencode/client/service"), () => ({ Service: { discover: async () => ({ url: "local" }), headers: () => ({}) } }))
const service = { message: { list: listMessages } }
mock.module(pluginModule("@opencode/client"), () => ({ OpenCode: { make: () => service } }))

const data = await mkdtemp(join(tmpdir(), "voxpane-data-"))
afterAll(() => rm(data, { recursive: true, force: true }))
async function scratch() {
  const directory = join(data, "opencode/scratch", crypto.randomUUID())
  await mkdir(directory, { recursive: true })
  return { directory }
}
const voiceInfo = id => ({ id, projectID: "scratch-test", metadata: { voxpane: { voiceSessionID: id } } })
const idleSession = { active: async () => ({}), inbox: { list: async () => [] } }
const original = process.env.XDG_DATA_HOME
process.env.XDG_DATA_HOME = data
const plugin = (await import("../plugin/voxpane/index.ts")).default
const { rpc } = await import("../plugin/voxpane/rpc.ts")
const { viewTitle } = await import("../plugin/voxpane/response.ts")
const { answerManifest, createSnapshot } = await import("../plugin/voxpane/artifacts.ts")
const { readUpdate, withElapsed } = await import("../plugin/voxpane/voice.ts")
const { voiceUpdate } = await import("../plugin/voxpane/updates.ts")
const { Message } = await import(pluginModule("@opencode/ai/effect"))
if (original === undefined) delete process.env.XDG_DATA_HOME
else process.env.XDG_DATA_HOME = original
const context = { signal: new AbortController().signal }
const mediaRefs = { headers: { "x-opencode-capabilities": "experimental-media-uri" } }

const uploads = join(data, "voxpane/uploads")
const sha256 = content => new Bun.CryptoHasher("sha256").update(content).digest("hex")
// Uploads a content as a single part, like a client does with OpenCode's file API.
async function part(content) {
  await mkdir(uploads, { recursive: true })
  await writeFile(join(uploads, sha256(content)), content)
  return [sha256(content)]
}
const ogg = await part("OggS")

async function validate(schema, value) {
  const result = await schema["~standard"].validate(value)
  if (result.issues) throw Error(JSON.stringify(result.issues))
  return result.value
}

test("RPC schemas enforce upload, batch and model limits and reject unknown fields", async () => {
  const { voice_send, voice_update, create_session } = rpc.methods
  const file = { name: "area.png", data: [], region: true }
  const upload = { sessionId: "ses_a", id: "msg_a", ogg, listener: "", files: Array(16).fill(file) }
  expect(await validate(voice_send.input, upload)).toEqual(upload)
  for (const change of [{ id: undefined }, { ogg: undefined }, { ogg: "T2dnUw==" }, { ogg: [] }, { ogg: ["../answer"] }, { wav: ogg },
    { files: [...upload.files, file] }, { files: [{ ...file, path: "other" }] }]) {
    await expect(validate(voice_send.input, { ...upload, ...change })).rejects.toThrow()
  }
  const sessions = Array(256).fill({ id: "ses_a", after: "", state: "known" })
  for (const input of [{ sessions }, { sessions: [], wait: true }]) {
    expect(await validate(voice_update.input, input)).toEqual(input)
  }
  await expect(validate(voice_update.input, { sessions: [...sessions, sessions[0]] })).rejects.toThrow()
  const create = { location: { directory: "/workspace" }, model: "a".repeat(512) }
  expect(await validate(create_session.input, create)).toEqual(create)
  expect(await validate(create_session.input, { model: create.model })).toEqual({ model: create.model })
  await expect(validate(create_session.input, { ...create, model: create.model + "a" })).rejects.toThrow()
})

test("voice_update mixes status, history and isolated errors in request order", async () => {
  const { handlers, dispose } = await location()
  const model = { providerID: "test", id: "audio", variant: "high" }
  service.session = {
    get: async ({ sessionID }) => {
      if (sessionID === "ses_gone") throw { _tag: "SessionNotFoundError", message: "Session not found: ses_gone" }
      return { ...voiceInfo(sessionID), model, title: sessionID, time: {} }
    },
    ...idleSession,
  }
  service.experimental = { job: { list: async () => [] } }
  listMessages.mockResolvedValue({ data: [
    { type: "idle", id: "msg_done", outcome: "succeeded", time: { created: 2000 } },
    { type: "assistant", id: "msg_answer", model, finish: "stop", content: [{ type: "text", text: "Hello" }], time: { created: 1000, completed: 1900 } },
    { type: "user", metadata: { voxpane: true }, time: { created: 0 } },
  ], cursor: {} })
  try {
    const { sessions } = await handlers.voice_update({ sessions: [
      { id: "ses_a" }, { id: "ses_b", after: "missing" }, { id: "ses_c", after: "" },
      { id: "ses_d", after: "msg_done" }, { id: "ses_gone" },
    ] }, context)
    const state = expect.any(String)
    expect(sessions[0]).toEqual({ id: "ses_a", state, title: "ses_a", model: "test/audio#high",
      busy: false, question: null, lastAnswerId: "msg_answer" })
    expect(sessions[1]).toEqual({ id: "ses_b", state, error: "Conversation checkpoint missing." })
    expect(sessions[2]).toMatchObject({ id: "ses_c", after: "msg_done", answers: [{ text: "Hello" }] })
    expect(sessions[3]).toMatchObject({ id: "ses_d", answers: [], lastAnswerId: "msg_answer" })
    expect(sessions[4]).toEqual({ id: "ses_gone", state, error: "Session not found: ses_gone", deleted: true })
    // A malformed full update must not silently become a status-only response.
    const output = rpc.methods.voice_update.output
    const manifest = { directory: "/objects", encoding: "zstd", files: [{ path: "a", hash: "abc", size: 0 }] }
    const full = { ...sessions[2], progress: [{ text: "Reading", at: 0 }], progressText: "Reading", answers: [{ ...sessions[2].answers[0], manifest }] }
    expect(await validate(output, { sessions: [full] })).toEqual({ sessions: [full] })
    await expect(validate(output, { sessions: [{ ...full, progress: ["Reading"] }] })).rejects.toThrow()
    manifest.files[0].size = -1
    await expect(validate(output, { sessions: [full] })).rejects.toThrow()
  } finally {
    dispose()
    listMessages.mockReset()
    delete service.session
    delete service.experimental
  }
})

test("a waiting voice_update answers only with news and follows subagents", async () => {
  const model = { providerID: "test", id: "audio" }
  const titles = { ses_a: "A", ses_b: "B" }
  const messages = { ses_a: [{ type: "user", id: "msg_a", metadata: { voxpane: true }, time: { created: 0 } }], ses_b: [] }
  let jobs = [], reads = [], listeners = []
  const emit = (type, data) => listeners.forEach(listener => listener({ type, data }))
  service.session = { ...idleSession, form: { list: async () => [] },
    get: async ({ sessionID }) => ({ ...voiceInfo(sessionID), model, title: titles[sessionID], time: {} }) }
  service.experimental = { job: { list: async ({ sessionID }) => sessionID === "ses_a" ? jobs : [] } }
  listMessages.mockImplementation(async ({ sessionID }) => {
    reads.push(sessionID)
    return { data: messages[sessionID], cursor: {} }
  })
  service.event = { async *subscribe({ signal }) {
    const queue = [{ type: "server.connected", data: {} }]
    let wake = () => {}
    const listener = event => { queue.push(event); wake() }
    listeners.push(listener)
    signal.addEventListener("abort", () => wake())
    try {
      for (;;) {
        signal.throwIfAborted()
        if (queue.length) yield queue.shift()
        else await new Promise(resolve => { wake = resolve })
      }
    } finally { listeners = listeners.filter(l => l !== listener) }
  } }
  const ask = (sessions, limit = 5000, signal = context.signal) => voiceUpdate({ sessions, wait: true }, signal, limit)
  const settled = async promise => {
    let done = false
    void promise.then(() => { done = true }, () => { done = true })
    await Bun.sleep(300)
    return done
  }
  try {
    const { sessions } = await ask([{ id: "ses_a", after: "" }, { id: "ses_b" }])
    const known = [{ id: "ses_a", after: "", state: sessions[0].state }, { id: "ses_b", state: sessions[1].state }]
    // Without news, the request ends empty.
    expect(await ask(known, 50)).toEqual({ sessions: [] })
    // A subagent starts. Only this conversation is read again, and its job is not worth more than "busy".
    let answer = ask(known)
    await Bun.sleep(50)
    reads = []
    emit("session.idle", { sessionID: "ses_unrelated" })
    expect(await settled(answer)).toBe(false)
    expect(reads).toEqual([])
    jobs = [{ kind: "subagent", sessionID: "ses_child" }]
    emit("experimental.job.updated", { info: { sessionID: "ses_a" } })
    let update = (await answer).sessions
    expect(update).toMatchObject([{ id: "ses_a", busy: true }])
    expect("owners" in update[0]).toBe(false)
    expect(new Set(reads)).toEqual(new Set(["ses_a"]))
    known[0].state = update[0].state
    jobs.push({ kind: "subagent", sessionID: "ses_other" })
    answer = ask(known)
    emit("experimental.job.updated", { info: { sessionID: "ses_a" } })
    expect(await settled(answer)).toBe(false)
    // An event of the subagent itself ends the work.
    jobs = []
    emit("session.idle", { sessionID: "ses_child" })
    update = (await answer).sessions
    expect(update).toMatchObject([{ id: "ses_a", busy: false, answers: [] }])
    known[0].state = update[0].state
    // A new checkpoint counts even if the status stays the same.
    answer = ask(known)
    await Bun.sleep(50)
    messages.ses_a.unshift({ type: "idle", id: "msg_failed", outcome: "failed", time: { created: 1 } })
    emit("session.idle", { sessionID: "ses_a" })
    expect((await answer).sessions).toMatchObject([{ after: "msg_failed", answers: [{ id: "msg_failed", text: "" }], state: known[0].state }])
    known[0].after = "msg_failed"
    // A rename while nobody asks is noticed right away.
    titles.ses_b = "Renamed"
    expect((await ask(known)).sessions).toMatchObject([{ id: "ses_b", title: "Renamed" }])
    // A closed connection releases the event stream.
    const controller = new AbortController()
    answer = ask(known.slice(0, 1), 5000, controller.signal)
    await Bun.sleep(50)
    expect(listeners.length).toBe(1)
    controller.abort(new Error("cancelled"))
    await expect(answer).rejects.toThrow("cancelled")
    await Bun.sleep(10)
    expect(listeners.length).toBe(0)
  } finally {
    listMessages.mockReset()
    for (const key of ["session", "experimental", "event"]) delete service[key]
  }
})

test("status scans request media references and stop at the owner of the last answer or on cancellation", async () => {
  const sessionID = "ses_test"
  const list = mock()
    .mockResolvedValueOnce({ data: [{ type: "assistant", id: "msg_answer", finish: "stop",
      time: { completed: 1 }, content: [{ type: "text", text: "Hello" }] }], cursor: { next: "older" } })
    .mockResolvedValueOnce({ data: [{ type: "user", metadata: { voxpane: true } }], cursor: { next: "unused" } })
  const client = {
    session: { ...idleSession, get: async () => ({ ...voiceInfo(sessionID), time: {} }) },
    message: { list },
    experimental: { job: { list: async () => [] } },
  }
  expect((await readUpdate(client, sessionID, undefined, context.signal)).lastAnswerId).toBe("msg_answer")
  expect(list.mock.calls).toEqual([
    [{ sessionID, order: "desc", limit: 12 }, { ...context, ...mediaRefs }],
    [{ sessionID, cursor: "older", limit: 12 }, { ...context, ...mediaRefs }],
  ])
  const controller = new AbortController()
  list.mockImplementationOnce(async () => {
    controller.abort(new Error("cancelled"))
    return { data: [], cursor: { next: "unused" } }
  })
  await expect(readUpdate(client, sessionID, undefined, controller.signal)).rejects.toThrow("cancelled")
  expect(list).toHaveBeenCalledTimes(3)
})

test("an answer appears once its files are archived, or later if the server stopped before", async () => {
  const sessionID = "ses_publishing"
  const { directory } = await scratch()
  await writeFile(join(directory, "image.png"), "image")
  const model = { providerID: "test", id: "audio" }
  const answer = { type: "assistant", id: "msg_answer", model, finish: "stop", content: [{ type: "text", text: "Hello" }],
    time: { created: Date.now() - 1000, completed: Date.now() } }
  const messages = [answer, { type: "user", id: "msg_user", metadata: { voxpane: true }, time: { created: Date.now() - 2000 } }]
  const client = {
    session: { ...idleSession, get: async () => ({ ...voiceInfo(sessionID), model, time: {} }),
      form: { list: async () => [] } },
    message: { list: async () => ({ data: messages, cursor: {} }) },
    experimental: { job: { list: async () => [] } },
  }
  const update = after => readUpdate(client, sessionID, after, context.signal)
  // The client keeps reading a busy conversation, even without another event.
  expect(await update("")).toMatchObject({ busy: true, answers: [], lastAnswerId: "" })
  expect(await update()).toMatchObject({ busy: true, lastAnswerId: "" })
  expect(await update(answer.id)).toMatchObject({ busy: false, answers: [] })
  await createSnapshot({ sessionId: sessionID, messageId: answer.id }, directory)
  messages.unshift({ type: "idle", id: "msg_idle", outcome: "succeeded", time: { created: Date.now() } })
  const done = await update("")
  expect(done).toMatchObject({ busy: false, after: "msg_idle", lastAnswerId: answer.id })
  expect(done.answers[0].manifest.files.map(f => f.path)).toEqual(["image.png"])
  messages.shift()
  answer.time.completed -= 60_000
  expect(await update("")).toMatchObject({ busy: false, after: answer.id, answers: [{ text: "Hello" }] })
})

test("voice updates omit the default variant from model choices", async () => {
  const model = { providerID: "test", id: "audio", variant: "default" }
  const client = {
    session: { ...idleSession, get: async () => ({ ...voiceInfo("ses_test"), model, time: {} }) },
    message: { list: async () => ({ data: [
      { type: "assistant", id: "msg_answer", model, finish: "stop", content: [{ type: "text", text: "Hello" }], time: { created: 1000, completed: 1900 } },
      { type: "user", metadata: { voxpane: true }, time: { created: 0 } },
    ], cursor: {} }) },
    experimental: { job: { list: async () => [] } },
  }
  expect(await readUpdate(client, "ses_test", "", context.signal)).toMatchObject({
    model: "test/audio", answers: [{ model: "test/audio" }] })
})

test("stopping leaves queued input intact without keeping an idle conversation busy", async () => {
  const id = "ses_stopped"
  const now = Date.now()
  const time = { busy: now - 2000, idle: now - 1000 }
  const active = { ses_other: { type: "running" } }
  const inbox = [
    { type: "user", delivery: "steer", time: { created: now - 1500 } },
    { type: "user", delivery: "queue", time: { created: now } },
  ]
  const client = {
    session: {
      get: async () => ({ ...voiceInfo(id), time }),
      active: async () => active,
      inbox: { list: async () => inbox },
      form: { list: async () => [] },
    },
    message: { list: async () => ({ data: [
      { type: "idle", id: "msg_stop", outcome: "interrupted", time: { created: time.idle } },
      { type: "user", metadata: { voxpane: true }, time: { created: time.busy } },
    ], cursor: {} }) },
    experimental: { job: { list: async () => [] } },
  }
  const update = after => readUpdate(client, id, after, context.signal)
  expect(await update("")).toMatchObject({ busy: false, after: "msg_stop", answers: [], progress: [], progressText: null })
  expect((await update()).busy).toBe(false)
  // A new recording can be accepted before its execution appears in the active set.
  inbox.push({ type: "user", delivery: "steer", time: { created: now } })
  expect((await update("msg_stop")).busy).toBe(true)
  time.idle -= 60_000
  for (const item of inbox) item.time.created -= 60_000
  // A server restart can leave both stale timestamps and undelivered input.
  expect((await update("msg_stop")).busy).toBe(false)
  active[id] = { type: "running" }
  expect((await update("msg_stop")).busy).toBe(true)
})

test("voice updates pair completed pages with job activity across idle boundaries", async () => {
  const sessionID = "ses_test"
  const model = { providerID: "test", id: "audio", variant: "high" }
  const messages = []
  function add(type, fields = {}) {
    messages.push({ type, id: `msg_${messages.length}`, time: { created: messages.length * 1000 }, ...fields })
  }
  const answer = text => add("assistant", { model, content: [{ type: "text", text }] })
  const stop = () => {
    messages.at(-1).finish = "stop"
    messages.at(-1).time.completed = messages.length * 1000
  }
  const idle = () => add("idle", { outcome: "succeeded" })
  let jobs = [{ kind: "subagent", sessionID }, { kind: "shell", sessionID: "ses_child" }]
  let time = { busy: 1, idle: 2 }
  const active = {}
  let forms = []
  const client = {
    session: { ...idleSession, get: async () => ({ ...voiceInfo(sessionID), time }), active: async () => active,
      form: { list: async () => forms } },
    message: { list: async ({ cursor }) => {
      const start = Number(cursor ?? 0)
      return { data: messages.toReversed().slice(start, start + 2),
        cursor: { next: start + 2 < messages.length ? String(start + 2) : null } }
    } },
    experimental: { job: { list: async input => {
      expect(input).toEqual({ sessionID, descendants: true, status: "running" })
      return jobs
    } } },
  }
  const update = (after = "") => readUpdate(client, sessionID, after, context.signal)
  add("user", { metadata: { voxpane: true } })
  answer("first")
  stop()
  idle()
  const first = await update()
  expect(first).toMatchObject({ busy: true, owners: [sessionID, "ses_child"], after: "msg_2",
    answers: [{ id: "msg_1", text: "first", seconds: 2, model: "test/audio#high" }] })
  expect((await update(first.after)).answers).toEqual([])
  add("synthetic")
  answer("second")
  time = { busy: 3, idle: 2 }
  active[sessionID] = { type: "running" }
  jobs = [{ kind: "shell", persistent: true, sessionID }]
  expect(await update(first.after)).toMatchObject({ busy: true, answers: [] })
  // Finish during the read, after the last page but before sampling jobs.
  const listJobs = client.experimental.job.list
  client.experimental.job.list = input => {
    stop()
    idle()
    time = { busy: 3, idle: 4 }
    delete active[sessionID]
    client.experimental.job.list = listJobs
    return listJobs(input)
  }
  expect(await update(first.after)).toMatchObject({ busy: false, answers: [{ text: "second" }] })
  add("synthetic")
  answer("third")
  stop()
  idle()
  const final = await update(first.after)
  expect(final.busy).toBe(false)
  expect(final.answers.map(a => a.text)).toEqual(["second", "third"])
  expect((await update()).answers.map(a => a.text)).toEqual(["first", "second", "third"])
  forms = [
    { id: "frm_auth", metadata: { kind: "auth" }, fields: [{ key: "url", type: "external" }] },
    { id: "frm_a", metadata: { kind: "question" }, fields: [
      { key: "q0", type: "string", title: "Release", description: "Which one?", custom: true,
        options: [{ value: "Patch", label: "Patch", description: "Bug fixes" }, { value: "Minor", label: "Minor" }] },
      { key: "q1", type: "multiselect", options: [] },
    ] },
  ]
  expect((await update(final.after)).question).toBe(null)
  active[sessionID] = { type: "running" }
  expect(await update(final.after)).toMatchObject({ busy: true, question: { id: "frm_a", fields: [
    { key: "q0", title: "Release", text: "Which one?", multiple: false,
      options: [{ value: "Patch", text: "Bug fixes" }, { value: "Minor", text: "" }] },
    { key: "q1", title: "", text: "", multiple: true, options: [] },
  ] } })
  delete active[sessionID]
  add("user")
  answer("unrelated")
  idle()
  expect((await update(final.after)).answers).toEqual([])
  add("user", { metadata: { voxpane: true } })
  answer("failed")
  add("idle", { outcome: "failed", error: { type: "provider", message: " Usage limit reached\n" } })
  expect((await update(final.after)).answers.at(-1)).toMatchObject({ id: messages.at(-1).id, text: "", error: "Usage limit reached" })
  expect((await readUpdate(client, sessionID, undefined, context.signal)).lastAnswerId).toBe(final.answers[1].id)
  await expect(update("missing")).rejects.toThrow("checkpoint")

  const checkpoint = messages.at(-1).id
  time = { busy: 5, idle: 4 }
  active[sessionID] = { type: "running" }
  forms = []
  add("user", { metadata: { voxpane: true } })
  answer("tool commentary")
  messages.at(-1).finish = "tool-calls"
  messages.at(-1).time.completed = messages.length * 1000
  expect(await update(checkpoint)).toMatchObject({ progress: [{ text: "tool commentary", at: 1000 }], after: checkpoint, answers: [] })
  answer("before background")
  messages.at(-1).finish = "stop"
  expect(await update(checkpoint)).toMatchObject({ progress: [{ text: "tool commentary", at: 1000 }], answers: [] })
  stop()
  const live = await update(checkpoint)
  expect(live).toMatchObject({ busy: true, progress: [], progressText: null, after: messages.at(-1).id, lastAnswerId: messages.at(-1).id,
    answers: [{ text: "before background", seconds: 3 }] })
  add("synthetic")
  answer("before queued prompt")
  stop()
  add("user", { metadata: { voxpane: true } })
  answer("after queued prompt")
  stop()
  const next = await update(live.after)
  expect(next.answers.map(a => [a.text, a.seconds])).toEqual([
    ["before queued prompt", 5], ["after queued prompt", 2],
  ])
  expect((await readUpdate(client, sessionID, undefined, context.signal)).lastAnswerId).toBe(next.after)
  idle()
  expect((await update(next.after)).answers).toEqual([])
  expect((await update(checkpoint)).answers).toEqual([...live.answers, ...next.answers])
})

test("the clock runs from the first message of a request to its answer", async () => {
  const id = "ses_clock"
  const begin = Date.now() - 200_000
  const messages = [], inbox = [], active = {}
  let jobs = [], time = {}
  const add = (type, second, fields) => messages.push({ type, id: `msg_${messages.length}`, time: { created: begin + second * 1000 }, ...fields })
  const ask = second => add("user", second, { metadata: { voxpane: true } })
  const answer = second => add("assistant", second - 1, { finish: "stop", model: { providerID: "test", id: "audio" },
    content: [{ type: "text", text: `${second}` }], time: { created: begin + (second - 1) * 1000, completed: begin + second * 1000 } })
  const client = {
    session: { get: async () => ({ ...voiceInfo(id), time }), active: async () => active,
      inbox: { list: async () => inbox }, form: { list: async () => [] } },
    message: { list: async () => ({ data: messages.toReversed(), cursor: {} }) },
    experimental: { job: { list: async () => jobs } },
  }
  const read = after => readUpdate(client, id, after, context.signal)
  // Seconds from the beginning of the test to the start of the clock
  const since = async after => ((await read(after)).since - begin) / 1000
  add("system", 0)
  ask(1)
  active[id] = { type: "running" }
  expect(await since("")).toBe(1)
  // Further messages before the answer don't matter.
  ask(5)
  expect(await since("")).toBe(1)
  answer(10)
  const interim = messages.at(-1).id
  add("idle", 10, { outcome: "succeeded" })
  delete active[id]
  jobs = [{ kind: "subagent", sessionID: id }]
  // The result of a background job belongs to the same request.
  expect(await since(messages.at(-1).id)).toBe(1)
  add("synthetic", 30, { metadata: { source: "subagent", state: "completed" } })
  active[id] = { type: "running" }
  expect(await since(interim)).toBe(1)
  answer(32)
  add("idle", 32, { outcome: "succeeded" })
  jobs = []
  delete active[id]
  let last = messages.at(-1).id
  expect((await read(last)).since).toBe(null)
  expect("since" in await read()).toBe(false)
  // A new request counts as soon as it is accepted.
  time = { idle: begin + 32_000 }
  inbox.push({ type: "user", delivery: "steer", time: { created: begin + 199_000 } })
  jobs = [{ kind: "subagent", sessionID: id }]
  expect(await since(last)).toBe(199)
  inbox.pop()
  jobs = []
  // So does one after an interruption or a failure, while an automation works on its own.
  ask(40)
  add("idle", 41, { outcome: "interrupted" })
  ask(50)
  answer(53)
  add("idle", 53, { outcome: "succeeded" })
  add("synthetic", 70, { metadata: { source: "automation" } })
  answer(74)
  const all = await read("")
  const seconds = answers => answers.map(a => [a.text, a.seconds])
  expect(seconds(all.answers)).toEqual([["10", 9], ["32", 31], ["53", 3], ["74", 4]])
  // The checkpoint of the client makes no difference.
  expect(seconds((await read(interim)).answers)).toEqual(seconds(all.answers.slice(1)))
  expect(withElapsed({ since: Date.now() + 5000 })).toEqual({ elapsed: 0 })
  expect(withElapsed({ since: begin }).elapsed).toBeGreaterThanOrEqual(200_000)
  expect(withElapsed({ since: null })).toEqual({ elapsed: null })
  expect(withElapsed({})).toEqual({})
})

test("trying again continues the voice request once, with its own clock and without approval prompts", async () => {
  const id = "ses_again", model = { providerID: "test", id: "audio" }
  const failed = { type: "idle", id: "msg_failed", outcome: "failed", time: { created: 2000 } }
  const messages = [{ type: "user", id: "msg_a", metadata: { voxpane: true }, time: { created: 1000 } }, failed]
  const inbox = []
  const synthetic = mock(async ({ id, text, metadata, delivery }) => {
    inbox.push({ type: "synthetic", id, delivery, payload: { text, metadata }, time: { created: Date.now() } })
  })
  const { handlers, hooks, dispose } = await location({}, { synthetic, context: async () => messages })
  service.session = { message: { get: async ({ messageID }) => messages.find(m => m.id === messageID) } }
  const client = {
    session: { get: async () => ({ ...voiceInfo(id), time: {} }), active: async () => ({}), inbox: { list: async () => inbox }, form: { list: async () => [] } },
    message: { list: async () => ({ data: messages.toReversed(), cursor: {} }) },
    experimental: { job: { list: async () => [] } },
  }
  const read = after => readUpdate(client, id, after, context.signal)
  try {
    expect((await read("msg_failed")).busy).toBe(false)
    await handlers.voice_retry({ sessionId: id, id: "msg_failed" }, context)
    expect(synthetic.mock.calls[0][0]).toMatchObject({ sessionID: id, id: "msg_failed_retry", delivery: "steer", text: expect.stringContaining("previous attempt failed") })
    // The window stays busy until the turn starts.
    expect((await read("msg_failed")).busy).toBe(true)
    const [{ payload }] = inbox.splice(0)
    messages.push({ type: "synthetic", id: "msg_failed_retry", ...payload, time: { created: 60_000 } })
    const event = { effect: "ask", action: "shell", sessionID: id }
    await hooks.evaluate(event)
    expect(event.effect).toBe("deny")
    messages.push({ type: "assistant", id: "msg_text", model, finish: "stop", content: [{ type: "text", text: "No view" }], time: { created: 61_000, completed: 63_000 } })
    const { answers } = await read("msg_failed")
    expect(answers).toMatchObject([{ id: "msg_text", text: "No view", seconds: 3 }])
    await handlers.voice_retry({ sessionId: id, id: "msg_text" }, context)
    expect(synthetic.mock.lastCall[0]).toMatchObject({ id: "msg_text_retry", text: expect.stringContaining("response format") })
    await expect(handlers.voice_retry({ sessionId: id, id: "msg_a" }, context)).rejects.toThrow("Nothing to try again")
    expect(synthetic).toHaveBeenCalledTimes(2)
  } finally {
    dispose()
    delete service.session
  }
})

test("only public commentary from the active voice turn appears as progress", async () => {
  const id = "ses_progress"
  const time = { busy: 10, idle: 5 }
  const forms = []
  const messages = []
  const client = {
    session: { ...idleSession, get: async () => ({ ...voiceInfo(id), time }),
      active: async () => time.busy > time.idle ? { [id]: { type: "running" } } : {},
      form: { list: async () => forms } },
    message: { list: async () => ({ data: messages.toReversed(), cursor: {} }) },
    experimental: { job: { list: async () => [{ kind: "subagent", sessionID: id }] } },
  }
  const add = (type, fields) => messages.push({ type, id: `msg_${messages.length}`, time: { created: messages.length * 1000 }, ...fields })
  const text = (text, phase) => ({ type: "text", text, native: { phase } })
  const tool = { type: "tool", state: { output: "tool result" } }
  const progress = async () => {
    const { progress, progressText } = await readUpdate(client, id, "", context.signal)
    // Voxpane 0.14.0 only knows the latest message.
    expect(progressText).toBe(progress.at(-1)?.text ?? null)
    return progress.map(p => [p.text, p.at])
  }
  add("user", { metadata: { voxpane: true } })
  add("assistant", { content: [text("still writing")] })
  expect(await progress()).toEqual([])
  add("assistant", { content: [text("Checking files", "commentary")] })
  expect(await progress()).toEqual([["Checking files", 2000]])
  add("assistant", { content: [text("Earlier"), text(" Testing… "), tool] })
  add("assistant", { content: [{ type: "reasoning", text: "private" }, tool] })
  add("assistant", { content: [text("final", "final_answer"), tool] })
  add("assistant", { content: [text("<view title=\"Example\">"), tool] })
  expect(await progress()).toEqual([["Checking files", 2000], ["Earlier", 3000], ["Testing…", 3000]])
  forms.push({ metadata: { kind: "question" }, id: "frm_q", fields: [] })
  expect(await progress()).toEqual([])
  forms.pop()
  time.idle = 11
  expect(await progress()).toEqual([])
  time.busy = 12
  add("idle", { outcome: "interrupted" })
  add("synthetic")
  expect(await progress()).toEqual([])
  add("assistant", { content: [text("Following up"), tool] })
  const followup = [["Following up", expect.any(Number)]]
  expect(await progress()).toEqual(followup)
  // Another recording belongs to the same request.
  add("user", { metadata: { voxpane: true } })
  expect(await progress()).toEqual(followup)
  add("user")
  add("assistant", { content: [text("Other conversation"), tool] })
  expect(await progress()).toEqual([])
})

test("only complete inline views supply a title", async () => {
  for (const { text, title } of await Bun.file(join(import.meta.dir, "responses.json")).json()) {
    expect(viewTitle(text)).toBe(title)
  }
})

const store = join(data, "voxpane/artifacts-v2")
const manifest = ({ sessionId, messageId }) =>
  Bun.file(join(store, "snapshots", sessionId, messageId + ".json")).json()

async function entry({ path, ...answer }) {
  const { directory, encoding, files } = await answerManifest(answer)
  expect(encoding).toBe("zstd")
  expect(directory).toBe(join(store, "objects"))
  const file = files.find(f => f.path === path)
  if (!file) throw Error("File not in snapshot")
  return { ...file, object: join(directory, file.hash.slice(0, 2), file.hash) }
}

async function readObject(input) {
  const { object, hash, size } = await entry(input)
  const bytes = Buffer.from(await Bun.zstdDecompress(await Bun.file(object).bytes()))
  expect(bytes.length).toBe(size)
  expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(hash)
  return bytes
}

test("CAS manifests survive edits, deletion and duplicate delivery", async () => {
  const { directory } = await scratch()
  const a = { sessionId: "ses_cas", messageId: "msg_a" }
  const b = { ...a, messageId: "msg_b" }
  const path = "video.bin"
  const file = join(directory, path)
  await writeFile(file, "first")
  await writeFile(join(directory, "__proto__"), "first")
  await writeFile(join(directory, "empty"), "")
  await Promise.all([createSnapshot(a, directory), createSnapshot(a, directory)])
  const original = await manifest(a)
  expect(original.version).toBe(2)
  const hash = new Bun.CryptoHasher("sha256").update("first").digest("hex")
  expect(original.files[path].hash).toBe(hash)
  expect(original.files.__proto__.hash).toBe(hash)
  expect((await readdir(join(store, "snapshots", a.sessionId)))).toEqual(["msg_a.json"])
  expect(await readObject({ ...a, path: "empty" })).toEqual(Buffer.alloc(0))
  await writeFile(file, "other")
  await createSnapshot(b, directory)
  expect((await manifest(b)).files[path].hash).not.toBe(hash)
  await rm(directory, { recursive: true })
  expect((await readObject({ ...a, path })).toString()).toBe("first")
  expect((await readObject({ ...b, path })).toString()).toBe("other")
})

test("history and live updates include only the returned answers' immutable file metadata", async () => {
  const { directory } = await scratch()
  const sessionId = "ses_history"
  const model = { providerID: "test", id: "audio" }
  const messages = [{ type: "user", metadata: { voxpane: true }, time: { created: 0 } }]
  const expected = []
  for (const id of ["msg_a", "msg_b"]) {
    const input = { sessionId, messageId: id }
    await writeFile(join(directory, "image.png"), id)
    await createSnapshot(input, directory)
    const { hash, size } = (await manifest(input)).files["image.png"]
    expected.push({ directory: join(store, "objects"), encoding: "zstd", files: [{ path: "image.png", hash, size }] })
    messages.push({ type: "assistant", id, model, finish: "stop", time: { created: 1, completed: 2 },
      content: [{ type: "text", text: `<view title="Image"><img src="image.png"></view>` }] })
  }
  const client = {
    session: { ...idleSession, get: async () => ({ ...voiceInfo(sessionId), model, time: {} }) },
    message: { list: async () => ({ data: messages.toReversed(), cursor: {} }) },
    experimental: { job: { list: async () => [] } },
  }
  const update = after => readUpdate(client, sessionId, after, context.signal)
  expect((await update("")).answers.map(a => a.manifest)).toEqual(expected)
  expect((await update("msg_a")).answers.map(a => a.manifest)).toEqual(expected.slice(1))
  expect((await update(undefined)).answers).toBeUndefined()
  await rm(join(store, "snapshots", sessionId, "msg_a.json"))
  expect((await update("")).answers.map(a => a.manifest)).toEqual([null, expected[1]])
})

test("every file gets one storage layer and manifests of earlier releases stay readable", async () => {
  const { directory } = await scratch()
  const id = { sessionId: "ses_zstd", messageId: "msg_a" }
  const path = "file.zst"
  const bytes = Buffer.from(await Bun.zstdCompress(Buffer.from("already compressed")))
  await writeFile(join(directory, path), bytes)
  await createSnapshot(id, directory)
  expect(await readObject({ ...id, path })).toEqual(bytes)
  const file = message => join(store, "snapshots", id.sessionId, message + ".json")
  const snapshot = await manifest(id)
  await writeFile(file("msg_invalid"), JSON.stringify({ ...snapshot, version: 1 }))
  await expect(answerManifest({ ...id, messageId: "msg_invalid" })).rejects.toThrow("Unsupported artifact manifest")
  Object.assign(snapshot.files[path], { zstdSize: 1, stamp: "1:2:3" })
  await writeFile(file("msg_old"), JSON.stringify(snapshot))
  expect(await answerManifest({ ...id, messageId: "msg_old" })).toEqual(await answerManifest(id))
  // Never reference a damaged object again.
  await truncate((await entry({ ...id, path })).object, 0)
  await expect(createSnapshot({ ...id, messageId: "msg_b" }, directory)).rejects.toThrow("Damaged artifact")
})

test("large files are stored as immutable objects within the snapshot budget", async () => {
  const { directory } = await scratch()
  const id = { sessionId: "ses_range", messageId: "msg_a" }
  const path = "large.bin"
  const MiB = 1024 * 1024
  const bytes = Buffer.alloc(17 * MiB + 3)
  for (let i = 0; i < bytes.length; i += MiB) bytes[i] = i / MiB
  await writeFile(join(directory, path), bytes)
  await createSnapshot(id, directory)
  expect((await readObject({ ...id, path })).equals(bytes)).toBe(true)
  expect(Bun.file((await entry({ ...id, path })).object).size).toBeLessThan(MiB)
  await truncate(join(directory, path), 512 * MiB + 1)
  const next = { ...id, messageId: "msg_b" }
  await expect(createSnapshot(next, directory)).rejects.toThrow("512 MiB")
  await expect(manifest(next)).rejects.toThrow()
  await truncate(join(directory, path), 1)
  await link(join(directory, path), join(directory, "alias"))
  await expect(createSnapshot(next, directory)).rejects.toThrow("Linked")
  await expect(manifest(next)).rejects.toThrow()
})

test("voice_send delivers audio alone without staging attachments or archiving the recording", async () => {
  const workspace = await scratch()
  const sessionId = "ses_audio"
  let model = audio
  const get = async () => ({ ...voiceInfo(sessionId), location: workspace, model })
  const session = await location({}, { get }, models, workspace.directory)
  let event
  const rpc = await location({}, { get, prompt: async ({ sessionID, id, files, text, metadata, delivery }) => {
    expect(sessionID).toBe(sessionId)
    expect(delivery).toBe("steer")
    expect(files).toEqual([{ name: "question.ogg", uri: "data:audio/ogg;base64,T2dnUw==" }])
    event = { sessionID, messageID: id, prompt: { files, text }, metadata }
    await session.hooks.prompt(event)
    return { id }
  } }, models, "/root", "default")
  try {
    const input = { sessionId, id: "msg_audio", listener: "test/fast#low", ogg, files: [] }
    expect(await rpc.handlers.voice_send(input, context)).toEqual({ messageId: input.id, attachments: [] })
    expect(event.prompt.text).toBe("[Voxpane]")
    expect(event.metadata).toEqual({ voxpane: true, voxpaneFallbackListener: "test/fast#low" })
    // An unavailable listener does not stop native audio.
    for (const listener of ["", "test/gone"]) {
      await rpc.handlers.voice_send({ ...input, listener }, context)
      expect(event.metadata).toEqual({ voxpane: true, voxpaneFallbackListener: "test/fast" })
    }
    model = textModel
    event = undefined
    for (const listener of ["", "test/gone", "test/text", "test/fast#max"]) {
      await expect(rpc.handlers.voice_send({ ...input, listener }, context)).rejects.toThrow("Unavailable listening model")
    }
    expect(event).toBeUndefined()
    const reply = { ...input, id: "msg_reply", question: "Continue?" }
    expect(await rpc.handlers.voice_send(reply, context)).toEqual({ messageId: reply.id, attachments: [] })
    expect(event.metadata.voxpaneListener).toBe(reply.listener)
    expect(event.prompt.text).toBe(`[Voxpane] Listen to ${reply.id}.\nAnswers your question: "Continue?"`)
    expect(await readdir(workspace.directory)).toEqual([])
    expect(await Bun.file(join(store, "snapshots", sessionId, `${input.id}.json`)).exists()).toBe(false)
  } finally { rpc.dispose(); session.dispose() }
})

test("voice_send requires a verified audio route before accepting a recording during a catalog gap", async () => {
  const workspace = await scratch()
  const sessionId = "ses_gap"
  const input = { sessionId, id: "msg_gap", listener: "test/fast#low", ogg,
    files: [{ name: "note.txt", data: await part("a") }] }
  let catalog = []
  let model = textModel
  const prompt = mock(async ({ id }) => ({ id }))
  const { handlers, dispose } = await location({}, {
    get: async () => ({ ...voiceInfo(sessionId), location: workspace, model }), prompt,
  }, { list: async () => ({ data: catalog }) }, "/root", "default")
  try {
    await expect(handlers.voice_send(input, context)).rejects.toThrow("Unavailable listening model")
    catalog = [{ ...audio, enabled: false }]
    await expect(handlers.voice_send(input, context)).rejects.toThrow("Unavailable listening model")
    expect(prompt).not.toHaveBeenCalled()
    expect(await readdir(workspace.directory)).toEqual([])

    // The target is still missing, but the client can retry with the same ID and a working listener.
    catalog = [audio]
    expect((await handlers.voice_send(input, context)).messageId).toBe(input.id)
    expect(prompt.mock.calls[0][0].metadata).toEqual({ voxpaneListener: input.listener, voxpanePaths: ["attachments/note.txt"] })
    model = { ...audio, variant: "low" }
    await handlers.voice_send({ ...input, id: "msg_native", files: [], listener: "test/gone" }, context)
    expect(prompt.mock.calls[1][0].metadata).toEqual({ voxpaneFallbackListener: "test/fast#low" })
  } finally { dispose() }
})

test("region labels follow the final attachment paths in native and listening prompts", async () => {
  const workspace = await scratch()
  const sessionId = "ses_regions"
  let event
  const { handlers, hooks, dispose } = await location({}, {
    get: async () => ({ ...voiceInfo(sessionId), location: workspace, model: audio }),
    prompt: async ({ sessionID, id, files, text, metadata }) => {
      event = { sessionID, messageID: id, prompt: { files, text }, metadata }
      await hooks.prompt(event)
      return { id }
    },
  }, { list: async () => ({ data: [audio] }) }, workspace.directory)
  try {
    const file = { name: "region-1.png", data: await part("a") }
    const region = { ...file, region: true }
    await handlers.voice_send({ sessionId, id: "msg_regions", listener: "", ogg, files: [file, region, region] }, context)
    const paths = "\nAttachments:\n- attachments/region-1.png" +
      "\n- attachments/region-1-2.png (User-selected region of your response)" +
      "\n- attachments/region-1-3.png (User-selected region of your response)"
    expect(event.prompt.text).toBe("[Voxpane]" + paths)
    const replay = { sessionID: sessionId, model: textModel, tools: {}, messages: [
      { role: "user", id: event.messageID, metadata: { ...event.metadata, voxpaneListener: "test/fast" } },
    ] }
    await hooks.context(replay)
    expect(replay.messages[0].content[0].text.endsWith(paths)).toBe(true)
  } finally { dispose() }
})

test("input originals precede delivery and survive edits", async () => {
  const workspace = await scratch()
  const sessionId = "ses_upload"
  const output = { sessionId, messageId: "msg_before" }
  await writeFile(join(workspace.directory, "answer"), "previous")
  await createSnapshot(output, workspace.directory)
  let prompt
  let prompts = 0
  const { handlers, hooks, dispose } = await location({}, {
    get: async () => ({ ...voiceInfo(sessionId), location: workspace, model: textModel }),
    prompt: async ({ sessionID, id, files, text, metadata }) => {
      expect(files).toEqual([{ name: "question.ogg", uri: "data:audio/ogg;base64,T2dnUw==" }])
      expect((await readdir(workspace.directory)).sort()).toEqual(["answer", "attachments"])
      if (prompts && prompts--) return { id }
      expect((await readObject({ sessionId, messageId: id, path: "attachments/a_b.txt" })).toString()).toBe("b")
      prompt = { sessionID, messageID: id, prompt: { files, text }, metadata }
      await hooks.prompt(prompt)
      return { id }
    },
  }, models, workspace.directory)
  try {
    const { messageId, attachments } = await handlers.voice_send({
      sessionId, id: "msg_upload", listener: "test/fast", ogg,
      files: [{ name: "../a b.txt", data: await part("b") }, { name: "a_b.txt", data: await part("c") }],
    }, context)
    const input = { sessionId, messageId }
    const original = await manifest(input)
    // A client that missed the response sends the same message again.
    const repeated = { sessionId, id: "msg_again", listener: "test/fast", ogg, files: [{ name: "a b.txt", data: await part("b") }] }
    prompts = 2
    const first = await handlers.voice_send(repeated, context)
    expect(first.messageId).toBe("msg_again")
    expect(await handlers.voice_send(repeated, context)).toEqual(first)
    await rm(join(workspace.directory, first.attachments[0].path))
    expect(attachments).toEqual(["attachments/a_b.txt", "attachments/a_b-2.txt"].map(path => ({
      path, hash: original.files[path].hash, size: 1,
    })))
    expect(Object.keys(original.files)).toEqual(["attachments/a_b.txt", "attachments/a_b-2.txt"])
    const paths = "\nAttachments:\n- attachments/a_b.txt\n- attachments/a_b-2.txt"
    expect(prompt.prompt.text.endsWith(paths)).toBe(true)
    const event = { sessionID: sessionId, model: textModel, tools: {}, messages: [{ role: "user", id: messageId, metadata: prompt.metadata }] }
    await hooks.context(event)
    expect(event.messages[0].content[0].text).toBe(prompt.prompt.text)
    const native = { sessionID: sessionId, messageID: messageId,
      prompt: { text: "[Voxpane]", files: prompt.prompt.files }, metadata: { voxpanePaths: prompt.metadata.voxpanePaths } }
    await hooks.prompt(native)
    expect(native.prompt.text).toBe("[Voxpane]" + paths)
    await writeFile(join(workspace.directory, "attachments/a_b.txt"), "edited")
    const after = { sessionId, messageId: "msg_after" }
    await createSnapshot(after, workspace.directory)
    const { files } = await manifest(after)
    expect(files["attachments/a_b-2.txt"].hash).toBe(original.files["attachments/a_b-2.txt"].hash)
    expect((await readObject({ ...input, path: "attachments/a_b.txt" })).toString()).toBe("b")
    await hooks.prompt({ sessionID: sessionId, messageID: "msg_ogg",
      prompt: { text: "[Voxpane]", files: prompt.prompt.files } })
    await expect(manifest({ sessionId, messageId: "msg_ogg" })).rejects.toThrow()
  } finally { dispose() }
})

test("voice_send names missing parts before accepting a message and joins them afterwards", async () => {
  const workspace = await scratch()
  const sessionId = "ses_parts"
  const prompt = mock(async ({ id }) => ({ id }))
  const { handlers, dispose } = await location({}, {
    get: async () => ({ ...voiceInfo(sessionId), location: workspace, model: audio }), prompt,
    list: async () => ({ data: [], cursor: {} }),
  })
  const hash = sha256
  try {
    await rm(uploads, { recursive: true })
    expect((await handlers.models({}, context)).uploads).toBe(uploads)
    expect((await stat(uploads)).mode & 0o777).toBe(0o700)
    const put = (text, name = hash(text)) => writeFile(join(uploads, name), text)
    const input = { sessionId, id: "msg_parts", listener: "", ogg: [hash("Ogg"), hash("S")],
      files: [{ name: "a.txt", data: [hash("a"), hash("b"), hash("a")] }, { name: "empty", data: [] }, { name: "c", data: await part("c") }] }
    await put("S")
    await put("b")
    // A damaged part counts as missing.
    await put("damaged", hash("a"))
    expect(await handlers.voice_send(input, context)).toEqual({ missing: [hash("Ogg"), hash("a")] })
    expect(prompt).not.toHaveBeenCalled()
    expect(await readdir(workspace.directory)).toEqual([])

    await put("Ogg")
    await put("a")
    const sent = await handlers.voice_send(input, context)
    expect(prompt.mock.calls[0][0].files).toEqual([{ name: "question.ogg", uri: "data:audio/ogg;base64,T2dnUw==" }])
    expect(sent.attachments.map(({ path, hash }) => [path, hash])).toEqual([
      ["attachments/a.txt", hash("aba")], ["attachments/empty", hash("")], ["attachments/c", hash("c")],
    ])
    // The response can be lost. The parts are still there until they expire.
    expect(await handlers.voice_send(input, context)).toEqual(sent)
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
    await utimes(join(uploads, hash("Ogg")), old, old)
    await handlers.models({}, context)
    expect((await readdir(uploads)).sort()).toEqual([hash("S"), hash("a"), hash("b"), hash("c")].sort())
    await part("OggS")
  } finally { dispose() }
})

test("inputs and answers serialize by session only, including after a rejected write", async () => {
  const workspace = await scratch()
  const other = await scratch()
  const sessionId = "ses_lock"
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { handlers, dispose } = await location({}, {
    get: async () => ({ ...voiceInfo(sessionId), location: workspace, model: audio }),
    prompt: async () => { entered.resolve(); await release.promise; throw Error("Rejected") },
  })
  const sending = handlers.voice_send({ sessionId, id: "msg_lock", listener: "", ogg, files: [{ name: "f", data: [] }] }, context)
  try {
    await entered.promise
    const after = { sessionId, messageId: "msg_next" }
    const pending = createSnapshot(after, workspace.directory)
    await writeFile(join(other.directory, "f"), "a")
    await createSnapshot({ sessionId: "ses_other", messageId: "msg_other" }, other.directory)
    await expect(manifest(after)).rejects.toThrow()
    release.resolve()
    await expect(sending).rejects.toThrow("Rejected")
    await pending
    expect((await manifest(after)).files["attachments/f"].size).toBe(0)
  } finally { release.resolve(); dispose() }
})

test("the 64 MiB attachment limit is cumulative and excludes the recording", async () => {
  const workspace = await scratch()
  const sessionId = "ses_attachment_limit"
  const prompt = mock(async ({ id }) => ({ id }))
  const { handlers, dispose } = await location({}, {
    get: async () => ({ ...voiceInfo(sessionId), location: workspace, model: audio }), prompt,
  })
  // Repeating one part cannot get around the limit.
  const data = await part(Buffer.alloc(16 * 1024 * 1024))
  const files = Array.from({ length: 4 }, (_, i) => ({ name: `${i}.bin`, data }))
  const send = files => handlers.voice_send({ sessionId, id: "msg_limit", listener: "", ogg, files }, context)
  try {
    await expect(send([...files, { name: "extra", data: await part("b") }])).rejects.toThrow("Upload too large")
    expect(await readdir(workspace.directory)).toEqual([])
    await send(files)
    expect(prompt).toHaveBeenCalledTimes(1)
  } finally { dispose() }
})

test("uploads refuse linked folders before delivery", async () => {
  const workspace = await scratch()
  const sessionId = "ses_invalid"
  const prompt = mock()
  const { handlers, dispose } = await location({}, {
    get: async () => ({ ...voiceInfo(sessionId), location: workspace, model: audio }), prompt,
  })
  const input = { sessionId, id: "msg_invalid", listener: "", ogg, files: [{ name: "f", data: await part("a") }] }
  try {
    const other = await scratch()
    await symlink(other.directory, join(workspace.directory, "attachments"))
    await expect(handlers.voice_send(input, context)).rejects.toThrow()
    expect(await readdir(other.directory)).toEqual([])
    expect(prompt).not.toHaveBeenCalled()
  } finally { dispose() }
})

test("idle publishes immutable voice artifacts and confines reads to the requested tree", async () => {
  const sessionId = "ses_test"
  const { directory: workspace } = await scratch()
  const snapshot = { sessionId, messageId: "msg_a" }
  const rename = mock(async () => {})
  service.session = { update: rename }
  const user = { type: "user", metadata: { voxpane: true } }
  const assistant = { type: "assistant", id: snapshot.messageId, finish: "stop", time: { completed: 1 }, content: [
    { type: "text", text: `<resume sessionId="ses_other" />\n<view title="Test" size="large"><a href="index.html">Open</a></view>` },
  ] }
  let messages = [user, assistant]
  listMessages.mockImplementation(async ({ type }) => ({ data: [type === "user" ? user : messages.at(-1)] }))
  const info = { ...voiceInfo(sessionId), title: "Voxpane voice question" }
  const { hooks, handlers, dispose } = await location({}, { context: async () => messages, get: async () => info }, {}, workspace)
  const idle = () => hooks["experimental.idle"]({ sessionID: sessionId })
  const read = (path, messageId = snapshot.messageId) =>
    readObject({ sessionId, messageId, path })
  try {
    await mkdir(join(workspace, "assets"), { recursive: true })
    await writeFile(join(data, "private.txt"), "private")
    await writeFile(join(workspace, "index.html"), "first")
    await writeFile(join(workspace, "notes.txt"), "also published")
    await writeFile(join(workspace, "assets/image.png"), Buffer.from([0, 255, 1]))
    const step = first => hooks["experimental.step"]({ sessionID: sessionId, first })
    await step(true)
    assistant.finish = "tool-calls"
    await step(false)
    expect(rename).not.toHaveBeenCalled()
    await expect(read("index.html")).rejects.toThrow()
    assistant.finish = "stop"
    await step(false)
    expect(rename).toHaveBeenCalledWith({ sessionID: sessionId, title: "Test", metadata: { ...info.metadata, voxpaneViewTitle: "Test" } })
    Object.assign(info, rename.mock.calls[0][0])
    expect((await read("index.html")).toString()).toBe("first")
    await writeFile(join(workspace, "index.html"), "second")
    await idle()
    assistant.id = "msg_b"
    assistant.content[0].text = '<view title="Next">Second</view>'
    messages = [{ type: "compaction" }, assistant]
    await idle()
    expect((await read("index.html")).toString()).toBe("first")
    expect((await read("index.html", "msg_b")).toString()).toBe("second")
    expect(rename.mock.calls[1][0].title).toBe("Next")
    info.title = "My manual title"
    assistant.id = "msg_manual"
    await idle()
    expect(rename).toHaveBeenCalledTimes(2)
    expect(await read("assets/image.png")).toEqual(Buffer.from([0, 255, 1]))
    expect((await read("notes.txt")).toString()).toBe("also published")
    await expect(read("../private.txt")).rejects.toThrow()
    await expect(read("private.txt")).rejects.toThrow()
    await expect(read("index.html", "msg_a:other")).rejects.toThrow()
    await symlink("../private.txt", join(workspace, "link"))
    assistant.id = "msg_c"
    await idle()
    await expect(read("index.html", "msg_c")).rejects.toThrow()
  } finally {
    delete service.session
    dispose()
  }
})

test("compacted inline answers follow delivered voice prompts across background wakes", async () => {
  const sessionId = "ses_compacted"
  const { directory } = await scratch()
  await writeFile(join(directory, "logo.svg"), "<svg/>")
  await writeFile(join(directory, "index.html"), "manual")
  const assistant = { type: "assistant", id: "msg_inline", finish: "stop", time: { completed: 1 }, content: [{ type: "text", text: '<view title="Logo"><img src="logo.svg"></view>' }] }
  const messages = [{ type: "compaction" }, assistant]
  const { hooks, handlers, dispose } = await location({}, { context: async () => messages }, {}, directory)
  const idle = () => hooks["experimental.idle"]({ sessionID: sessionId })
  const file = (path = "logo.svg") => readObject({ sessionId, messageId: assistant.id, path })
  listMessages.mockReset()
  let users = [{ type: "user", metadata: { voxpane: true } }]
  listMessages.mockImplementation(async ({ type }) => ({ data: type === "user" ? users : [messages.at(-1)] }))
  try {
    await hooks.prompt({ sessionID: sessionId, prompt: { text: "queued manual input" } })
    await idle()
    expect(listMessages).toHaveBeenCalledWith({ sessionID: sessionId, order: "desc", limit: 1 }, mediaRefs)
    expect(listMessages).toHaveBeenCalledWith({ sessionID: sessionId, type: "user", order: "desc", limit: 1 }, mediaRefs)
    expect((await file()).toString()).toBe("<svg/>")
    messages.splice(1, 0, { type: "idle" }, { type: "synthetic" })
    assistant.id = "msg_background"
    await idle()
    expect((await file()).toString()).toBe("<svg/>")
    users = [{ type: "user", metadata: { voxpane: false } }]
    assistant.id = "msg_manual_inline"
    await idle()
    await expect(file()).rejects.toThrow()
    assistant.content[0].text = '<view src="index.html"/>'
    assistant.id = "msg_manual_file"
    await idle()
    await expect(file("index.html")).rejects.toThrow()
    users = []
    assistant.id = "msg_missing"
    await idle()
    await expect(file()).rejects.toThrow()
  } finally {
    dispose()
  }
})

// Each location loads the plugin independently, as in OpenCode.
async function location(options = {}, session = {}, model = models, directory = "/workspace", projectID = "scratch-test") {
  const handlers = {}
  const tools = {}
  const hooks = {}
  const dispose = await plugin.setup({
    options, location: { directory, project: { id: projectID } }, model,
    session: { get: async ({ sessionID }) => voiceInfo(sessionID), instructions: { entry: { put: mock(async () => {}) } }, ...session, hook: (name, callback) => { hooks[name] = callback } },
    permission: { hook: (name, callback) => { hooks[name] = callback } },
    tool: { transform: callback => callback({ add: tool => { tools[tool.name] = tool } }) },
    rpc: { register: (definition, callbacks) => {
      for (const [name, { input, output }] of Object.entries(definition.methods)) {
        handlers[name] = async (value, ctx) => {
          const result = await callbacks[name](await validate(input, value), ctx)
          return validate(output, result)
        }
      }
    } },
  })
  return { handlers, tools, hooks, dispose: () => dispose?.() }
}

const capabilities = { input: ["audio"], output: ["text"], tools: true }
const audio = {
  providerID: "test", id: "fast", name: "Fast", enabled: true, type: "chat", variants: [{ id: "low" }],
  package: "@opencode/ai/providers/openai-compatible", capabilities,
}
const textModel = { ...audio, id: "text", capabilities: { ...capabilities, input: ["text"] } }
const models = { list: async () => ({ data: [audio, textModel] }) }

test("clients can check the version before anything else", async () => {
  const { handlers, dispose } = await location()
  try {
    const { version } = await Bun.file(join(import.meta.dir, "../plugin/voxpane/package.json")).json()
    expect(await handlers.version({}, {})).toEqual({ version })
  } finally { dispose() }
})

test("create_session inherits OpenCode permissions and scopes popup instructions to marked turns", async () => {
  const put = mock(async () => {})
  const session = {
    create: mock(async ({ id, location }) => {
      expect((await stat(location.directory)).isDirectory()).toBeTrue()
      return { id }
    }),
    instructions: { entry: { put } },
    prompt: mock(async () => {}),
    update: mock(async () => {}),
  }
  const model = "test/fast#low"
  const { handlers, dispose } = await location({}, session, { list: async () => ({ data: [audio] }) })
  try {
    const first = await scratch()
    const { sessionId } = await handlers.create_session({ location: first, model }, context)
    expect(sessionId).toMatch(/^ses_[a-z0-9-]+$/)
    expect(session.create.mock.calls[0][0]).toMatchObject({
      id: sessionId, location: first, metadata: { voxpane: { voiceSessionID: sessionId } },
      model: { providerID: "test", id: "fast", variant: "low" },
    })
    expect(session.create.mock.calls[0][0].permissions).toBeUndefined()
    expect(put).toHaveBeenCalledWith({ sessionID: sessionId, key: "voxpane", value: expect.stringContaining("[Voxpane]") }, context)
    expect(put.mock.calls[0][0].value).toContain("Prefer Tailwind CSS v4 utilities for styling.")
    expect(put.mock.calls[0][0].value).toContain("Link additional HTML pages")
    expect(put.mock.calls[0][0].value).toContain("PDF links open in the built-in viewer. A view containing only a PDF link displays the PDF directly.")
    expect(put.mock.calls[0][0].value).not.toContain("<view src=")
    expect(put.mock.calls[0][0].value).toContain('<view title="..." size="large">HTML</view>')
    expect(put.mock.calls[0][0].value).not.toContain("<rename")
    expect(session.update.mock.calls).toEqual([[{ sessionID: sessionId, archived: true }, context]])
    const folders = []
    for (let i = 0; i < 2; i++) {
      await handlers.create_session({ model }, context)
      const { directory } = session.create.mock.lastCall[0].location
      expect(directory).toStartWith(join(data, "opencode/scratch/"))
      expect((await stat(directory)).mode & 0o777).toBe(0o700)
      folders.push(directory)
    }
    expect(folders[0]).not.toBe(folders[1])
    session.create.mockClear()
    const secondLocation = await scratch()
    const { sessionId: second } = await handlers.create_session({ location: secondLocation, model }, context)
    expect(second).not.toBe(sessionId)
    expect(session.create.mock.calls[0][0].location).toEqual(secondLocation)
    await writeFile(join(first.directory, "index.html"), "existing")
    for (const invalid of [first, { directory: data }, { directory: `${secondLocation.directory}/../${crypto.randomUUID()}` }]) {
      await expect(handlers.create_session({ location: invalid, model }, context)).rejects.toThrow("scratch directory")
    }
    put.mockRejectedValueOnce(new Error("instructions unavailable"))
    await expect(handlers.create_session({ location: await scratch(), model }, context)).rejects.toThrow("instructions unavailable")
    expect(session.prompt).not.toHaveBeenCalled()
  } finally {
    dispose()
  }
})

test("only original Voxpane scratch sessions can use voice tools and publish files", async () => {
  const regular = await location({}, {}, {}, "/workspace", "regular")
  expect(regular.tools.listen).toBeUndefined()
  expect(regular.hooks.prompt).toBeUndefined()
  regular.dispose()
  for (const item of [{ id: "manual", projectID: "scratch-test" }, { ...voiceInfo("parent"), id: "child" },
    { ...voiceInfo("fork"), fork: {} }, { ...voiceInfo("child"), parentID: "parent" }]) {
    const { hooks, tools, dispose } = await location({}, { get: async () => item })
    try {
      const event = { sessionID: item.id, tools: { ...tools } }
      await hooks.context(event)
      expect(event.tools.listen).toBeUndefined()
      await expect(tools.listen.execute({ id: "test" }, event)).rejects.toThrow("Voxpane session")
      await hooks["experimental.idle"](event)
    } finally {
      dispose()
    }
  }
})

test("voice turns deny approval prompts and preserve question permissions, manual turns and forks", async () => {
  const get = async ({ sessionID }) => ({ ...voiceInfo("original"), id: sessionID })
  const messages = []
  const context = mock(async () => messages)
  const { hooks, dispose } = await location({}, { context, get })
  const check = async (effect, action = "shell", sessionID = "original") => {
    const event = { effect, action, sessionID }
    await hooks.evaluate(event)
    return event.effect
  }
  try {
    const prompt = { text: "[Voxpane]", files: [{ name: "question.wav" }] }
    const event = { prompt, sessionID: "original", metadata: { existing: 1 } }
    await hooks.prompt(event)
    expect(event.metadata).toEqual({ existing: 1, voxpane: true })
    messages.push({ type: "user", metadata: event.metadata }, { type: "assistant" })
    expect(await check("allow")).toBe("allow")
    expect(context).not.toHaveBeenCalled()
    expect(await check("ask")).toBe("deny")
    expect(await check("ask", "read")).toBe("deny")
    expect(await check("allow", "question")).toBe("allow")
    expect(await check("ask", "question")).toBe("ask")
    expect(await check("deny", "question")).toBe("deny")
    const spoken = { sessionID: "original", prompt: { ...prompt, text: "[Voxpane]" }, metadata: { voxpaneQuestion: 'Push "now"?' } }
    await hooks.prompt(spoken)
    expect(spoken.metadata.voxpane).toBe(true)
    expect(spoken.prompt.text).toBe('[Voxpane]\nAnswers your question: "Push \\"now\\"?"')
    const manual = { sessionID: "original", prompt: { text: "Queued manual prompt" } }
    await hooks.prompt(manual)
    expect(manual.metadata.voxpane).toBe(false)
    expect(await check("ask")).toBe("deny")
    messages.push({ type: "idle" })
    expect(await check("ask")).toBe("ask")
    messages.splice(0, messages.length, { type: "compaction" })
    listMessages.mockReset()
    listMessages.mockResolvedValueOnce({ data: messages, cursor: { next: "older" } })
      .mockResolvedValueOnce({ data: [{ type: "user", metadata: event.metadata }], cursor: { next: "unused" } })
      .mockResolvedValueOnce({ data: [{ type: "idle" }, { type: "user", metadata: event.metadata }], cursor: { next: "unused" } })
    expect(await check("ask")).toBe("deny")
    expect(await check("ask")).toBe("ask")
    expect(listMessages).toHaveBeenCalledTimes(3)
    for (const [, options] of listMessages.mock.calls) expect(options.headers).toEqual(mediaRefs.headers)
    messages.push({ type: "user", metadata: manual.metadata })
    expect(await check("ask")).toBe("ask")
    expect(await check("allow", "question")).toBe("allow")
    expect(await check("ask", "read", "fork")).toBe("ask")
    const other = { sessionID: "other", prompt }
    await hooks.prompt(other)
    expect(other.metadata).toBeUndefined()
  } finally {
    dispose()
  }
})

test("models name their audio support and are validated at session creation", async () => {
  const workspace = await scratch()
  const session = {
    create: mock(async ({ id }) => ({ id })),
    instructions: { entry: { put: mock(async () => {}) } },
    list: async () => ({ data: [], cursor: {} }),
    update: mock(async () => {}),
  }
  const list = mock(async () => ({ data: [
    audio, { ...audio, id: "disabled", enabled: false }, { ...audio, id: "image", type: "image" },
    { ...audio, id: "old", status: "deprecated" },
    { ...audio, id: "default", capabilities: { ...capabilities, input: ["text", "image"] } },
    { ...audio, id: "no-tools", capabilities: { ...capabilities, tools: false } },
    { ...audio, id: "no-text", capabilities: { ...capabilities, output: ["audio"] } },
    { ...audio, id: "new", type: undefined, package: "unknown", variants: [] },
  ] }))
  const { handlers, dispose } = await location({}, session, { list })
  try {
    const fast = { id: "test/fast", name: "Fast", variants: ["low"] }
    const native = { id: "test/new", name: "Fast", variants: [] }
    const text = { id: "test/default", name: "Fast", variants: ["low"] }
    expect(await handlers.models({}, context)).toEqual({ recent: [], uploads: join(data, "voxpane/uploads"), models: [
      { ...fast, audio: true }, { ...text, audio: false }, { ...native, audio: true },
    ] })
    expect(list).toHaveBeenCalledWith({ location: expect.objectContaining({ directory: "/workspace" }), types: ["chat"] }, context)
    for (const model of [undefined, "", "bad", "test/fast#max", "test/default#max", "test/disabled", "test/image", "test/old", "test/no-tools", "test/no-text", "other/unknown"]) {
      await expect(handlers.create_session({ location: workspace, model }, context)).rejects.toThrow()
    }
    expect(session.create).not.toHaveBeenCalled()
    expect(await readdir(workspace.directory)).toEqual([])
    await handlers.create_session({ location: workspace, model: "test/fast#low" }, context)
    expect(session.create.mock.calls[0][0].model).toEqual({ providerID: "test", id: "fast", variant: "low" })
    await handlers.create_session({ location: workspace, model: "test/default" }, context)
    expect(session.create.mock.calls[1][0].model.id).toBe("default")
    // OpenCode 2.7 returns an empty list for a location it has only just loaded.
    for (const [input] of list.mock.calls) expect(input.location.directory).toBe("/workspace")
  } finally {
    dispose()
  }
})

test("recent models of voice conversations are found across pages, including one with audio input", async () => {
  const chat = id => ({ ...audio, id })
  const text = id => ({ ...textModel, id })
  const voice = (id, model, variant) => ({ ...voiceInfo(id), model: { providerID: "test", id: model, variant } })
  const pages = {
    first: { data: [
      { ...voice("ses_0", "e", "low"), projectID: "project" }, { ...voice("ses_1", "e", "low"), parentID: "ses_0" },
      voiceInfo("ses_2"), voice("ses_3", "a", "low"), voice("ses_4", "a"), voice("ses_5", "gone", "low"), voice("ses_6", "b", "default"),
    ], cursor: { next: "second" } },
    second: { data: [voice("ses_7", "c", "low"), voice("ses_8", "d"), voice("ses_9", "e", "low"), voice("ses_10", "f")], cursor: { next: "third" } },
  }
  const list = mock(async ({ cursor = "first" }) => pages[cursor])
  let available = ["a", "b", "c", "d", "e", "f"].map(chat)
  const { handlers, dispose } = await location({}, { list }, { list: async () => ({ data: available }) })
  const recent = async () => (await handlers.models({}, context)).recent
  try {
    expect(await recent()).toEqual(["test/a#low", "test/b", "test/c#low", "test/d"])
    expect(list.mock.calls.map(([input]) => input)).toEqual([{ limit: 200, order: "desc" }, { limit: 200, cursor: "second" }])
    // The search continues until it finds a model that can listen for the others.
    available = [...["a", "b", "c", "d"].map(text), chat("e"), chat("f")]
    expect(await recent()).toEqual(["test/a#low", "test/b", "test/c#low", "test/d", "test/e#low"])
    // With fewer models the search ends with the history, or after a fixed number of pages.
    pages.second = { data: [], cursor: {} }
    expect(await recent()).toEqual(["test/a#low", "test/b"])
    pages.second = { data: [], cursor: { next: "second" } }
    list.mockClear()
    expect(await recent()).toEqual(["test/a#low", "test/b"])
    expect(list).toHaveBeenCalledTimes(5)
  } finally {
    dispose()
  }
})

// OpenCode 2.6.7 normalizes media while stripping hook metadata (SessionModelRequest.prepare).
function preparedAudio({ metadata, ...message }) {
  const prepared = metadata === undefined ? message : Message.make(message)
  const { media } = prepared.content.find(part => part.type === "media")
  expect(media.source.type).toBe("base64")
  return media.inline().dataUrl
}

test("a live model switch adapts the same Ogg recording without replaying the prompt or the tools", async () => {
  const sessionId = "ses_live"
  const data = "T2dnUw=="
  const media = { type: "media", media: `data:audio/ogg;base64,${data}`, filename: "question.ogg" }
  const workspace = await scratch()
  let model = audio
  const transcription = mock(async () => ({ text: "Continue." }))
  service.experimental = { generate: { transcription } }
  const history = []
  const get = mock(async ({ messageID }) => history.find(m => m.id === messageID))
  service.session = { message: { get } }
  listMessages.mockResolvedValue({ data: history, cursor: {} })
  const { handlers, hooks, tools, dispose } = await location({}, {
    get: async () => ({ ...voiceInfo(sessionId), location: workspace, model }),
    prompt: async ({ sessionID, id, text, metadata, files }) => {
      expect(files).toEqual([{ name: media.filename, uri: media.media }])
      const prompt = { text, files: [{ name: media.filename, mime: "audio/ogg", data }] }
      const event = { sessionID, messageID: id, metadata, prompt }
      await hooks.prompt(event)
      history.unshift({ type: "user", id, metadata: event.metadata, ...prompt })
      return { id }
    },
  }, { list: async () => ({ data: [audio, textModel] }) }, workspace.directory)
  const tool = { role: "tool", content: [{ type: "tool-result", name: "read", result: "already done" }] }
  const request = async (model, messages) => {
    const event = { sessionID: sessionId, model, tools: { ...tools }, messages: structuredClone(messages) }
    await hooks.context(event)
    expect(event.messages.at(-1)).toEqual(tool)
    return event
  }
  try {
    const input = { sessionId, id: "msg_native", ogg, files: [], listener: "test/fast#low", question: "Proceed?" }
    await handlers.voice_send(input, context)
    const { id, metadata, text } = history[0]
    const messages = [{ role: "user", id, metadata, content: [{ type: "text", text }, media] }, tool]
    expect((await request(audio, messages)).messages).toEqual(messages)
    const switched = await request(textModel, messages)
    expect(switched.messages[0].content).toEqual([{ type: "text", text: `[Voxpane] Listen to ${id}.\nAnswers your question: "Proceed?"` }])
    expect(await switched.tools.listen.execute({ id }, { sessionID: sessionId, ...context })).toEqual({ content: "Continue." })
    expect(get).not.toHaveBeenCalled()
    expect(transcription).toHaveBeenCalledWith({
      model: { providerID: "test", id: "fast", variant: "low" },
      audio: { name: media.filename, mime: "audio/ogg", data }, prompt: undefined,
    }, context)
    const background = [{ role: "user", content: [{ type: "text", text: "Background result" }] }, tool]
    expect((await request(textModel, background)).messages).toEqual(background)
    const back = await request(audio, switched.messages)
    expect(get.mock.calls[0][0]).toEqual({ sessionID: sessionId, messageID: id })
    expect(back.messages).toEqual(messages)
    expect(preparedAudio(back.messages[0])).toBe(media.media)
    expect(back.tools.listen).toBeUndefined()
    expect(history).toHaveLength(1)

    // A turn admitted for a text model can recover the audio after eviction.
    model = textModel
    await handlers.voice_send({ ...input, id: "msg_text" }, context)
    const second = history[0]
    expect(second.metadata.voxpaneListener).toBe("test/fast#low")
    const native = await request(audio, [{ role: "user", id: second.id, metadata: second.metadata,
      content: [{ type: "text", text: second.text }] }, tool])
    expect(get.mock.calls[1][0]).toEqual({ sessionID: sessionId, messageID: second.id })
    expect(native.messages[0].content).toEqual(messages[0].content)
    expect(native.tools.listen).toBeUndefined()
    expect(transcription).toHaveBeenCalledTimes(1)
  } finally {
    delete service.session
    delete service.experimental
    listMessages.mockReset()
    dispose()
  }
})

test("the target model alone determines how voice history is replayed", async () => {
  const { hooks, tools, dispose } = await location({}, {}, { list: async () => ({ data: [audio, textModel] }) })
  const sessionID = "voice"
  const clip = (id, data, listener) => ({
    role: "user", id,
    metadata: { voxpane: true, voxpaneListener: listener, voxpaneQuestion: "Continue?", voxpanePaths: ["attachments/photo.png"] },
    content: [
      { type: "text", text: listener ? `[Voxpane] Listen to ${id}.` : "[Voxpane]" },
      { type: "media", filename: "question.ogg", media: `data:audio/ogg;base64,${data}` },
    ],
  })
  const a = clip("msg_a", "YQ==")
  const b = clip("msg_b", "Yg==", "test/fast")
  const result = { role: "tool", content: [{ type: "tool-result", toolName: "listen", output: { type: "text", value: "Yes." } }] }
  const details = '\nAnswers your question: "Continue?"\nAttachments:\n- attachments/photo.png'
  try {
    for (const model of [audio, textModel, { ...textModel, id: "unknown" }]) {
      for (const hook of [hooks.context, hooks.compaction, hooks.generate]) {
        const request = async messages => {
          const event = { sessionID, model, tools: { ...tools }, messages: structuredClone(messages) }
          await hook(event)
          expect(!!event.tools.listen).toBe(model !== audio)
          return event.messages
        }
        for (const [first, next] of [[a, b], [b, a]]) {
          const prefix = await request([first, result])
          expect(prefix[0].content).toEqual(model === audio
            ? [{ type: "text", text: "[Voxpane]" + details }, first.content[1]]
            : [{ type: "text", text: `[Voxpane] Listen to ${first.id}.` + details }])
          expect(prefix[1]).toEqual(result)
          expect((await request([first, result, next])).slice(0, 2)).toEqual(prefix)
        }
      }
    }
  } finally { dispose() }
})

test("the listen tool stays stable across typed and spoken turns", async () => {
  const { hooks, tools, dispose } = await location()
  const typed = { role: "user", metadata: { voxpane: false }, content: [{ type: "text", text: "Hello" }] }
  const spoken = { role: "user", id: "msg_a", metadata: { voxpane: true },
    content: [{ type: "media", media: "data:audio/ogg;base64,YQ==" }] }
  try {
    for (const hook of [hooks.context, hooks.compaction, hooks.generate]) {
      for (const model of [textModel, audio]) {
        for (const messages of [[typed], [typed, spoken], [spoken, typed], [spoken, typed, spoken]]) {
          const event = { sessionID: "voice", model, tools: { ...tools }, messages: structuredClone(messages) }
          await hook(event)
          expect(event.tools.listen).toBe(model === textModel ? tools.listen : undefined)
        }
      }
    }
  } finally { dispose() }
})

test("a missing catalog entry preserves the last audio capability per provider and model", async () => {
  let catalog = [audio]
  const list = mock(async () => ({ data: catalog }))
  const { hooks, tools, dispose } = await location({}, {}, { list })
  const request = async (hook, model = audio) => {
    const messages = [{ role: "user", id: "msg_a", metadata: { voxpane: true },
      content: [{ type: "media", media: "data:audio/ogg;base64,YQ==" }] }]
    const event = { sessionID: "voice", model, tools: { ...tools }, messages }
    await hook(event)
    return { messages, listen: !!event.tools.listen }
  }
  try {
    const native = await request(hooks.context)
    expect(native.listen).toBeFalse()
    catalog = []
    expect(await request(hooks.compaction, { ...audio, variant: "low" })).toEqual(native)
    const text = await request(hooks.context, { ...audio, providerID: "other" })
    expect(text.listen).toBeTrue()
    expect(await request(hooks.context, textModel)).toEqual(text)
    expect(await request(hooks.generate)).toEqual(native)
    list.mockRejectedValueOnce(new Error("Catalog unavailable"))
    expect(await request(hooks.context)).toEqual(native)
    catalog = [{ ...audio, capabilities: textModel.capabilities }]
    expect(await request(hooks.context)).toEqual(text)
    catalog = []
    expect(await request(hooks.generate)).toEqual(text)
  } finally { dispose() }
})

// OpenCode 2.6 serializes the retained range into a single historical user message.
const recentVoice = m => `[User]: ${m.text}\n[Attached ${m.files[0].mime}: ${m.files[0].name}]`
function checkpoint(id, recent = "", summary = "Summary") {
  const kept = recent ? `\n\n<recent-context>\n${recent}\n</recent-context>` : ""
  const text = `<conversation-checkpoint>\n<summary>\n${summary}\n</summary>${kept}\n</conversation-checkpoint>`
  return { id, role: "user", content: [{ type: "text", text }] }
}
const compaction = (id, keepID) => ({ type: "compaction", id, status: "completed", metadata: keepID ? { keepID } : {} })

test("checkpoint recordings stay in the same position across follow-ups, reloads and compactions", async () => {
  const sessionID = "ses_checkpoint"
  const setup = () => location({}, {}, { list: async () => ({ data: [audio, textModel] }) })
  let plugin = await setup()
  const voice = (id, data, format = "wav") => ({ id, type: "user", text: "[Voxpane]", metadata: { voxpane: true },
    files: [{ name: `question.${format}`, mime: `audio/${format}`, data }] })
  const a = voice("msg_a", "T2dnUw==", "ogg")
  const b = voice("msg_b", "Yg==")
  b.metadata.voxpaneListener = "test/fast"
  b.text = "[Voxpane] Listen to msg_b."
  const first = checkpoint("msg_checkpoint", recentVoice(a))
  const history = [a, { type: "assistant" }, compaction(first.id, a.id)]
  const get = mock(async ({ messageID }) => history.find(m => m.id === messageID))
  service.session = { message: { get } }
  listMessages.mockImplementation(async ({ type, cursor }, options) => {
    const messages = history.toReversed().filter(m => !type || m.type === type)
    const at = Number(cursor ?? 0)
    const refs = options?.headers?.["x-opencode-capabilities"] === "experimental-media-uri"
    expect(refs).toBe(type !== "user")
    const data = messages.slice(at, at + 1).map(m => refs && m.files
      ? { ...m, files: m.files.map(({ data, ...file }) => ({ ...file, uri: `media:${m.id}` })) } : m)
    return { data, cursor: { next: at + 1 < messages.length ? String(at + 1) : null } }
  })
  const request = async (messages, model = audio) => {
    const event = () => ({ sessionID, model, tools: { ...plugin.tools }, messages: structuredClone(messages) })
    const context = event()
    await plugin.hooks.context(context)
    for (const hook of [plugin.hooks.compaction, plugin.hooks.generate]) {
      const other = event()
      await hook(other)
      expect(other.messages).toEqual(context.messages)
      expect(other.tools).toEqual(context.tools)
    }
    return context.messages
  }
  try {
    const background = { role: "user", content: [{ type: "text", text: "background result" }] }
    const prefix = await request([first, background])
    expect(first.metadata).toBeUndefined()
    expect(preparedAudio(prefix[0])).toBe("data:audio/ogg;base64,T2dnUw==")
    expect(prefix[0].content[1].filename).toBe("question.ogg")
    const listening = await request([first, background], textModel)
    expect(listening[0].content).toEqual(checkpoint(first.id, "[User]: [Voxpane] Listen to msg_a.").content)
    const next = { id: b.id, role: "user", metadata: b.metadata,
      content: [{ type: "text", text: "[Voxpane]" }, { type: "media", filename: "question.wav", media: "data:audio/wav;base64,Yg==" }] }
    history.push(b)
    const reads = listMessages.mock.calls.length
    const messages = [first, background, next]
    expect(await request(messages)).toEqual([...prefix, next])
    expect(listMessages.mock.calls.length).toBe(reads)
    expect((await request(messages, textModel)).slice(0, 2)).toEqual(listening)
    plugin.dispose()
    plugin = await setup()
    // A background compaction can see an earlier snapshot before the new question.
    const earlier = { sessionID, model: audio, tools: { ...plugin.tools }, messages: structuredClone([first, background]) }
    await plugin.hooks.compaction(earlier)
    expect(earlier.messages).toEqual(prefix)
    expect(await request(messages)).toEqual([...prefix, next])
    expect(get.mock.calls.at(-1)[0]).toEqual({ sessionID, messageID: a.id })
    const second = checkpoint("msg_second", recentVoice(b))
    second.metadata = { keepID: b.id }
    history.push(compaction(second.id, b.id))
    const [restored] = await request([second])
    expect(restored.content).toHaveLength(3)
    expect(restored.metadata).toEqual(second.metadata)
    expect(preparedAudio(restored)).toBe("data:audio/wav;base64,Yg==")
    expect((await request([second], textModel))[0].content).toEqual(checkpoint(second.id, `[User]: ${b.text}`).content)
    const third = checkpoint("msg_manual", "", "The <recent-context> setting was discussed.")
    const followUp = { ...next, id: "msg_followup" }
    history.push({ type: "user", metadata: { voxpane: false } }, compaction(third.id),
      { ...b, id: followUp.id, metadata: followUp.metadata })
    expect(await request([third, followUp])).toEqual([third, followUp])
    // The boundary can be a tool step, with the most recent voice just outside it.
    const fourth = checkpoint("msg_tool", "[Assistant tool call]: read({})")
    history.push({ type: "assistant", id: "msg_step" }, compaction(fourth.id, "msg_step"))
    expect(await request([fourth])).toEqual([fourth])
    expect(get).toHaveBeenCalledTimes(3)
  } finally {
    delete service.session
    listMessages.mockReset()
    plugin.dispose()
  }
})

test("a checkpoint restores exactly the retained recordings in place, including identical prompts", async () => {
  const { hooks, tools, dispose } = await location()
  const sessionID = "ses_multiple"
  const clip = id => ({ type: "user", id, metadata: { voxpane: true }, text: "[Voxpane]",
    files: [{ name: "question.ogg", mime: "audio/ogg", uri: `media:${id}` }] })
  const a = clip("msg_a")
  const b = clip("msg_b")
  const c = clip("msg_c")
  c.metadata.voxpaneQuestion = "Continue?"
  c.metadata.voxpanePaths = ["attachments/photo.png"]
  const details = '\nAnswers your question: "Continue?"\nAttachments:\n- attachments/photo.png'
  c.text = `[Voxpane] Listen to ${c.id}.` + details
  const between = "\n\n[Assistant]: Done.\n\n[User]: Also check this.\n\n"
  const recent = recentVoice(a) + between + recentVoice(b) + "\n\n" + recentVoice(c)
  const summary = checkpoint("msg_checkpoint", recent, recentVoice(a))
  summary.metadata = { keepID: a.id, recent }
  const history = [clip("msg_old"), a, { type: "assistant", finish: "stop" }, { type: "idle" },
    { type: "user", metadata: { voxpane: false } }, b, c, compaction(summary.id, a.id), clip("msg_new")]
  const get = mock(async ({ messageID }) => {
    const m = history.find(m => m.id === messageID)
    return { ...m, files: [{ ...m.files[0], data: btoa(m.id) }] }
  })
  service.session = { message: { get } }
  listMessages.mockReset()
  listMessages.mockResolvedValue({ data: history.toReversed(), cursor: {} })
  const request = async (hook, model) => {
    const event = { sessionID, model, tools: { ...tools }, messages: [structuredClone(summary)] }
    await hook(event)
    return event.messages[0]
  }
  try {
    const listen = m => `[User]: [Voxpane] Listen to ${m.id}.`
    const expected = checkpoint(summary.id, listen(a) + between + listen(b) + "\n\n" + listen(c) + details, recentVoice(a))
    for (const hook of [hooks.context, hooks.compaction, hooks.generate]) {
      expect((await request(hook, textModel)).content).toEqual(expected.content)
    }
    expect(get).not.toHaveBeenCalled()
    for (const hook of [hooks.context, hooks.compaction, hooks.generate]) {
      const { metadata, ...raw } = await request(hook, audio)
      expect(metadata).toEqual(summary.metadata)
      const parts = Message.make(raw).content
      const rendered = parts.map(p => p.type === "text" ? p.text : atob(p.media.inline().base64)).join("")
      const native = "[User]: [Voxpane]"
      expect(rendered).toBe(checkpoint(summary.id, `${native}\nmsg_a${between}${native}\nmsg_b\n\n${native}${details}\nmsg_c`,
        recentVoice(a)).content[0].text)
    }
    expect(listMessages).toHaveBeenCalledTimes(1)
    expect(get.mock.calls.map(([input]) => input.messageID)).toEqual([a.id, b.id, c.id])
  } finally {
    delete service.session
    listMessages.mockReset()
    dispose()
  }
})

test("incomplete checkpoint recovery fails before generation and can be retried", async () => {
  const { hooks, dispose } = await location()
  const clip = { type: "user", id: "msg_voice", text: "[Voxpane]", metadata: { voxpane: true },
    files: [{ name: "question.ogg", mime: "audio/ogg", uri: "media:clip" }] }
  const id = "msg_checkpoint"
  const recent = recentVoice(clip)
  const request = async (history, text = recent) => {
    listMessages.mockResolvedValue({ data: history.toReversed(), cursor: {} })
    const messages = [checkpoint(id, text)]
    await hooks.context({ sessionID: "voice", model: audio, tools: {}, messages })
    return messages[0]
  }
  const get = mock(async () => ({ ...clip, files: [] }))
  service.session = { message: { get } }
  try {
    await expect(request([clip])).rejects.toThrow(id)
    await expect(request([clip, compaction(id)])).rejects.toThrow("keepID")
    await expect(request([clip, compaction(id, "msg_missing")])).rejects.toThrow("msg_missing")
    const history = [clip, compaction(id, clip.id)]
    await expect(request([{ ...clip, files: [] }, history[1]])).rejects.toThrow(clip.id)
    await expect(request(history, "")).rejects.toThrow("Missing recent context")
    await expect(request(history, "[User]: unrelated")).rejects.toThrow(clip.id)
    await expect(request(history, recent + "\n\n" + recent)).rejects.toThrow(clip.id)
    await expect(request(history)).rejects.toThrow(clip.id)
    get.mockResolvedValueOnce({ ...clip, files: [{ ...clip.files[0], data: "YQ==" }] })
    expect(preparedAudio(await request(history))).toBe("data:audio/ogg;base64,YQ==")
  } finally {
    delete service.session
    listMessages.mockReset()
    dispose()
  }
})

test("follow-up recordings leave the previous listening prompt and transcript unchanged", async () => {
  const { hooks, tools, dispose } = await location({}, {}, { list: async () => ({ data: [audio] }) })
  const sessionID = "voice"
  const record = async metadata => {
    const prompt = { text: "[Voxpane]", files: [{ name: "question.wav" }] }
    const event = { sessionID, messageID: `msg_${crypto.randomUUID()}`, prompt, metadata: { voxpaneListener: "test/fast", ...metadata } }
    await hooks.prompt(event)
    return { role: "user", id: event.messageID, metadata: event.metadata, content: [{ type: "text", text: prompt.text }] }
  }
  const request = async history => {
    const event = { sessionID, model: textModel, tools: { ...tools }, messages: structuredClone(history) }
    await hooks.context(event)
    return event.messages
  }
  try {
    const first = await record({ voxpaneQuestion: "Continue?", voxpanePaths: ["attachments/photo.png"] })
    const history = [
      first,
      { role: "assistant", content: [{ type: "tool-call", toolName: "listen", input: { id: first.id } }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "listen", output: { type: "text", value: "Yes." } }] },
    ]
    const before = await request(history)
    expect(before).toEqual(history)
    const next = await record()
    const after = await request([...history, next])
    expect(after).toEqual([...before, next])
    // A second recording can arrive before the first one has been transcribed.
    const queued = await record()
    expect(await request([...history, next, queued])).toEqual([...after, queued])
  } finally { dispose() }
})

test("listen transcribes the requested recording again on every call", async () => {
  const sessionID = "voice"
  const history = []
  const transcription = mock(async () => ({ text: " transcript\n" }))
  service.experimental = { generate: { transcription } }
  const notice = [{ name: "question.wav", mime: "text/plain", data: "" }]
  const checkpointID = () => `msg_checkpoint_${history.length}`
  const get = mock(async ({ messageID }) => history.find(m => m.id === messageID))
  service.session = { message: { get } }
  listMessages.mockReset()
  listMessages.mockImplementation(async input => {
    if (!input.type) return { data: [compaction(checkpointID(), history.at(-1).id), ...history.toReversed()], cursor: {} }
    expect(input).toEqual({ sessionID, type: "user", order: "desc", limit: 1 })
    return { data: history.slice(-1), cursor: { next: "older" } }
  })
  const { hooks, tools, dispose } = await location({}, {}, { list: async () => ({ data: [audio] }) })
  const record = async (data, voxpaneListener) => {
    const prompt = { text: "[Voxpane]", files: [{ name: "question.wav", mime: "audio/wav", data }] }
    const event = { sessionID, messageID: `msg_${crypto.randomUUID()}`, prompt, metadata: { voxpaneListener } }
    await hooks.prompt(event)
    history.push({ type: "user", id: event.messageID, ...prompt, metadata: event.metadata })
    return event.messageID
  }
  const request = async (messages = history.map(m => ({ role: "user", id: m.id, metadata: m.metadata,
    content: m.files.map(file => ({ type: "media", media: `data:${file.mime};base64,${file.data}` })) }))) => {
    const event = { sessionID, model: history.at(-1)?.metadata?.voxpaneListener ? textModel : audio, tools: { ...tools }, messages }
    await hooks.context(event)
    return event
  }
  const listen = id => tools.listen.execute({ id, context: "Voxpane" }, { sessionID, ...context })
  try {
    const first = await record("YQ==", undefined)
    const second = await record("Yg==", "test/fast#low")
    expect(history.at(-1).text).toBe(`[Voxpane] Listen to ${second}.`)
    history.unshift({ type: "user", metadata: { voxpane: true }, files: [{ data: "legacy-wav" }] })
    expect(first).not.toBe(second)
    const event = await request()
    expect(event.tools.listen).toBeDefined()
    expect(event.messages[0].content[0].text).toContain("unavailable")
    expect(event.messages[1].content[0].text).toBe(`[Voxpane] Listen to ${first}.`)
    expect(event.messages[2].content[0].text).toBe(`[Voxpane] Listen to ${second}.`)
    expect(JSON.stringify(event.messages)).not.toContain("YQ==")
    expect(await listen(first)).toEqual({ content: "transcript" })
    expect(listMessages).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledWith({ sessionID, messageID: first }, context)
    expect(transcription).toHaveBeenCalledWith({
      model: { providerID: "test", id: "fast", variant: "low" },
      audio: { name: "question.wav", mime: "audio/wav", data: "YQ==" }, prompt: "Voxpane",
    }, context)
    transcription.mockRejectedValueOnce(new Error("cancelled"))
    await expect(listen(second)).rejects.toThrow("cancelled")
    expect(transcription.mock.calls[1][0].audio.data).toBe("Yg==")
    expect(await listen(second)).toEqual({ content: "transcript" })
    expect(get).toHaveBeenCalledTimes(1)
    get.mockResolvedValueOnce({ ...history[1], id: "msg_manual", metadata: { voxpane: false } })
    await expect(listen("msg_manual")).rejects.toThrow("Unknown voice input")
    get.mockResolvedValueOnce({ ...history[1], id: "msg_assistant", type: "assistant" })
    await expect(listen("msg_assistant")).rejects.toThrow("Unknown voice input")
    const files = history[1].files
    history[1].files = notice
    await expect(listen(first)).rejects.toThrow("Recording unavailable")
    history[1].files = files
    expect(await listen(first)).toEqual({ content: "transcript" })
    expect(transcription).toHaveBeenCalledTimes(4)
    transcription.mockResolvedValueOnce({ text: " " })
    await expect(tools.listen.execute({ id: first }, { sessionID, ...context })).rejects.toThrow("No speech recognized")
    expect(await tools.listen.execute({ id: first }, { sessionID, ...context })).toEqual({ content: "transcript" })
    expect(transcription).toHaveBeenCalledTimes(6)
    await record("Yw==", undefined)
    const native = await request()
    expect(native.tools.listen).toBeUndefined()
    expect(native.messages.at(-1).content.at(-1).media).toBe("data:audio/wav;base64,Yw==")
    await expect(listen(first)).rejects.toThrow("listening model")
    // Compaction can absorb a request before its first answer.
    const compacted = () => [checkpoint(checkpointID(), history.at(-1).files ? recentVoice(history.at(-1)) : "[User]: typed"),
      { role: "assistant", content: [] }, { role: "user", metadata: {}, content: [{ type: "text", text: "background result" }] }]
    const restored = await request(compacted())
    expect(restored.tools.listen).toBeUndefined()
    expect(restored.messages[0].content[0].text).toEndWith("[User]: [Voxpane]\n")
    expect(restored.messages[0].content[1]).toEqual({ type: "media", filename: "question.wav", media: "data:audio/wav;base64,Yw==" })
    expect(restored.messages.slice(1)).toEqual(compacted().slice(1))
    const last = await record("YQ==", "test/fast#low")
    history.at(-1).metadata.voxpaneListener = "test/fast#missing"
    await expect(listen(last)).rejects.toThrow("Unavailable listening model")
    history.at(-1).metadata.voxpaneListener = "test/fast#low"
    const absorbed = await request(compacted())
    expect(absorbed.tools.listen).toBeDefined()
    expect(absorbed.messages[0].content).toEqual(checkpoint(checkpointID(), `[User]: [Voxpane] Listen to ${last}.`).content)
    const reads = listMessages.mock.calls.length
    expect(await listen(last)).toEqual({ content: "transcript" })
    expect(listMessages.mock.calls.length).toBe(reads + 1)
    const typed = { sessionID, prompt: { text: "typed" } }
    await hooks.prompt(typed)
    history.push({ type: "user", id: "msg_typed", metadata: typed.metadata })
    const manual = await request(compacted())
    expect(manual.tools.listen).toBeUndefined()
    expect(manual.messages).toEqual(compacted())
    const typedTurn = { sessionID, model: textModel, tools: { ...tools }, messages: compacted() }
    await hooks.context(typedTurn)
    expect(typedTurn.tools.listen).toBeDefined()
    await expect(typedTurn.tools.listen.execute({ id: last }, { sessionID, ...context })).rejects.toThrow("voice request")
  } finally {
    delete service.session
    delete service.experimental
    listMessages.mockReset()
    dispose()
  }
})
