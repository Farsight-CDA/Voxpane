<p align="center">
  <img src="docs/voxpane.svg" width="104" alt="">
</p>
<h1 align="center">Voxpane</h1>
<p align="center"><strong>Talk to OpenCode. See the answer take shape.</strong></p>

Voxpane lets you talk to [OpenCode](https://opencode.ai/) from any desktop app.
Hold a shortcut, speak, and release. A window appears on the monitor under
your pointer while you keep working.

OpenCode builds a view for each answer. Ask it to draw a diagram, compare two
versions side by side, or turn a page of notes into a checklist.

### Supported providers

Voxpane requires at least one audio-capable chat model with text output and
tool calling. Models with native audio receive your recording directly.
You can also choose a text-based chat model with tool calling, such as Claude.
Update both the desktop app and plugin for this option.

For a model without audio input, open **Listening** at the bottom of the model
picker in Settings or in a conversation. Choose an audio model and reasoning
level. This choice applies to the connection, including existing conversations.
Voxpane defaults to **GPT-6.3 Astra Fast · Low** when available. If your saved
selection becomes unavailable, choose a replacement before recording.

The chat model calls `listen` with a recording ID and optional recognition
hints from the conversation. The selected listening provider receives the
recording and hints, and the chat model receives the transcript. Both calls
can count toward provider usage. The original recording stays attached to
the OpenCode message. After switching models, the chat model can also request
earlier recordings from the same conversation using the current listening
provider. This works for recordings made with the updated plugin that are
still in context. Temporary listening sessions are removed after the call.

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
4. Choose **Local → Connect locally**. Under **Model**, select the chat model
   and, if shown, check the **Listening** selection.
5. Hold <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>K</kbd>, speak, then release.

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
