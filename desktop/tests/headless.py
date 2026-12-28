"""Xvfb smoke test. Run through headless.sh on an isolated Linux test desktop."""
import base64
import gzip
import hashlib
import io
import json
import math
import os
import queue
import shutil
import signal
import struct
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from PIL import Image

events = queue.Queue()
calls = []
updates = []
objects = {}
model_choices = queue.Queue()
turns = []
pending = []
replies = []
spoken = []
dismissed = []
background_done = threading.Event()
background_reply = threading.Event()
first_read = threading.Event()
history_ready = threading.Event()
fail_restore = threading.Event()
fail_prompt = threading.Event()
rejected = []
resent = []
home = Path.home()
session = "ses_test"
model = "test/audio"


files = {
    "index.html": b'<link rel="stylesheet" href="demo.css"><h1>Follow-up</h1>'
                  b'<a href="sub/detail.html"><div>Artifact loaded</div></a>'
                  b'<script>document.body.replaceChildren()</script>',
    "sub/detail.html": b'<link rel="stylesheet" href="../demo.css"><a href="../index.html">'
                       b'<section class="detail dark:bg-[#ff7134]">Back</section></a>'
                       b'<a href="../sample.pdf#page=3"><div style="background:#22cc66">PDF</div></a>',
    "demo.css": b"div { background:#2185ef; height:70px } .detail{height:70px}",
    "sample.pdf": Path("sample.pdf").read_bytes(),
}
manifest = {"directory": "/objects", "encoding": "zstd", "files": []}
for path, content in files.items():
    digest = hashlib.sha256(content).hexdigest()
    objects[digest] = subprocess.check_output(
        ["node", "-e", "process.stdout.write(require('node:zlib').zstdCompressSync(require('node:fs').readFileSync(0)))"],
        input=content,
    )
    manifest["files"].append({"path": path, "hash": digest, "size": len(content)})


