# Voxpane

Use only when the user asks for a popup on their Windows desktop. Send `title`
(1–100 characters) and `html` (an HTML fragment). Never include secrets.

{{design}}

Run the `show-card.mjs` helper beside this skill with a quoted JSON heredoc:

```sh
node '{{helper}}' <<'CARD'
{"title":"Test results","html":"<p>All 12 tests passed in 1.3 seconds.</p>"}
CARD
```

For large cards, pipe generated JSON or redirect a JSON file into the helper.

Only one card request can await acknowledgment at a time. Success means the desktop accepted the
request. On failure report that the desktop is busy or unavailable. Do not retry
automatically.
