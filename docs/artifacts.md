# Answer files

Update the plugin before the clients. `artifact_download` resolves a snapshot
path to the object directory, SHA-256 and length. After the user chooses a
destination the native client streams the object from the same authenticated
OpenCode server via `GET /api/fs/read/{prefix}/{hash}` with the object
directory as `location[directory]`. Proxies must allow this route and query.
The client checks length and SHA-256 as it writes. Desktop clients rename
the finished file within the selected directory. Android writes through the
document provider and requests deletion if the transfer fails.

The `artifact_file` RPC returns a complete Base64 file for display,
limited to 16 MiB. Use `<a download href="file.zip">`
for larger files. The entire workspace must fit in 256 MiB and 512 entries
(including directories), even when files are shared with older answers.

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
