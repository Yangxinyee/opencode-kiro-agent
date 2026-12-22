#!/usr/bin/env python3
"""Runs kiro-cli and writes "<process> <requested level> <level Kiro reports>" to $KIRO_EFFORT_LOG for every effort change
("unsupported" if the model has none). Used through OPENCODE_KIRO_PATH."""
import json, os, shutil, subprocess, sys, threading

kiro = shutil.which("kiro-cli")
if sys.argv[1:2] != ["acp"]:
    os.execv(kiro, [kiro, *sys.argv[1:]])
p = subprocess.Popen([kiro, *sys.argv[1:]], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
asked = {}


def replies():
    for line in iter(p.stdout.readline, b""):
        message = json.loads(line) if line.startswith(b"{") else {}
        if "method" not in message and message.get("id") in asked:
            options = (message.get("result") or {}).get("configOptions") or []
            level = next((o["currentValue"] for o in options if o["id"] == "effortLevel"), "unsupported")
            with open(os.environ["KIRO_EFFORT_LOG"], "a") as log:
                log.write(f"{p.pid} {asked[message['id']]} {level}\n")
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()


threading.Thread(target=replies, daemon=True).start()
for line in iter(sys.stdin.buffer.readline, b""):
    message = json.loads(line) if line.startswith(b"{") else {}
    if (message.get("params") or {}).get("configId") == "effortLevel":
        asked[message["id"]] = message["params"]["value"]
    p.stdin.write(line)
    p.stdin.flush()
p.stdin.close()
p.wait()
