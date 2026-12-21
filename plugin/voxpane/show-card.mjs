import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { readFileSync } from "node:fs"

try {
  const input = JSON.parse(readFileSync(0, "utf8"))
  // A full card plus JSON escaping exceeds Linux's single-argument limit.
  const endpoint = await Service.discover()
  if (!endpoint) throw new Error()
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  const { output } = await client.rpc.call(
    { rpcID: "voxpane", method: "show_card", input },
    { signal: AbortSignal.timeout(10000) },
  )
  if (output?.ok !== true) throw new Error()
  console.log("Popup requested.")
} catch {
  console.error("Card rejected. Check the title, HTML fragment and Voxpane connection.")
  process.exitCode = 1
}