class API(BaseHTTPRequestHandler):
    def reply(self, **data):
        body = json.dumps(data).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        if self.path.startswith("/api/rpc/"):
            assert "gzip" in self.headers.get("Accept-Encoding", "")
            body = gzip.compress(body)
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        global events
        path = urlparse(self.path).path
        if path == "/api/info":
            calls.append("info")
            self.reply(pid=os.getpid(), version="2.6.4")
        elif path == "/api/event":
            assert self.headers.get("Accept-Encoding") == "identity"
            stream = events = queue.Queue()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            stream.put({"type": "server.connected"})
            while True:
                try:
                    item = stream.get(timeout=15)
                    if item is None:
                        return
                    frame = ("data: " + json.dumps(item) + "\n\n").encode()
                except queue.Empty:
                    frame = b": heartbeat\n\n"
                try:
                    self.wfile.write(frame)
                    self.wfile.flush()
                except ConnectionError:
                    return
        elif path.startswith("/api/fs/read/"):
            assert self.headers.get("Accept-Encoding") == "identity"
            body = objects[path.rsplit("/", 1)[1]]
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif path == f"/api/session/{session}/form":
            self.reply(data=[pending[0]] if pending else [])
        else:
            self.send_error(404)

    def do_DELETE(self):
        assert self.path == f"/api/session/{session}/form/{pending[0]['id']}", self.path
        dismissed.append(pending.pop()["id"])
        self.reply()

    def do_PATCH(self):
        assert self.path == f"/api/session/{session}"
        self.reply()

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or "{}")
        op = self.path.split("/")[-1]
        calls.append(op)
        if op == "models":
            self.reply(output={"models": [
                {"id": model, "name": "Test", "variants": ["high"], "audio": True},
                {"id": "test/text", "name": "Text agent", "variants": [], "audio": False},
                {"id": "test/other", "name": "Very long model display name", "variants": ["extended-reasoning"], "audio": True},
                {"id": "voice/demo", "name": "Demo", "variants": [], "audio": True},
            ], "recent": ["test/audio#high", "test/text", "voice/demo", "test/other"]})
        elif op == "model":
            assert self.path == f"/api/session/{session}/model"
            model_choices.put(data["model"])
            self.reply()
        elif op == "scratch":
            self.reply(directory="/test")
        elif op == "create_session":
            assert data["input"]["model"] == model
            self.reply(output={"sessionId": session})
        elif op == "voice_send":
            assert self.path == "/api/rpc/voxpane/voice_send"
            data = data["input"]
            assert data["sessionId"] == session
            if len(turns) == 1 and not data.get("question"):
                region, = data["files"]
                assert region["name"] == "region-1.png" and region["region"] is True
                with Image.open(io.BytesIO(base64.b64decode(region["data"], validate=True))) as image:
                    assert image.format == "PNG" and image.size == (100, 20)
                    assert image.convert("RGB").getcolors() == [(2000, (23, 184, 144))]
            else:
                assert data["files"] == []
            assert "wav" not in data
            ogg = base64.b64decode(data["ogg"], validate=True)
            assert ogg.startswith(b"OggS") and ogg[28:38] == b"OpusHead\x01\x01"
            skip, rate = struct.unpack_from("<HI", ogg, 38)
            assert rate == 48000 and b"OpusTags" in ogg
            last = ogg.rindex(b"OggS")
            assert ogg[last + 5] & 4 and struct.unpack_from("<Q", ogg, last + 6)[0] >= skip + 9600
            assert data["id"].startswith("msg_")
            output = {"messageId": data["id"], "attachments": []}
            if fail_prompt.is_set():
                rejected.append(data["id"])
                return self.send_error(500)
            if data["id"] in rejected:
                resent.append(data["id"])
                return self.reply(output=output)
            if part := data.get("question"):
                assert calls.pop() == "voice_send"
                spoken.append(part)
                return self.reply(output=output)
            n = len(turns)
            assert data["listener"] == ("test/audio#high" if n else "test/audio"), data["listener"]
            result = ('<view title="Demo" size="large"><h1>Voxpane</h1>'
                      '<div style="background:#17b890;height:70px">Audio received</div></view>'
                      if not n else '<view title="Old">Superseded</view>' if n == 1 else
                      '<view title="Demo"><link rel="stylesheet" href="demo.css"><h1>Follow-up</h1>'
                      '<a href="sub/detail.html"><div>Artifact loaded</div></a></view>'
                      if n == 2 else '<resume sessionId="ses_previous"/>')
            turns.append(result)
            self.reply(output=output)
        elif op == "reply":
            assert self.path == f"/api/session/{session}/form/{pending[0]['id']}/reply"
            pending.clear()
            replies.append(data["answer"])
            self.reply()
        elif op == "voice_update":
            request, = data["input"]["sessions"]
            if request.get("after"):
                updates.append(request["id"])
            # Loading a conversation starts without a checkpoint.
            if request["id"] == session and not request["after"] and first_read.is_set():
                calls.append("restore_session")
                if fail_restore.is_set():
                    return self.send_error(503)
                assert history_ready.wait(15)
            if request["id"] == "ses_previous":
                items = ["<view title='Yesterday'><div style='height:80px;background:#ae4099'>Yesterday</div></view>"]
                busy = False
            elif request["id"] == "ses_helper":
                items = ['<resume sessionId="ses_previous"/>']
                busy = False
            else:
                items = turns[:1] + turns[2:]
                busy = len(turns) == 2 or not background_done.is_set()
                # The first snapshot is busy. Drop the completion event entirely.
                if len(turns) == 1 and not first_read.is_set():
                    first_read.set()
                    items = []
                if background_done.is_set():
                    assert background_reply.wait(10)
                    items.insert(1, "<view title='Demo'><a href='sub/detail.html'><div style='height:80px;background:#1278ab'>Background</div></a>"
                                    "<a download href='missing.json'><div style='height:40px;background:#aa8855'>Download</div></a></view>")
            answers = [dict(id=f"msg_a{i}", text=text, model=model, seconds=1, manifest=manifest)
                       for i, text in enumerate(items) if i >= int(request.get("after") or 0)]
            self.reply(output={"sessions": [dict(id=request["id"], title="Yesterday" if request["id"] == "ses_previous" else "Demo", model=model,
                lastAnswerId=f"msg_a{len(items)-1}" if items else "",
                after=str(len(items)), busy=busy or bool(pending), answers=answers, owners=[],
                question=dict(id=pending[0]["id"], fields=[dict(key=f["key"], title="Demo", text=f"Continue {f['key']}?", multiple=False,
                    options=[dict(value=v, text="") for v in ("Yes", "No")]) for f in pending[0]["fields"]]) if pending else None)]})
        else:
            self.send_error(404)


