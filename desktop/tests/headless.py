"""Xvfb smoke test. Run through headless.sh on an isolated Linux test desktop."""
import gzip
import hashlib
import io
import json
import math
import os
import queue
import shutil
import signal
import socket
import struct
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from PIL import Image

calls = []
checked = []
followed = []
objects = {}
parts = {}
model_choices = queue.Queue()
turns = []
pending = []
replies = []
spoken = []
background_done = threading.Event()
offline = threading.Event()
first_read = threading.Event()
readable = threading.Event()
history_ready = threading.Event()
fail_prompt = threading.Event()
working = threading.Event()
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


def conversation(request):
    previous = request["id"] == "ses_previous"
    if previous:
        items = ["<view title='Yesterday'><div style='height:80px;background:#ae4099'>Yesterday</div></view>"]
        busy = False
    else:
        items = turns[:1] + turns[2:]
        busy = len(turns) == 2 or not background_done.is_set() or working.is_set()
        # The first answer only becomes readable after a while.
        if len(turns) == 1 and not readable.is_set():
            items = []
            if not first_read.is_set():
                first_read.set()
                threading.Timer(1, readable.set).start()
        if background_done.is_set():
            items.insert(1, "<view title='Demo'><a href='sub/detail.html'><div style='height:80px;background:#1278ab'>Background</div></a>"
                            "<a download href='missing.json'><div style='height:40px;background:#aa8855'>Download</div></a></view>")
    question = dict(id=pending[0]["id"], fields=[dict(key=f["key"], title="Demo", text=f"Continue {f['key']}?", multiple=False,
        options=[dict(value=v, text="") for v in ("Yes", "No")]) for f in pending[0]["fields"]]) if pending and not previous else None
    status = dict(id=request["id"], title="Yesterday" if previous else "Demo", model=model, busy=busy or bool(question),
        lastAnswerId=f"msg_a{len(items)-1}" if items else "", question=question)
    answers = [dict(id=f"msg_a{i}", text=text, model=model, seconds=1, manifest=manifest)
               for i, text in enumerate(items) if i >= int(request["after"] or 0)]
    return dict(status, state=hashlib.sha256(json.dumps(status).encode()).hexdigest()[:10], after=str(len(items)), answers=answers)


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
        path = urlparse(self.path).path
        if path == "/api/info":
            calls.append("info")
            self.reply(pid=os.getpid(), version="2.6.4")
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

    def do_PATCH(self):
        assert self.path == f"/api/session/{session}"
        self.reply()

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        url = urlparse(self.path)
        if url.path == "/api/experimental/fs/write":
            path, = parse_qs(url.query)["path"]
            assert path == "/uploads/" + hashlib.sha256(body).hexdigest()
            parts[path.rsplit("/", 1)[1]] = body
            return self.reply(data={"path": path})
        data = json.loads(body or "{}")
        op = self.path.split("/")[-1]
        if offline.is_set():
            return self.connection.shutdown(socket.SHUT_RDWR)
        calls.append(op)
        if op == "version":
            # The connection has to check this before anything else.
            assert calls.pop() == op
            checked.append(op)
            self.reply(output={"version": os.environ["VOXPANE_VERSION"]})
        elif op == "models":
            self.reply(output={"models": [
                {"id": model, "name": "Test", "variants": ["high"], "audio": True},
                {"id": "test/text", "name": "Text agent", "variants": [], "audio": False},
                {"id": "test/other", "name": "Very long model display name", "variants": ["extended-reasoning"], "audio": True},
                {"id": "voice/demo", "name": "Demo", "variants": [], "audio": True},
            ], "recent": ["test/audio#high", "test/text", "voice/demo", "test/other"], "uploads": "/uploads"})
        elif op == "model":
            assert self.path == f"/api/session/{session}/model"
            model_choices.put(data["model"])
            self.reply()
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
                with Image.open(io.BytesIO(b"".join(parts[h] for h in region["data"]))) as image:
                    assert image.format == "PNG" and image.size == (100, 20)
                    assert image.convert("RGB").getcolors() == [(2000, (23, 184, 144))]
            else:
                assert data["files"] == []
            assert "wav" not in data
            ogg = b"".join(parts[h] for h in data["ogg"])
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
            assert data["listener"] == "test/audio", data["listener"]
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
            requests, wait = data["input"]["sessions"], data["input"].get("wait")
            if wait:
                followed[:] = [r["id"] for r in requests]
            # Loading a conversation starts without a checkpoint.
            elif any(r["id"] == session and not r["after"] for r in requests):
                calls.append("restore_session")
                assert history_ready.wait(15)
            end = time.monotonic() + 50
            while True:
                items = [conversation(r) for r in requests]
                if wait:
                    items = [i for i, r in zip(items, requests) if i["state"] != r.get("state") or i["after"] != r["after"]]
                if offline.is_set():
                    return self.connection.shutdown(socket.SHUT_RDWR)
                if items or not wait or time.monotonic() > end:
                    break
                time.sleep(.05)
            try:
                self.reply(output={"sessions": items})
            except ConnectionError:
                pass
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

