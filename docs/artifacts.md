# Answer files

Update the plugin before the clients. `artifact_download` resolves a snapshot
path to the object directory, SHA-256 and length. Both display and download
requests resolve the path before using local bytes. On a cache miss the
native client streams the object from the same authenticated
OpenCode server via `GET /api/fs/read/{prefix}/{hash}` with the object
directory as `location[directory]`. Proxies must allow this route and query.
The client checks length and SHA-256 as it writes. Explicit downloads wait
until the user chooses a destination. Desktop clients rename
the finished file within the selected directory. Android writes through the
document provider and requests deletion if the transfer fails.

Display is limited to 16 MiB per file, including on cache hits. Clients can
still use the Base64 `artifact_file` RPC on older servers without download
metadata. Use `<a download href="file.zip">`
for larger files. The entire workspace must fit in 512 MiB and 512 entries
(including directories), even when files are shared with older answers.

Each voice message accepts up to 16 attachments totaling 64 MiB, plus
a separate recording. Recordings have no time limit in the clients. One
minute takes about 2.6 MB on the wire, sent to `voice_send` with attachments and
to the session's `prompt` route without. Allow for this in proxy request
limits. The server refuses recordings above 512 MiB (more than four hours).
Attachments count toward the workspace limit; the recording stays outside the
workspace.

Recordings longer than five minutes are kept in the archive only. The message
carries a short silent placeholder, and `listen` transcribes the original in
parts of up to five minutes, cut at quiet moments. Without a listening model
the conversation's own model transcribes if it accepts audio.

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
An identical file in a later answer needs only the metadata request. Uploads
still send all bytes. Missing or corrupt cache entries are fetched again.

Cleanup runs opportunistically at startup, on return to the foreground
and when making room for writes. Android suspends cache work while paused.
There is no cleanup timer. Expired files can remain on disk until the next
active use, and the OS can evict files at any time.

## Server storage

The server stores uncompressed files under `voxpane/artifacts/` in
`XDG_DATA_HOME`, defaulting to `~/.local/share` on Linux, `LOCALAPPDATA`
on Windows and `~/Library/Application Support` on macOS. Use a private
local filesystem supporting hard links. Back up `objects/` and `snapshots/`
together. Never edit stored files in place. Only answers with a published
manifest can serve files.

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
