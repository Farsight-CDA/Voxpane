import type { Failure } from "./connect"

export interface Preferences {
  shortcut: string
  model: string
  mic: string
  quality: string
  feedback_delay: number
  modifier_delay: number
  escape_delay: number
  always_on_top: boolean | null
}

export interface Model {
  audio: boolean
  id: string
  name: string
  variants: string[]
}

export interface Page {
  html: string
  title?: string | null
  source?: string
  // Conversations that the button on this page opens.
  resume?: string[]
  // The conversation has only opened others.
  blank?: boolean
}

interface Snapshot {
  status: string
  connected: boolean
  models: Model[]
  listeningModel: string
}

export interface Settings extends Snapshot {
  tray: TrayStatus
  settingsPage?: "default" | "connections" | "pair"
  // Why the latest pairing failed after its link was accepted
  pairing: Failure | null
  switchTo?: string | null
  connectionId: string
  profiles: {
    entries: { id: string; name: string; local: boolean; model: string }[]
    selected: string
  }
  settings: Preferences
  windows: boolean
  local: boolean
  sessionOnly: boolean
  server: string | null
  saved: boolean
  active: boolean
}

export interface TrayStatus {
  id: string
  name: string
  kind: string
  text: string
  command: string
  action: string
  recording: boolean
  switching: boolean
  failure?: (Failure & { id: string }) | null
}

export interface Outage {
  text: string
  fix: "retry" | "pair" | "connections" | null
  // Milliseconds until the next attempt
  retry: number | null
}

interface Card extends Snapshot {
  outage: Outage | null
  composing: boolean
  windows: boolean
  pinned: boolean
  // Set by the user and not by the mode in the settings.
  manualPin: boolean
  title: string
  busy: boolean
  model: string
  elapsed: number | null
  stopping: boolean
  // The connection was lost during a request.
  interrupted: boolean
  progress: import("./progress").Progress[]
  failedTurn: import("./progress").TurnFailure | null
  question?: import("./question").Question | null
  upload?: import("./upload").Upload | null
  session: string | null
  count: number
  index: number
  scroll: Record<string, number>
  // The HTML is left out if the answer is already on screen.
  page: { html: string | null; title: string | null; model: string; seconds: number } | null
}

export type ContentEvent =
  | { type: "ready" | "size"; height: number }
  | { type: "scroll"; y: number }
  | { type: "zoom"; zoom: number }
  | { type: "key"; key: string }
  | { type: "follow"; href: string; download: boolean }

interface Insets {
  top: number
  bottom: number
  modal: boolean
}

type View = { index: number; y: number }
type Asset = { index: number; path: string }
type PickerAnchor = { left: number; above: number; below: number }
type Actions = {
  openPicker: [anchor: PickerAnchor]
  refreshPicker: [anchor: PickerAnchor]
  closePicker: []
  pickerSize: [size: { height: number; margin: number }]
  answerPreview: []
  mouseHold: [draft: import("./question").Draft | null]
  press: [draft: import("./question").Draft | null]
  release: [end: "send" | "keep" | "cancel"]
  retryUpload: []
  tryAgain: []
  reconnect: [fix: "retry" | "pair" | "connections"]
  discardUpload: []
  attachments: [files: import("./attachments").Upload[]]
  clipboard: []
  autostart: [enabled?: boolean]
  devices: []
  recentModels: []
  refresh: []
  sessionOnly: []
  // An ID renews the access of a saved connection.
  pair: [value: { link: string; id: string; accepted?: string }]
  clipboardText: []
  releases: []
  remember: [value: { name: string }]
  select: [value: { id: string; accepted?: string }]
  disconnect: [value?: { id: string }]
  cancelConnect: []
  forget: [value: { id: string }]
  rename: [value: { id: string; name: string }]
  save: [preferences: Preferences]
  content: [event: ContentEvent & { path: string }]
  display: [page: Page & View & Insets & { revision: number; hash: string | null }]
  view: [position: View]
  layout: [size: Insets & { index: number; height: number; page: boolean }]
  download: [asset: Asset]
  link: [url: string]
  resume: [index: number]
  resize: [direction: string]
  zoom: [step: number]
  model: [selection: string]
  listeningModel: [selection: string]
  drag: []
  pin: [pinned: boolean]
  close: []
  escape: []
  stop: []
  draft: [draft: import("./question").Draft | null]
  discardTake: [draft: import("./question").Draft]
  answer: [value: { id: string } & import("./question").Reply]
}

declare global {
  interface Window {
    __TAURI_INTERNALS__: {
      invoke<T>(command: string, args?: object): Promise<T>
    }
    refresh(index?: number | null, opened?: boolean): Promise<void>
    contentEvent(request: number, event: ContentEvent): Promise<void>
    // In an answer whose window is about to change its width.
    answerWidth?: number
    // The zoom that this window already uses for its answers.
    answerZoom?: number
    zoomAnswer(step: number, x?: number, y?: number): void
    // Set by the PDF viewer on the desktop once the document is open.
    pdfView?: {
      // The height at which the window shows the pages at their actual size.
      height(): number
      // The page and the place on it, regardless of its size on the screen.
      position(): number
      zoom(step: number, x?: number, y?: number): void
    }
    started(caption: string | null): void
  }
}

export function snapshot(index: number | null, shown: number | null) {
  return window.__TAURI_INTERNALS__.invoke<Settings | Card>("snapshot", { index, shown })
}

export function asset(index: number, path: string) {
  return window.__TAURI_INTERNALS__.invoke<string>("asset", { index, path })
}

export function action<K extends keyof Actions>(op: K, ...args: Actions[K]) {
  type Result = K extends "answerPreview" ? string | null :
    K extends "content" ? { y: number; hash: string } | null :
    K extends "clipboard" ? import("./attachments").Upload :
    K extends "autostart" | "pair" | "escape" ? boolean : K extends "clipboardText" ? string : K extends "devices" | "recentModels" ? string[] : void
  return window.__TAURI_INTERNALS__.invoke<Result>("action", { op, value: args[0] ?? null })
}
