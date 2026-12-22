"""Small client for a private `opencode serve` used by the kiro-agent API tests.

Reads the server password from serve.log next to this file. Only talks to 127.0.0.1.
"""
import base64, json, os, re, subprocess, time, urllib.request, urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
BASE = "http://127.0.0.1:4917"
# The private server started by run-api-tests.sh. Only its kiro-cli processes are counted or killed.
SERVER = os.environ["OC_SERVER_PID"]


def _password():
    with open(os.path.join(HERE, "serve.log")) as f:
        return re.search(r"server password (\S+)", f.read()).group(1)


AUTH = "Basic " + base64.b64encode(f"opencode:{_password()}".encode()).decode()


def call(method, path, body=None, timeout=600):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"Authorization": AUTH, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"{method} {path} -> {e.code}: {e.read()[:400]!r}")


def create(directory, model="claude-haiku-5.5", permissions=None):
    body = {"model": {"providerID": "kiro-agent", "id": model}, "location": {"directory": directory}}
    if permissions is not None:
        body["permissions"] = permissions
    return call("POST", "/api/session", body)


def prompt(sid, text, files=None):
    body = {"text": text}
    if files:
        body["files"] = files
    return call("POST", f"/api/session/{sid}/prompt", body)


def messages(sid):
    return call("GET", f"/api/session/{sid}/message")


def _descendants(pid):
    found, todo = set(), [pid]
    while todo:
        out = subprocess.run(["pgrep", "-P", todo.pop()], capture_output=True, text=True).stdout.split()
        todo += [child for child in out if child not in found]
        found.update(out)
    return found


def acp_pids():
    """kiro-cli acp processes started by the test server, so other OpenCode or Kiro sessions are never touched."""
    out = subprocess.run(["pgrep", "-f", "kiro-cli acp"], capture_output=True, text=True).stdout
    return set(out.split()) & _descendants(SERVER)


def acp_count():
    return len(acp_pids())
