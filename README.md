<p align="center">
  <img src="docs/voxpane.svg" width="104" alt="">
</p>
<h1 align="center">Voxpane</h1>
<p align="center"><strong>Talk to OpenCode. See the answer take shape.</strong></p>

> [!IMPORTANT]
> Voxpane has moved to [AI-Setup](https://github.com/Farsight-CDA/AI-Setup/tree/main/voxpane). This repository is archived.

Voxpane lets you talk to [OpenCode](https://opencode.ai/) from any desktop app.
Hold a shortcut, speak, and release. A window appears on the monitor under
your pointer while you keep working.

OpenCode builds a view for each answer. Ask it to draw a diagram, compare two
versions side by side, or turn a page of notes into a checklist.

### Supported providers

Voxpane supports all models with native audio input. For Codex, use the
legacy login. The standard login doesn't support audio input.

You can also use a text-only chat model. Under **Listening**, choose a
model with native audio input to transcribe your recordings. Until you choose
one, Voxpane uses the audio model you used last.

### Quick start (Windows or Linux)

1. Install the [OpenCode CLI](https://opencode.ai/docs/#cli). Open a terminal
   and run these commands to install the Voxpane plugin and start OpenCode:

   ```sh
   opencode plugin add "github:Farsight-CDA/Voxpane#main::path:plugin/voxpane"
   opencode
   ```

2. In OpenCode, type `/connect` and sign in to your provider. You can then
   close the terminal. OpenCode keeps running in the background.
3. Download [Voxpane for your computer](https://github.com/Farsight-CDA/Voxpane/releases/latest).
   On Windows, run the `.exe`. On Linux, extract the `.tar.gz` and run `voxpane`.
4. Hold <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>K</kbd>, speak, then release.

### Try saying…

> **“Sketch how a request gets from the browser to the database.”**

> **“What changed since the last release? Show me the highlights.”**

> **“Turn my meeting notes into a plan for the week.”**

### Change the view with your voice

Click the answer and ask a follow-up: **“Group that by person instead.”**
OpenCode remembers the conversation. Browse earlier views with <kbd>←</kbd> and
<kbd>→</kbd>, or come back tomorrow and say **“Bring back my plan for the week.”**

---

<p align="center">In development · <a href="LICENSE">MIT license</a></p>