def run(*args):
    return subprocess.check_output(args, text=True).strip()


def screenshot(name):
    path = home / (name + ".png")
    run("import", "-window", "root", str(path))
    with Image.open(path) as image:
        return image.convert("RGB")

# Slow machines need longer to repaint. Only fail once the screen stays wrong.
def until(name, check):
    end = time.monotonic() + 8
    while True:
        result = check(screenshot(name))
        if result or time.monotonic() > end:
            assert result, (name, calls)
            return result
        time.sleep(.2)

def find_region(image, color):
    points = [(p%image.width,p//image.width) for p,rgb in enumerate(image.get_flattened_data()) if rgb==color]
    return points[len(points)//2] if len(points)>5000 else None

def color_region(name, color):
    return until(name, lambda image: find_region(image, color))

def no_color(name, color):
    until(name, lambda image: color not in set(image.get_flattened_data()))


def record():
    run("xdotool", "keydown", "ctrl+shift+k")
    time.sleep(2.5)
    run("xdotool", "keyup", "ctrl+shift+k")
    time.sleep(2)

def double_press():
    run("xdotool", "key", "--delay", "30", "ctrl+shift+k", "ctrl+shift+k")
    time.sleep(1)


server = ThreadingHTTPServer(("127.0.0.1", 0), API)
threading.Thread(target=server.serve_forever, daemon=True).start()
os.environ["VOXPANE_TEST_PORT"] = str(server.server_port)
children = []
launchers = []
install = home / ".local/share/Voxpane-Test"

def launch(build):
    child = subprocess.Popen(["./voxpane"], start_new_session=True,
                             env=dict(os.environ, VOXPANE_TEST_BUILD=str(build)))
    launchers.append(child)
    return child

def version():
    return (install / "current/build").read_text().split("+")[1]

def activate(x,y):
    run("xdotool", "mousemove", str(x), str(y), "click", "1")
    time.sleep(.35)
    window=run("xdotool","getactivewindow")
    print("Active:", run("xdotool","getwindowname",window),run("xdotool","getwindowgeometry",window))
    return window

def pinned(window):
    return "_NET_WM_STATE_ABOVE" in run("xprop", "-id", window, "_NET_WM_STATE")

def geometry(window):
    return dict(line.split("=") for line in run("xdotool", "getwindowgeometry", "--shell", window).splitlines())

def toggle_pin(window):
    geo = geometry(window)
    x = int(geo["X"]) + int(geo["WIDTH"]) - 62
    activate(x, int(geo["Y"]) + 23)

def navigate(window,forward):
    geo = geometry(window)
    x=int(geo["X"])+(116 if forward else 32)
    y=int(geo["Y"])+int(geo["HEIGHT"])-24
    run("xdotool","mousemove",str(x),str(y),"click","1")
    time.sleep(.8)

try:
    os.environ["XDG_STATE_HOME"] = str(home / "test-state")
    registration = home / "test-state/opencode/service.json"
    registration.parent.mkdir(parents=True)
    info = dict(url=f"http://127.0.0.1:{server.server_port}", password="fixture",
                pid=os.getpid(), version="2.6.4")
    registration.write_text(json.dumps(info))
    children.append(subprocess.Popen(["openbox"]))
    if shutil.which("xcompmgr"):
        children.append(subprocess.Popen(["xcompmgr", "-n"]))
    children.append(subprocess.Popen(["stalonetray"]))
    run("pulseaudio", "--start", "--exit-idle-time=-1")
    run("pactl", "load-module", "module-null-sink", "sink_name=test")
    run("pactl", "load-module", "module-remap-source", "master=test.monitor", "source_name=mic")
    run("pactl", "set-default-source", "mic")
    tone = b"".join(struct.pack("<h", int(3000 * math.sin(i * math.pi / 20))) for i in range(40))
    (home / "input.raw").write_bytes(tone * 80000)
    children.append(subprocess.Popen(["pacat", "--device=test", "--latency-msec=50", "--channels=1", "--rate=16000", str(home / "input.raw")]))
    run("xset", "r", "off")
    assert launch(1).wait(timeout=20) == 0
    assert version() == "1"
    time.sleep(3)
    config = home / ".config/de.farsight-cda.voxpane/settings.json"
    loads = calls.count("models")
    assert loads and "history" not in calls, calls
    # Opening and configuring a conversation is local until the first take.
    double_press()
    composer = run("xdotool", "getactivewindow")
    assert run("xdotool", "getwindowname", composer) == "OpenCode"
    assert calls.count("models") == loads + 1
    assert int(geometry(composer)["HEIGHT"]) > 340
    screenshot("new-conversation")
    double_press()
    picker = run("xdotool", "search", "--onlyvisible", "--name", "^Voxpane .* Model$")
    assert run("xdotool", "getactivewindow") == picker
    run("xdotool", "key", "--delay", "120", "Return", "Tab", "Tab", "Tab", "Down", "Escape", "Escape")
    time.sleep(.5)
    assert run("xdotool", "getactivewindow") == composer
    assert model_choices.empty() and "create_session" not in calls
    run("xdotool", "key", "Escape")
    time.sleep(.5)
    run("pactl","set-source-mute","mic","1")
    record()
    assert "voice_send" not in calls and "create_session" not in calls, calls
    assert not subprocess.run(["xdotool","search","--onlyvisible","--name","^Recording$"],capture_output=True).stdout
    run("pactl","set-source-mute","mic","0")
    run("xdotool","mousemove","700","447","click","1")
    time.sleep(1)
    screenshot("profiles")
    profiles = config.with_name("profiles.json")
    saved = json.loads(profiles.read_text())
    assert calls.count("info") == 1
    assert len(saved["entries"]) == 1 and saved["entries"][0]["local"]
    assert saved["selected"] == saved["entries"][0]["id"]
    assert "fixture" not in profiles.read_text()
    before=run("xdotool","getwindowfocus")
    record()
    assert first_read.is_set()
    time.sleep(3)
    assert calls.count("voice_send") == 1
    x,y=color_region("answer", (23,184,144))
    image = screenshot("answer")
    assert run("xdotool", "getwindowfocus") == before
    window=activate(x,y)
    assert run("xdotool", "getwindowfocus") != before, "Click did not activate the card"
    # Sample the shell, answer padding and outer border at the same height.
    left = int(geometry(window)["X"])
    focused = screenshot("focused")
    for offset in (2, 12):
        assert image.getpixel((left + offset, y)) == (25, 28, 35)
        assert focused.getpixel((left + offset, y)) == (30, 36, 48)
    assert focused.getpixel((left, y)) == (86, 110, 145)
    # Escape in the answer and immediate hotkey release must leave the card
    # open without sending a follow-up.
    indicator = ["xdotool", "search", "--onlyvisible", "--name", "^Recording follow-up"]
    # Mouse software can also release the emulated hotkey just before Escape.
    for keys in (("keydown", "Escape", "keyup", "ctrl+shift+k"),
                 ("keyup", "ctrl+shift+k", "keydown", "Escape")):
        run("xdotool", "keydown", "ctrl+shift+k")
        time.sleep(1)
        assert run(*indicator)
        run("xdotool", *keys, "keyup", "Escape")
        time.sleep(1)
        assert not subprocess.run(indicator, capture_output=True).stdout
        assert run("xdotool", "getactivewindow") == window
        assert calls.count("voice_send") == 1, calls
    assert not pinned(window)
    # Change reasoning while the first turn is still busy. A model change
    # must not mark the answer as finished (which would pin the window).
    # The page navigation is visible because the progress has a page of its own.
    geo = geometry(window)
    def open_picker(offset):
        card = geometry(window)
        activate(int(card["X"]) + offset, int(card["Y"]) + int(card["HEIGHT"]) - 24)
        picker = subprocess.check_output(["xdotool", "search", "--sync", "--onlyvisible",
                                          "--name", "^Voxpane .* Model$"], timeout=4).decode().strip()
        assert run("xdotool", "getactivewindow") == picker
        return picker
    picker = open_picker(165)
    image = screenshot("picker-open")
    assert geometry(window) == geo
    assert image.getpixel((left + 650, y)) == (23, 184, 144)
    bounds = geometry(picker)
    assert left + 70 < int(bounds["X"]) < left + 165
    shadow = 6 if shutil.which("xcompmgr") else 0
    assert int(bounds["WIDTH"]) == 372 + 2 * shadow
    assert int(bounds["X"]) + shadow == left + 140
    assert int(bounds["HEIGHT"]) < 90
    assert int(bounds["Y"]) + int(bounds["HEIGHT"]) < int(geo["Y"]) + int(geo["HEIGHT"]) - 24
    # Clicking the uncovered part of the live answer dismisses the popover.
    assert activate(left + 650, y) == window
    assert not subprocess.run(["xdotool", "search", "--onlyvisible", "--name", "^Voxpane .* Model$"], capture_output=True).stdout
    # Clicking the same trigger again must close it, even when blur arrives first.
    open_picker(165)
    assert activate(left + 165, int(geo["Y"]) + int(geo["HEIGHT"]) - 24) == window
    assert not subprocess.run(["xdotool", "search", "--onlyvisible", "--name", "^Voxpane .* Model$"], capture_output=True).stdout
    picker = open_picker(165)
    run("xdotool", "key", "--delay", "120", "Return", "Tab", "Tab", "Tab", "Down")
    detail = screenshot("picker-detail")
    assert geometry(window) == geo
    expanded = geometry(picker)
    assert int(expanded["HEIGHT"]) > int(bounds["HEIGHT"])
    if shadow:
        # Both views must let the answer show through the transparent margin.
        for shot, frame in [(image, bounds), (detail, expanded)]:
            right = int(frame["X"]) + int(frame["WIDTH"])
            assert shot.getpixel((right - 1, y + 16))[1] >= 180
            assert shot.getpixel((right - shadow, y + 16))[1] < 180
    assert model_choices.get(timeout=3) == {"providerID": "test", "id": "audio", "variant": "high"}
    run("xdotool", "key", "--delay", "120", "Up", "Escape")
    assert model_choices.get(timeout=3) == {"providerID": "test", "id": "audio"}
    # After recording, Escape must reach the picker and return to its summary.
    time.sleep(.35)
    assert run("xdotool", "getactivewindow") == picker
    assert int(geometry(picker)["HEIGHT"]) == int(bounds["HEIGHT"])
    run("xdotool", "key", "Escape")
    time.sleep(.5)
    assert run("xdotool", "getactivewindow") == window
    assert not pinned(window)
    toggle_pin(window)
    assert pinned(window)
    # The dialog replaces the native answer view with a blurred still.
    def ask(id, *keys):
        pending.append({"id": id, "metadata": {"kind": "question"}, "fields": [{"key": k, "type": "string"} for k in keys]})
        events.put({"type": "form.created", "data": {"form": {"sessionID": session}}})
        time.sleep(2)
    def press(color, name):
        # The first option or the button at the bottom, without a hover color.
        run("xdotool", "mousemove", "5", "790")
        time.sleep(.3)
        image = screenshot(name)
        geo = geometry(window)
        left, top = int(geo["X"]), int(geo["Y"])
        box = image.crop((left, top, left + int(geo["WIDTH"]), top + int(geo["HEIGHT"])))
        found = [i for i, rgb in enumerate(box.get_flattened_data()) if rgb == color]
        assert len(found) > 1000, (name, len(found))
        first = found[0] if color == option else found[-1]
        activate(left + first % box.width, top + first // box.width + (12 if color == option else -12))
        time.sleep(1)
    option, send = (44, 57, 80), (146, 188, 255)
    ask("frm_a", "q0")
    assert screenshot("question").getpixel((x, y)) != (23, 184, 144)
    press(option, "question")
    assert replies == [{"q0": "Yes"}], (replies, calls)
    color_region("question-answered", (23,184,144))
    # A recording waits for the other parts and names the question it answers.
    ask("frm_b", "q0", "q1")
    record()
    assert not spoken and calls.count("voice_send") == 1, calls
    press(option, "question-second")
    press(send, "question-send")
    assert spoken == ["Continue q0?"], spoken
    assert replies[1] == {"q0": "The user answered by voice. See their next messages.", "q1": "Yes"}, replies
    color_region("question-sent", (23,184,144))
    # Lose the idle event during an SSE outage. Reconnect must recover the
    # background answer from the checkpoint, without replaying the prompt.
    previous_stream = events
    previous_stream.put(None)
    background_done.set()
    for _ in range(100):
        if events is not previous_stream:
            break
        time.sleep(.1)
    assert events is not previous_stream, "Event stream was not reconnected"
    # Once online, open the picker before the pending answer arrives.
    time.sleep(.5)
    picker = open_picker(70)
    background_reply.set()
    time.sleep(1)
    color_region("reconnected", (18,120,171))
    assert run("xdotool", "getactivewindow") == picker
    run("xdotool", "key", "Escape")
    time.sleep(.35)
    assert run("xdotool", "getactivewindow") == window
    assert calls.count("voice_send") == 1
    for _ in range(2):
        events.put({"type":"session.idle","data":{"sessionID":session}})
    time.sleep(1)
    color_region("background", (18,120,171))
    navigate(window,False)
    color_region("deduplicated", (23,184,144))
    assert pinned(window)
    # The answer lives in a separate webview. Click through both columns
    # to verify it doesn't cover the controls, then restore the default.
    picker = open_picker(165)
    def keys(*names):
        run("xdotool", "key", "--delay", "120", *names)
        time.sleep(.35)
    keys("Return")
    def pick_first(query):
        keys("Tab", *query)
        geo = geometry(picker)
        activate(int(geo["X"]) + int(geo["WIDTH"]) // 2 - 100,
                 int(geo["Y"]) + int(geo["HEIGHT"]) - 114)
    audio = {"providerID": "test", "id": "audio"}
    for query, expected in [
        ("Down", {**audio, "variant": "high"}),
        ("demo", {"providerID": "voice", "id": "demo"}),
        ("audio", {**audio, "variant": "high"}),
        ("Up", audio),
        ("text", {"providerID": "test", "id": "text"}),
    ]:
        if query in ("Down", "Up"):
            keys("Tab", "Tab", "Tab", query)
        else:
            pick_first(query)
        try:
            selected = model_choices.get(timeout=3)
        except queue.Empty:
            screenshot("model-error")
            raise AssertionError(f"No model update for {expected}") from None
        assert selected == expected, (selected, expected)
        keys("Escape")
        if query == "demo":
            # Recreating the native picker must retain Test's reasoning level.
            keys("Escape")
            picker = open_picker(165)
        if query != "text":
            keys("Return")
    # Configure the listener independently. Neither click should change the chat model.
    screenshot("picker-listener")
    keys("Tab", "Return")
    pick_first("audio")
    keys("Escape", "Return", "Tab", "Tab", "Tab", "Down")
    run("xdotool", "key", "Escape")
    time.sleep(.35)
    assert model_choices.empty(), "Unexpected extra model update"
    run("xdotool", "key", "Escape")
    time.sleep(.5)
    color_region("picker-closed", (23,184,144))
    run("xdotool", "keydown", "ctrl+shift+k")
    time.sleep(1)
    assert run(*indicator)
    run("xdotool", "key", "Escape")
    time.sleep(0.5)
    assert not subprocess.run(indicator, capture_output=True).stdout
    run("xdotool", "keyup", "ctrl+shift+k")
    time.sleep(1)
    assert calls.count("voice_send") == 1, calls
    _, answer_y = color_region("canceled", (23,184,144))
    # A single click on the paperclip opens the picker without recording.
    geo = geometry(window)
    mic = (str(int(geo["X"]) + int(geo["WIDTH"]) - 101), str(int(geo["Y"]) + 23))
    run("xdotool", "mousemove", str(int(mic[0]) - 39), mic[1], "click", "1")
    time.sleep(.5)
    assert int(geometry(window)["HEIGHT"]) >= 300
    assert not subprocess.run(indicator, capture_output=True).stdout
    assert calls.count("voice_send") == 1
    # The answer is a native child webview. A click alongside the centered
    # dialog must hit its backdrop and then restore that answer.
    geo = geometry(window)
    run("xdotool", "mousemove", str(int(geo["X"]) + 24), str(int(geo["Y"]) + 160))
    time.sleep(.6)
    # The green stripe should remain visible but muted alongside the dialog.
    def muted(image):
        rgb = image.getpixel((int(geo["X"]) + 85, answer_y))
        return 40 < rgb[0] < 80 and 105 < rgb[1] < 155 and 90 < rgb[2] < 140
    until("attachments", muted)
    run("xdotool", "click", "1")
    time.sleep(.5)
    color_region("attachments-closed", (23,184,144))
    # Crop the solid part of the native preview and send it with the next recording.
    activate(int(mic[0]) - 39, int(mic[1]))
    until("attachments-again", muted)
    time.sleep(.35)
    geo = geometry(window)
    left, top, width, height = (int(geo[k]) for k in ("X", "Y", "WIDTH", "HEIGHT"))
    activate(left + width // 2 + 115, top + height // 2 + 22)
    _, stripe = color_region("region", (23,184,144))
    middle = left + width // 2
    run("xdotool", "mousemove", str(middle - 50), str(stripe - 10), "mousedown", "1",
        "mousemove", str(middle + 50), str(stripe + 10), "mouseup", "1")
    time.sleep(.3)
    screenshot("region-selected")
    activate(left + width - 42, top + height - 24)
    color_region("region-attached", (23,184,144))
    # Both the hotkey and the microphone show the normal follow-up indicator.
    run("xdotool", "mousemove", *mic, "mousedown", "1")
    time.sleep(1)
    assert run(*indicator)
    assert run("xdotool", "getactivewindow") == window
    # Moving off the button after recording starts must not start a window drag.
    run("xdotool", "mousemove_relative", "25", "0")
    time.sleep(1.5)
    run("xdotool", "mouseup", "1")
    time.sleep(2)
    assert not subprocess.run(indicator, capture_output=True).stdout
    assert calls.count("voice_send")==2, calls
    # The follow-up opens its progress, a page after the last answer that has to
    # hide the native view. Turning back returns to the answer on screen before.
    no_color("follow-up", (23,184,144))
    navigate(window,False)
    color_region("follow-up-answer", (23,184,144))
    navigate(window,True)
    color_region("follow-up-last", (18,120,171))
    geo = geometry(window)
    navigate(window,True)
    no_color("follow-up-progress", (18,120,171))
    assert geometry(window) == geo
    navigate(window,False)
    color_region("follow-up-back", (18,120,171))
    navigate(window,False)
    color_region("follow-up-first", (23,184,144))
    # A manual override should not survive restoration into a new window.
    toggle_pin(window)
    assert not pinned(window)
    update = launch(2)
    time.sleep(1)
    assert update.poll() is None and version()=="1", "Update interrupted a busy session"
    record()
    assert update.wait(timeout=20)==0 and version()=="2"
    time.sleep(2)
    no_color("waiting", (33,133,239))
    # Its window cannot follow this event yet. Loading must remember it.
    reads = len(updates)
    events.put({"type":"session.idle","data":{"sessionID":session}})
    time.sleep(.5)
    history_ready.set()
    time.sleep(2)
    assert updates[reads:] == [session], updates
    assert calls.count("models")>loads + 1, calls
    assert calls.count("restore_session")==1,calls
    x,y=color_region("followup", (33,133,239))
    window=activate(x,y)
    assert pinned(window), "Restoration should pin a finished answer by default"
    time.sleep(.6)
    x,y=color_region("detail", (255,113,52))
    activate(*color_region("pdf-link", (34,204,102)))
    time.sleep(1)
    color_region("pdf", (255,0,0))
    navigate(window,False)
    x,y=color_region("pdf-back", (255,113,52))
    activate(x,y)
    time.sleep(.6)
    color_region("return", (33,133,239))
    assert calls.count("create_session") == 1 and calls.count("voice_send") == 3, calls
    navigate(window,False)
    activate(*color_region("restored-background", (170,136,85)))
    x,y=color_region("after-missing-download", (18,120,171))
    activate(x,y)
    time.sleep(.6)
    color_region("inline-detail", (255,113,52))
    navigate(window,False)
    color_region("back", (23,184,144))
    navigate(window,True)
    navigate(window,True)
    color_region("forward", (33,133,239))
    record()
    image = screenshot("history")
    assert dict((color,n) for n,color in image.getcolors(100000))[174,64,153] > 5000, calls
    assert "presence" not in calls
    # A recording must be submitted before replacing the running executable.
    lists = list((home / ".local/share/de.farsight-cda.voxpane/sessions").glob("*.json"))
    assert len(lists) == 1
    assert set(json.loads(lists[0].read_text())) == {session, "ses_previous"}
    run("xdotool", "keydown", "ctrl+shift+k")
    time.sleep(1)
    upgrade = launch(3)
    for _ in range(60):
        if (install / "stop").exists():
            break
        time.sleep(.1)
    assert upgrade.poll() is None and version()=="2", "Update interrupted recording"
    restores = calls.count("restore_session")
    fail_restore.set()
    time.sleep(1.5)
    run("xdotool", "keyup", "ctrl+shift+k")
    assert upgrade.wait(timeout=20)==0 and version()=="3"
    time.sleep(3)
    assert calls.count("voice_send")==5, calls
    assert calls.count("restore_session") == restores + 1, calls
    assert session in json.loads(lists[0].read_text()), "503 dropped a session"
    # Explicitly closing Yesterday removes only that ID. A cold launch of the
    # installed binary should retry the other session without an installer.
    window = activate(*color_region("partial-restore", (174,64,153)))
    # Force the answer to scroll, then compare the uncovered strip (including
    # the scrollbar gutter) before, during and after opening the native picker.
    run("xdotool", "windowsize", "--sync", window, "790", "154")
    time.sleep(.5)
    geo = geometry(window)
    left, top = int(geo["X"]), int(geo["Y"])
    strip = (left + 450, top + 46, left + 786, top + 106)
    initial = screenshot("picker-top").crop(strip).tobytes()
    keys("End")
    time.sleep(.6)
    scrolled = screenshot("picker-scrolled").crop(strip).tobytes()
    assert scrolled != initial
    open_picker(70)
    unmoved = lambda image: image.crop(strip).tobytes() == scrolled
    until("picker-over-scroll", unmoved)
    keys("Escape")
    until("picker-after-scroll", unmoved)
    keys("Escape")
    assert json.loads(lists[0].read_text()) == [session]
    fail_restore.clear()
    os.killpg(upgrade.pid, signal.SIGTERM)
    time.sleep(.8)
    reads = len(updates)
    cold = subprocess.Popen([install / "current/voxpane"], start_new_session=True)
    launchers.append(cold)
    time.sleep(3)
    assert calls.count("restore_session") == restores + 2
    # A finished conversation is not read again after loading it.
    assert len(updates) == reads, updates
    assert calls.count("voice_send") == 5
    color_region("cold-start", (33,133,239))
    # A command missed by a closed app becomes a button. Its conversation closes once the other one is open.
    os.killpg(cold.pid, signal.SIGTERM)
    time.sleep(.8)
    lists[0].write_text(json.dumps(["ses_helper", session]))
    launchers.append(subprocess.Popen([install / "current/voxpane"], start_new_session=True))
    time.sleep(3)
    # Demo offers its last command too. The button of the newer window is further up.
    color_region("missed-command", (162,244,253))
    image = screenshot("missed-command")
    first = list(image.get_flattened_data()).index((162,244,253))
    run("xdotool", "mousemove", str(first % image.width + 20), str(first // image.width + 6), "click", "1")
    time.sleep(2)
    activate(*color_region("command-opened", (174,64,153)))
    assert json.loads(lists[0].read_text()) == ["ses_previous", session]
    keys("Escape")
    # A recording that could not be sent stays in the window until it was sent.
    window = activate(*color_region("before-failure", (33,133,239)))
    fail_prompt.set()
    record()
    amber = (255, 200, 112)
    assert len(rejected) == 1 and not resent
    def find(image, color):
        return [(i % image.width, i // image.width) for i, rgb in enumerate(image.get_flattened_data()) if rgb == color]
    assert len(find(screenshot("not-sent"), amber)) > 40
    keys("Escape")
    time.sleep(.5)
    found = find(screenshot("close-warning"), amber)
    assert len(found) > 40, "Closing discarded the recording"
    fail_prompt.clear()
    # The label of the button is the last amber text in the footer.
    bottom = max(y for _, y in found)
    activate(*max((x, y) for x, y in found if y > bottom - 20))
    time.sleep(2.5)
    assert resent == rejected, (rejected, resent)
    assert len(find(screenshot("resent"), amber)) < 10
    # Closing the window dismisses a question without leaving the turn waiting.
    window = activate(*color_region("before-close", (255,113,52)))
    ask("frm_c", "q0")
    keys("Escape")
    time.sleep(1.5)
    assert dismissed == ["frm_c"] and len(replies) == 2, (dismissed, replies)
    no_color("closed", (33,133,239))
    assert launch(1).wait(timeout=10) == 0 and version() == "3"
    print("PASS: model discovery, Ogg Opus, focus, steering, busy update, artifact, history, persistence, downgrade prevention")
finally:
    for launcher in launchers:
        try:
            os.killpg(launcher.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    for child in reversed(children):
        child.terminate()
    subprocess.call(["pulseaudio", "-k"])
    server.shutdown()
