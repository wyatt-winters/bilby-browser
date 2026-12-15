#!/usr/bin/env python3
"""Bilby Browser under systemd (Muse's copy): pick the display, watch Muse's desk, hand exits to systemd.

  where = desk    on Muse's desk (X display :7) when it's really running, otherwise an invisible Xvfb display;
                  when the desk turns on later, the browser restarts onto it (tabs and sign-ins come back)
  where = hidden  always invisible
  where = screen  your own session's display if there is one, else invisible

Exits with the browser's exit code so systemd's Restart= and StartLimit= decide what happens next.
Called by /usr/bin/bilby-browser --service:  bilby-service.py WHERE APP DESK_XAUTH [browser args...]
"""
import os
import shutil
import signal
import socket
import subprocess
import sys
import time

DESK_SOCKET = "/tmp/.X11-unix/X7"


def say(msg):
    print(f"bilby-browser: {msg}", flush=True)


def desk_alive(xauth):
    """Muse's desk counts only if its X server answers: a leftover socket file from a desk that was switched off doesn't."""
    if not (os.path.isfile(xauth) and os.path.exists(DESK_SOCKET)):
        return False
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(1)
    try:
        s.connect(DESK_SOCKET)
        return True
    except OSError:
        return False
    finally:
        s.close()


def main():
    where, app, xauth, args = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
    if not shutil.which("xvfb-run"):
        say("xvfb is missing (sudo apt install xvfb xauth)")
        return 1
    child = None

    def stop(*_):
        if child and child.poll() is None:
            try:
                os.killpg(child.pid, signal.SIGTERM)
                child.wait(12)
            except (ProcessLookupError, subprocess.TimeoutExpired):
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        sys.exit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    desk_refused = False
    while True:
        env = dict(os.environ)
        if where == "desk" and not desk_refused and desk_alive(xauth):
            mode = "desk"
            env.update(DISPLAY=":7", XAUTHORITY=xauth)
            env.pop("WAYLAND_DISPLAY", None)
            cmd = [app, "--ozone-platform=x11", *args]
        elif where == "screen" and (env.get("DISPLAY") or env.get("WAYLAND_DISPLAY")):
            mode = "screen"
            cmd = [app, "--ozone-platform-hint=auto", *args]
        else:
            mode = "hidden"
            cmd = ["xvfb-run", "-a", "-s", "-screen 0 1600x1000x24", app, "--headless", "--ozone-platform=x11", *args]
        say({"desk": "starting on Muse's desk", "screen": "starting on your screen", "hidden": "starting on an invisible display"}[mode])
        started = time.time()
        child = subprocess.Popen(cmd, env=env, start_new_session=True)   # own process group: stop/move kills all of it
        moved = False
        tick = 0
        while child.poll() is None:
            time.sleep(1)
            tick += 1
            if tick % 10 == 0 and where == "desk" and mode == "hidden" and not desk_refused and desk_alive(xauth):
                say("Muse's desk is on, moving there")
                try:
                    os.killpg(child.pid, signal.SIGTERM)
                    child.wait(12)
                except (ProcessLookupError, subprocess.TimeoutExpired):
                    try:
                        os.killpg(child.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    child.wait()
                moved = True
                break
        if moved:
            continue
        rc = child.returncode
        if mode == "desk" and not desk_alive(xauth):
            say("Muse's desk turned off, carrying on invisibly")
            continue
        if mode == "desk" and time.time() - started < 20 and rc != 0:
            say(f"Muse's desk didn't take the window (exit {rc}), using an invisible display")
            desk_refused = True
            continue
        # Anything else (crashed, killed, closed): leave it to systemd, which restarts it.
        say(f"browser exited ({rc})")
        return rc if rc > 0 else (128 - rc if rc < 0 else 0)


if __name__ == "__main__":
    sys.exit(main())