amber = (255, 200, 112)
def warning(image):
    found = [(i % image.width, i // image.width) for i, rgb in enumerate(image.get_flattened_data()) if rgb == amber]
    return found if len(found) > 40 else None

def eventually(check):
    end = time.monotonic() + 10
    while not (result := check()):
        assert time.monotonic() < end, calls
        time.sleep(.05)
    return result

def sent(count):
    eventually(lambda: calls.count("voice_send") >= count)
    assert calls.count("voice_send") == count, calls

def find_region(image, color):
    points = [(p%image.width,p//image.width) for p,rgb in enumerate(image.get_flattened_data()) if rgb==color]
    return points[len(points)//2] if len(points)>5000 else None

def color_region(name, color):
    return until(name, lambda image: find_region(image, color))

def no_color(name, color):
    until(name, lambda image: color not in set(image.get_flattened_data()))


def record():
    run("xdotool", "keydown", "ctrl+shift+k")
    eventually(recording)
    time.sleep(.5)
    run("xdotool", "keyup", "ctrl+shift+k")

def recording():
    command = ["xdotool", "search", "--onlyvisible", "--name", "^Recording"]
    return subprocess.run(command, capture_output=True).stdout

def keys(*names):
    run("xdotool", "key", "--delay", "120", *names)
    time.sleep(.35)


server = ThreadingHTTPServer(("127.0.0.1", 0), API)
threading.Thread(target=server.serve_forever, daemon=True).start()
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

def stacked(*windows):
    order = [int(w, 16) for w in run("xprop", "-root", "_NET_CLIENT_LIST_STACKING").split("#")[1].split(",")]
    positions = [order.index(int(w)) for w in windows]
    return positions == sorted(positions)

def geometry(window):
    return dict(line.split("=") for line in run("xdotool", "getwindowgeometry", "--shell", window).splitlines())

def toggle_pin(window):
    geo = geometry(window)
    x = int(geo["X"]) + int(geo["WIDTH"]) - 62
    activate(x, int(geo["Y"]) + 23)

def close(window):
    geo = geometry(window)
    run("xdotool", "mousemove", str(int(geo["X"]) + int(geo["WIDTH"]) - 24), str(int(geo["Y"]) + 23), "click", "1")
    time.sleep(.35)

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
    # The first launch connects to this computer and opens the settings, which load the models once more.
    eventually(lambda: calls.count("models") >= 2)
    time.sleep(1)
    # Configuring a conversation is local until the first recording.
    run("xdotool", "key", "--delay", "30", "ctrl+shift+k", "ctrl+shift+k")
    # No window is active for a moment while this one opens, which xdotool reports as an error.
    eventually(lambda: subprocess.run(["xdotool", "getactivewindow", "getwindowname"],
                                      capture_output=True, text=True).stdout.strip() == "Voxpane")
    # Escape leaves the window open.
    color_region("compose", (39, 68, 76))
    window = run("xdotool", "getactivewindow")
    keys("Escape")
    assert run("xdotool", "getactivewindow") == window
    close(window)
    # Silence is not sent.
    run("pactl","set-source-mute","mic","1")
    record()
    time.sleep(1)
    assert "voice_send" not in calls and "create_session" not in calls, calls
    run("pactl","set-source-mute","mic","0")
    profiles = home / ".config/de.farsight-cda.voxpane/profiles.json"
    screenshot("settings")
    saved = json.loads(profiles.read_text())
    assert len(saved["entries"]) == 1 and saved["entries"][0]["local"]
    assert saved["selected"] == saved["entries"][0]["id"] and checked
    assert "fixture" not in profiles.read_text()
    before=run("xdotool","getwindowfocus")
    record()
    sent(1)
    x,y=color_region("answer", (23,184,144))
    assert run("xdotool", "getwindowfocus") == before
    window=activate(x,y)
    assert run("xdotool", "getwindowfocus") != before, "Click did not activate the card"
    # The native title follows the displayed answer.
    eventually(lambda: run("xdotool", "getwindowname", window) == "Demo")
    # Escape discards a recording but keeps the card open.
    run("xdotool", "keydown", "ctrl+shift+k")
    eventually(recording)
    run("xdotool", "keydown", "Escape", "keyup", "ctrl+shift+k", "keyup", "Escape")
    eventually(lambda: not recording())
    time.sleep(.5)
    assert run("xdotool", "getactivewindow") == window
    assert calls.count("voice_send") == 1, calls
    # Without a recording it does nothing.
    keys("Escape")
    assert run("xdotool", "getactivewindow") == window
    # Change the reasoning level while the first turn is still busy.
    geo = geometry(window)
    activate(int(geo["X"]) + 165, int(geo["Y"]) + int(geo["HEIGHT"]) - 24)
    picker = run("xdotool", "search", "--sync", "--onlyvisible", "--name", "^Voxpane .* Model$")
    eventually(lambda: run("xdotool", "getactivewindow") == picker)
    keys("Return", "Tab", "Tab", "Tab", "Down")
    assert model_choices.get(timeout=5) == {"providerID": "test", "id": "audio", "variant": "high"}
    keys("Escape", "Escape")
    eventually(lambda: run("xdotool", "getactivewindow") == window)
    assert not pinned(window)
    toggle_pin(window)
    eventually(lambda: pinned(window))
    # The dialog replaces the native answer view with a blurred still.
    def ask(id, *keys):
        pending.append({"id": id, "metadata": {"kind": "question"}, "fields": [{"key": k, "type": "string"} for k in keys]})
    def press(color, name):
        # The first option or the button at the bottom, without a hover color.
        run("xdotool", "mousemove", "5", "790")
        def find(image):
            geo = geometry(window)
            left, top = int(geo["X"]), int(geo["Y"])
            box = image.crop((left, top, left + int(geo["WIDTH"]), top + int(geo["HEIGHT"])))
            found = [i for i, rgb in enumerate(box.get_flattened_data()) if rgb == color]
            if len(found) > 1000:
                first = found[0] if color == option else found[-1]
                return left + first % box.width, top + first // box.width + (12 if color == option else -12)
        until(name, find)
        # The window may still be growing for the dialog.
        time.sleep(.5)
        activate(*until(name, find))
    option, send = (44, 57, 80), (146, 188, 255)
    ask("frm_a", "q0")
    press(option, "question")
    eventually(lambda: replies)
    assert replies == [{"q0": "Yes"}], (replies, calls)
    color_region("question-answered", (23,184,144))
    # A recording waits for the other parts and names the question it answers.
    ask("frm_b", "q0", "q1")
    no_color("question-second", (23,184,144))
    time.sleep(.5)
    record()
    time.sleep(1)
    assert not spoken and calls.count("voice_send") == 1, calls
    press(option, "question-second")
    press(send, "question-send")
    eventually(lambda: len(replies) == 2)
    assert spoken == ["Continue q0?"], spoken
    assert replies[1] == {"q0": "The user answered by voice. See their next messages.", "q1": "Yes"}, replies
    color_region("question-sent", (23,184,144))
    # Finish the turn during an outage. Reconnect must recover the
    # background answer from the checkpoint, without replaying the prompt.
    offline.set()
    background_done.set()
    # Only a longer outage disconnects. The footer then says so.
    until("outage", warning)
    offline.clear()
    color_region("reconnected", (18,120,171))
    navigate(window,False)
    color_region("previous-answer", (23,184,144))
    assert pinned(window) and calls.count("voice_send") == 1, calls
    # Crop the solid part of the native preview and send it with the next recording.
    geo = geometry(window)
    mic = (str(int(geo["X"]) + int(geo["WIDTH"]) - 101), str(int(geo["Y"]) + 23))
    activate(int(mic[0]) - 39, int(mic[1]))
    eventually(lambda: int(geometry(window)["HEIGHT"]) >= 300)
    time.sleep(.5)
    geo = geometry(window)
    left, top, width, height = (int(geo[k]) for k in ("X", "Y", "WIDTH", "HEIGHT"))
    activate(left + width // 2 + 115, top + height // 2 + 22)
    _, stripe = color_region("region", (23,184,144))
    middle = left + width // 2
    run("xdotool", "mousemove", str(middle - 50), str(stripe - 10), "mousedown", "1",
        "mousemove", str(middle + 50), str(stripe + 10), "mouseup", "1")
    time.sleep(.3)
    activate(left + width - 42, top + height - 24)
    color_region("region-attached", (23,184,144))
    # Moving off the microphone after recording starts must not drag the window.
    run("xdotool", "mousemove", *mic, "mousedown", "1")
    eventually(recording)
    run("xdotool", "mousemove_relative", "25", "0")
    time.sleep(1.5)
    run("xdotool", "mouseup", "1")
    sent(2)
    no_color("follow-up", (23,184,144))
    # OpenCode keeps working during an update. The restored window follows the same turn.
    history_ready.set()
    update = launch(2)
    assert update.wait(timeout=20)==0 and version()=="2", "A busy session blocked the update"
    activate(*color_region("restored-busy", (18,120,171)))
    record()
    x,y=color_region("followup", (33,133,239))
    assert calls.count("create_session") == 1 and calls.count("voice_send") == 3, calls
    window=activate(x,y)
    assert pinned(window), "Restoration should pin a finished answer by default"
    color_region("detail", (255,113,52))
    # Zoom the native view with the keyboard in the title bar and then in the answer.
    def stripe():
        image = until("zoom", lambda image: image)
        rows = [i // image.width for i, rgb in enumerate(image.get_flattened_data()) if rgb == (255,113,52)]
        return rows[-1] - rows[0] + 1 if rows else 0
    normal = stripe()
    geo = geometry(window)
    activate(int(geo["X"]) + 200, int(geo["Y"]) + 23)
    keys("ctrl+plus", "ctrl+plus")
    eventually(lambda: stripe() > 1.25 * normal)
    # Zooming leaves the size of the window alone.
    time.sleep(1)
    assert geometry(window) == geo
    # The color is a link, so click next to it.
    activate(int(geo["X"]) + 12, color_region("zoomed", (255,113,52))[1])
    keys("ctrl+minus")
    eventually(lambda: normal < stripe() < 1.25 * normal)
    keys("ctrl+0")
    eventually(lambda: stripe() == normal)
    time.sleep(1)
    assert geometry(window) == geo
    activate(*color_region("pdf-link", (34,204,102)))
    height = int(geometry(window)["HEIGHT"])
    color_region("pdf", (255,0,0))
    assert int(geometry(window)["HEIGHT"]) >= height, "The window shrank while the PDF was loading"
    keys("ctrl+plus", "ctrl+plus", "ctrl+0")
    color_region("pdf-reset", (255,0,0))
    # Escape leaves the PDF and then the linked page, but never the conversation.
    keys("Escape")
    color_region("pdf-back", (255,113,52))
    keys("Escape")
    color_region("answer", (33,133,239))
    keys("Escape")
    assert run("xdotool", "getactivewindow") == window
    # Open an earlier conversation by voice, then close only that one.
    record()
    history = activate(*color_region("history", (174,64,153)))
    # Conversations finishing in the background stay behind the one in use.
    def finish():
        working.set()
        eventually(lambda: not pinned(window))
        working.clear()
        updates = calls.count("voice_update")
        eventually(lambda: calls.count("voice_update") > updates)
        time.sleep(1)
        assert stacked(window, history), "A finished conversation covers the focused one"
        assert run("xdotool", "getactivewindow") == history
    assert history != window and pinned(history)
    finish()
    assert pinned(window)
    toggle_pin(history)
    eventually(lambda: not pinned(history))
    finish()
    assert not pinned(window), "The focused conversation is not pinned"
    # Leaving it lets the finished one come forward.
    run("xdotool", "windowactivate", "--sync", window)
    eventually(lambda: pinned(window))
    run("xdotool", "windowactivate", "--sync", history)
    close(history)
    lists = list((home / ".local/share/de.farsight-cda.voxpane/sessions").glob("*.json"))
    assert len(lists) == 1
    eventually(lambda: json.loads(lists[0].read_text()) == [session])
    # A cold launch of the installed binary restores the remaining one.
    os.killpg(update.pid, signal.SIGTERM)
    time.sleep(.8)
    cold = subprocess.Popen([install / "current/voxpane"], start_new_session=True)
    launchers.append(cold)
    window = activate(*color_region("cold-start", (33,133,239)))
    assert calls.count("restore_session") == 2 and calls.count("voice_send") == 4, calls
    # A recording that could not be sent stays in the window until it was sent.
    fail_prompt.set()
    record()
    until("not-sent", warning)
    assert len(rejected) == 1 and not resent
    close(window)
    time.sleep(.5)
    found = until("close-warning", warning)
    # Nothing but this window has the recording, so an update has to wait for it.
    blocked = launch(3)
    request = install / "stop"
    eventually(lambda: request.exists() and "recordings" in request.read_text())
    assert blocked.poll() is None and version() == "2"
    fail_prompt.clear()
    # The label of the button is the last amber text in the footer.
    bottom = max(y for _, y in found)
    activate(*max((x, y) for x, y in found if y > bottom - 20))
    eventually(lambda: resent)
    assert resent == rejected, (rejected, resent)
    assert blocked.wait(timeout=20) == 0 and version() == "3"
    # Closing a busy conversation forgets it. OpenCode continues on its own.
    window = activate(*color_region("updated", (33,133,239)))
    working.set()
    eventually(lambda: not pinned(window))
    close(window)
    eventually(lambda: json.loads(lists[0].read_text()) == [])
    eventually(lambda: followed == [])
    assert launch(1).wait(timeout=10) == 0 and version() == "3"
    print("PASS: Ogg Opus, focus, questions, reconnect, attachment, busy update, artifact, history, persistence, resend, downgrade prevention")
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
