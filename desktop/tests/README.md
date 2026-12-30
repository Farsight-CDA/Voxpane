# Desktop acceptance checks

Run `bash tests/headless.sh` from `desktop/` on an isolated Linux test machine.
The fixture deliberately blocks the second reply until another voice prompt
arrives. The test updates the app while a reply is pending, then checks
that the first and final answers are available in the restored session.
It also verifies that a failed update rolls back without losing a recording.
Build numbers are simulated only in the integration-test binary.
The fixture also closes the event stream while a background answer becomes
available. The restored stream must recover the answer without another prompt.
The test uses software rendering under Xvfb and checks that the answer is
visible and muted behind the attachment dialog, then restored on dismissal.
It crops a known solid area from that preview and verifies the uploaded PNG.

## Android UI

After building the frontend, run `node tests/android.mjs` from `desktop/` with
`@playwright/test` and Chromium installed. The test simulates the native bridge
and checks settings tabs, system back, model and microphone preferences
after a reload with cleared WebView storage, first-press recording, discarded quiet takes,
swiping, page counter placement, dragging the microphone, switching
conversations, follow-ups, cancellation and reconnection. It loads a nested
HTML answer with relative images and external CSS under the Android CSP.
On a device, check the same resources through the native protocol, switch
networks mid-answer and return from the background to check the native stream.
Zoom an answer, open **Attachments → Capture region** and check that the
preview shows the same viewport without the microphone or page number. Adjust
the corners, attach two regions and verify the original zoom is preserved.

## Windows checks

After building the frontend, run `node tests/desktop.mjs` with Playwright and
Chromium installed. It simulates the Windows bridge, including a failed preview.
On Windows, scroll down a long answer, click the paperclip and verify that
the current viewport stays visible and slightly blurred behind the dialog.
Click outside the dialog and verify that the answer keeps its scroll position.
At 150% display scaling, use **Region** to select a recognizable area, move
it, and check the attached PNG against the preview.

1. Start the MSVC EXE from a directory
   containing only that file. Check that the installed `current` directory
   has no `WebView2Loader.dll`. Start the EXE again and check for a single tray icon.
2. Select a microphone and model. Hold Ctrl+Shift+K, then press Escape.
   Verify that the indicator disappears and no answer arrives after release.
   Repeat in an open card with focus on the title bar and then on the answer.
   Hold Escape through key repeat. The card must stay open. Press Escape
   again after releasing the shortcut. The card must still stay open.
3. Bind Mouse4 with **Click, then hold**. Try a single press, a long hold,
   and a tap followed by a hold. Check pass-through in the foreground app.
   Repeat with F13 forwarding and verify that releasing Mouse4 releases F13.
4. Speak while another application is focused. Check that the answer leaves
   keyboard focus there and that another window can cover the answer. Pin the
   card next to Close and check that it stays above the other window. Unpin it.
   Enable **Always on top by default** under **Settings → Connection**. Verify
   that a new card starts pinned and the first card remains unpinned.
   Click the card and verify the subtle blue background and brighter thin border.
   Click inside the answer and navigate between answers; both the title bar and
   answer should stay tinted. Switch to another app and verify the tint clears
   even when pinned. Click the card, hold Mouse4 once and send a follow-up.
   With the pin set to **When ready**, ask in two cards, activate one through the
   taskbar without clicking into it and switch to a browser. Both must appear
   above the browser when they finish, also with the other card minimized.
5. Hide the busy card, reopen it from **Running sessions**, then press Stop.
   Verify that earlier answers remain available.
6. Move the card between displays with different scaling. Resize horizontally,
   navigate through history and check that the content remains accessible.
   Drag each edge and corner with the mouse. Check the resize cursor and that
   the card keeps its new dimensions. Click a link in an inline response and
   verify the system browser opens the correct URL once, leaving the card open.
   Zoom an answer with Ctrl and the wheel, a pinch on the touchpad and Ctrl with
   +, - and 0. Repeat with the focus on the title bar and in a PDF, where the spot
   under the pointer must stay in place. A PDF must first show a whole page.
   Open a linked page and a PDF. The title must name them, and Escape must lead
   back to the answer. Escape during a recording must only cancel that.
7. Open an artifact containing a relative file link. Cancel the save dialog,
   then accept it and compare the saved file with the original.
8. Select an earlier answer and scroll down. Launch a newer build from
   Downloads during a recording. Confirm the recording completes, the new
   build number appears and the other cards retain their bounds and history.
   Confirm that the login entry launches the installed build after reboot.
