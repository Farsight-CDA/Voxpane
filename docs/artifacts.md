# Answer files

Use matching desktop, Android and plugin versions for the Zstd archive.
`voice_update` includes a manifest with each published answer, both when
opening a conversation and when receiving new answers. Status summaries omit
manifests. The native client keeps each manifest with its answer in memory.
It resolves relative paths against that manifest to obtain the object directory,
original SHA-256 and length. A path missing from the manifest is rejected.
When the manifest itself is unavailable (for example with an older plugin),
the client uses `artifact_download` to resolve individual paths.

On a cache miss the native client streams the object from the same authenticated
OpenCode server via `GET /api/fs/read/{prefix}/{hash}` with the object
directory as `location[directory]`. Proxies must allow this route and query.
The RPC requires `encoding: "zstd"`. The client decompresses the stream,
checks the original length and SHA-256, and caches verified bytes.
File requests use `Accept-Encoding: identity`. Explicit downloads wait
until the user chooses a destination. Desktop clients rename
the finished file within the selected directory. Android writes through the
document provider and requests deletion if the transfer fails.

Display is limited to 16 MiB per file, including on cache hits. Use
`<a download href="file.zip">` for larger files. The entire workspace must fit
in 512 MiB and 512 entries (including directories), even when files are shared
with older answers.

Relative PDF links open in the built-in reader. A view containing just a
single link, such as `<view title="Report"><a href="report.pdf">Report</a></view>`,
shows the PDF directly as one answer in history. If the view also contains
text or other elements, it stays HTML until the link is activated. For example,
`<a href="report.pdf#page=3">Chart</a>` opens page 3 (one-based), and
`<a download href="report.pdf">Save PDF</a>` saves the original. The reader
supports up to 5,000 pages, selectable embedded text, internal destinations
and HTTP(S) links. It doesn't run PDF scripts or perform OCR. After following
a link, use Android Back or the previous button on desktop to return to the linking page.

Each voice message accepts up to 16 attachments totaling 64 MiB, plus
a separate recording. Recordings have no time limit in the clients.
Update the server plugin first: older plugins require `wav`. `voice_send`
accepts exactly one base64 field, `ogg` (Ogg Opus) or `wav` (older clients), with
`files: []` for audio alone. Both formats keep their original bytes across
retries and checkpoints.

Clients prefer 48 kHz mono and encode Opus at 32 kbit/s VBR (roughly
0.32 MB per minute after base64, plus container overhead). If 48 kHz is
unavailable, clients try 24, 16, 12 and 8 kHz, in that order. If none of
these rates work, recording stops with a microphone error. New clients
only send Ogg Opus. Allow for attachments and older clients' larger WAV
recordings in proxy request limits. Building the clients requires CMake
for the bundled libopus.
Attachments count toward the workspace limit; the recording stays outside the
workspace.

With an answer visible, open **Attachments → Region** (**Capture region** on
Android). Drag on the frozen preview to select an area, move it or adjust its
corners, then choose **Attach**. Only the cropped PNG joins the next recording.
Cancel, Escape or Android Back leaves the attachments unchanged.

Update the plugin before sending regions. A selected crop has `region: true`
in its `voice_send` file entry. The plugin appends `(User-selected region of
your response)` to the final attachment path in the prompt. Ordinary files
omit the flag, even when named `region-1.png`.

OpenCode stores the recording with the message; it is not part of the archive.
Enable `experimental.media_blob` in the OpenCode configuration to keep
recordings as files under `opencode/blobs/` instead of inside the database.
OpenCode refuses files above 20 MiB, which is just under eleven minutes.

Clients choose the message ID. Sending a recording again after a lost response
does not create a second message or store its attachments twice.

## Client cache

Desktop and Android share the same policy: 128 MiB total across profiles,
least recently used files evicted first, and four hours since last access.
Larger files stream directly to the chosen destination. Each profile has
separate cache keys. Disconnecting or forgetting a profile clears its files.
The cache holds unencrypted file contents in the OS app cache directory.
The voice recording is excluded. On Android, **Clear cache** removes these
files without clearing settings or credentials.

`voice_send` returns the final path, SHA-256 and size for each attachment
in upload order. The client verifies and caches the original upload bytes.
With a manifest, an identical file in a later answer needs no additional
server request. Uploads still send all bytes. Missing or corrupt cache entries
are fetched again.

Android also allows the WebView to reuse images for five minutes. Image URLs
include the session and message IDs and a random prefix for the open conversation.
The document's content security policy limits image loads to its own answer
and inline data. Switching conversations or profiles changes the prefix.
Removing a profile clears the app-wide WebView cache. PDF viewers retain
separate, single-use URLs.

Cleanup runs opportunistically at startup, on return to the foreground
and when making room for writes. Android suspends cache work while paused.
There is no cleanup timer. Expired files can remain on disk until the next
active use, and the OS can evict files at any time.

## Server storage

The server stores files under `voxpane/artifacts-v2/` in
`XDG_DATA_HOME`, defaulting to `~/.local/share` on Linux, `LOCALAPPDATA`
on Windows and `~/Library/Application Support` on macOS. Use a private
local filesystem supporting hard links. Back up `objects/` and `snapshots/`
together. Never edit stored files in place. Only answers with a published
manifest can serve files. All objects use Zstd level 3. Each version 2 manifest
entry records the compressed length in `zstdSize`. The archive starts empty.
Files from earlier archives remain on disk and cannot be opened through old answers.

Each message manifest lists relative paths, SHA-256 hashes, lengths and
metadata for change detection. `latest.json` is a disposable cache link.
Windows servers rehash files because open writers can delay timestamp updates.
Keep the workspace stable during publication: file and directory checks
can detect many concurrent changes but cannot freeze a whole filesystem.

## Maintenance

Stop publication before running either command from the repository root
as the server user with the same environment:

```sh
bun plugin/voxpane/collect.ts
bun plugin/voxpane/collect.ts --delete
```

The first command reports counts. The second removes unreferenced objects
and leftover temporary files. Both refuse to run alongside active writers,
and new publications fail during collection. If a crash leaves `collecting`
or `writer-*` marker directories, stop all server and collector processes
before removing those empty directories. Collection preserves all message
manifests, even after a conversation is deleted in OpenCode.
