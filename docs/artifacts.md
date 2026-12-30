# Answer files

Use matching desktop, Android and plugin versions for the Zstd archive.
`voice_update` includes a manifest with each published answer, both when
opening a conversation and when receiving new answers. Status summaries omit
manifests. The native client keeps each manifest with its answer in memory.
It resolves relative paths against that manifest to obtain the object directory,
original SHA-256 and length. A path missing from the manifest is rejected.
An answer without files has no manifest. The plugin holds an answer back until
its files are archived, which OpenCode confirms by adding the next message.
If the server stops in between, the answer appears after 30 seconds.

Clients learn about changes from a single `voice_update` request for all open
conversations with `wait: true`. Each entry names the last `state` the client
has seen, and `after` for the conversations whose answers it shows. The plugin
listens to OpenCode's events, answers with the changed conversations only, or
with none after 50 seconds, and the client asks again. Proxies must allow a
response to take a minute.

An answer with an empty text stands for a failed request, with OpenCode's
reason in `error`. `voice_retry` takes the `id` of such an entry, or of an
answer that the client could not display, and continues the conversation without
another recording. Repeating the call does not ask twice.

On a cache miss the native client streams the object from the same authenticated
OpenCode server via `GET /api/fs/read/{prefix}/{hash}` with the object
directory as `location[directory]`. Proxies must allow this route and query.
Manifests require `encoding: "zstd"`. The client decompresses the stream,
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
`voice_send` requires a client-generated message `id` and an Ogg Opus
recording in `ogg`. Send `files: []` for audio alone and reuse the
same ID and recording on retries. Previously stored WAV recordings remain
available in conversation history.

Clients prefer 48 kHz mono and encode Opus with VBR. The standard quality uses
32 kbit/s (roughly 0.24 MB per minute, plus container overhead).
The settings also offer 16 kbit/s to save data and 48 kbit/s for music and
other sounds. If 48 kHz is unavailable, clients try 24, 16, 12 and 8 kHz, in that order. If none of
these rates work, recording stops with a microphone error. Allow for both
attachments and the recording in proxy request limits. Building the clients
requires CMake for the bundled libopus.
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

### Upload in parts

`models` returns a server folder in `uploads`. Clients cut the recording and
each attachment into parts and write them there with OpenCode's
`/api/experimental/fs/write`, each named after its SHA-256. `voice_send` then
takes the list of hashes in `ogg` and `data`. If parts are missing or damaged,
it sends nothing and returns their hashes in `missing`. After a lost connection,
clients only upload parts without a confirmation.

The first part has 16 KiB. Further ones follow the measured speed, up to 8 MiB.
The plugin deletes parts after a day, whenever a client loads the models.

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
server request. Uploads still send every attachment. Missing or corrupt cache entries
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
manifest can serve files. All objects use Zstd level 3. The archive starts empty.
Files from earlier archives remain on disk and cannot be opened through old answers.

Each message manifest lists relative paths, SHA-256 hashes and lengths.
Every answer hashes the whole workspace again; unchanged files share one object.
Manifests written up to 0.9.1 contain additional metadata, and their folders a
`latest.json` link. Both are ignored.
Keep the workspace stable during publication: file and directory checks
can detect many concurrent changes but cannot freeze a whole filesystem.

There is no cleanup. Message manifests and objects remain after a conversation
is deleted in OpenCode, and a crash can leave a temporary file behind.
