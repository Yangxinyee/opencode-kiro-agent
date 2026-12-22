"""API-level scenarios for kiro-agent against a private `opencode serve` (see run-api-tests.sh).

T1 cancel mid-generation, then continue
T2 cancel while a tool call waits for an OpenCode permission prompt, then continue
T3 approve a permission prompt (the parked call resumes after the user's decision)
T4 image and PDF tool results
T5 mid-turn user message while a tool waits (steering)
T6 two sessions running at the same time
T7 the process dies; the next turn loads the same Kiro session
T8 token estimates and tok/s timing
T9 deleting a chat deletes its Kiro session
T10 a 120-page PDF as a tool result, including a scanned page
T11 the same PDF attached to the prompt (Kiro reads it natively)
T12 the Kiro session is deleted from outside; the next turn replays the history
T13 tool results over Kiro's 30,000-character limit: a text file and a PDF, read in pages
"""
import json, os, random, struct, subprocess, sys, threading, time, zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import api

HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.path.join(HERE, "api-work")
results = []


def check(name, ok, detail=""):
    results.append((name, ok))
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f": {detail}"), flush=True)


def idle_count(sid):
    return sum(1 for m in api.messages(sid)["data"] if m.get("type") == "idle")


def kiro_sessions():
    # Kiro's own list of sessions for the work folder
    out = subprocess.run(["kiro-cli", "chat", "--list-sessions", "--format", "json"], cwd=WORK, capture_output=True, text=True).stdout
    return {s["sessionId"] for entry in json.loads(out or "[]") for s in entry["sessions"]}


def wait_idle(sid, before, timeout=240):
    end = time.time() + timeout
    while time.time() < end:
        if idle_count(sid) > before:
            return True
        time.sleep(1.5)
    return False


def last_reply(sid):
    text = []
    for m in api.messages(sid)["data"]:  # newest first
        if m.get("type") == "user":
            break
        if m.get("type") == "assistant":
            text = [c.get("text", "") for c in m.get("content", []) if c.get("type") == "text"] + text
    return "".join(text)


def tools_used(sid):
    out = []
    for m in api.messages(sid)["data"]:
        for c in m.get("content", []) or []:
            if c.get("type") == "tool":
                out.append((c.get("name") or c.get("tool"), (c.get("state") or {}).get("status")))
    return out


def ask(sid, text, timeout=240):
    before = idle_count(sid)
    api.prompt(sid, text)
    ok = wait_idle(sid, before, timeout)
    return ok, last_reply(sid)


def pending_permissions(sid):
    return api.call("GET", f"/api/session/{sid}/permission")["data"]


def wait_permission(sid, timeout=120):
    end = time.time() + timeout
    while time.time() < end:
        p = pending_permissions(sid)
        if p:
            return p[0]
        time.sleep(1)
    return None


def png(path, rgb, size=64):
    raw = b"".join(b"\x00" + bytes(rgb) * size for _ in range(size))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def pdf(path, text):
    stream = f"BT /F1 24 Tf 72 700 Td ({text}) Tj ET".encode()
    objs = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
            b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream",
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    out, offsets = b"%PDF-1.4\n", []
    for i, o in enumerate(objs, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % i + o + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1) + b"".join(b"%010d 00000 n \n" % o for o in offsets)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref)
    with open(path, "wb") as f:
        f.write(out)


BIG_PDF_CODES = {5: "CEDAR-035", 60: "CLOUD-420", 95: "VIOLET-951", 110: "APPLE-770"}


def big_pdf(path):
    """120 pages, one code per page; page 95 is an image with no text layer, like a scan. Needs PyMuPDF."""
    import fitz
    doc = fitz.open()
    for n in range(1, 121):
        page = doc.new_page(width=595, height=842)
        code = BIG_PDF_CODES.get(n, f"FILLER-{n:03d}")
        if n == 95:
            scan = fitz.open()
            scan.new_page(width=595, height=842).insert_text((72, 120), f"Page {n}. The scanned code is {code}.", fontsize=20)
            page.insert_image(page.rect, pixmap=scan[0].get_pixmap(dpi=100))
        else:
            page.insert_text((72, 120), f"Page {n}. The code on this page is {code}.", fontsize=16)
    doc.save(path)


WORDS = "alpha bravo cargo delta ember fable grove harbor inlet jungle kettle lagoon meadow nectar orbit".split()


def long_log(path):
    """About 45,000 characters with ten random codes spread over it."""
    codes = [f"CODE-{n}" for n in random.sample(range(10000, 99999), 10)]
    lines = [f"line {n}: " + " ".join(random.choices(WORDS, k=11)) for n in range(1, 561)]
    for i, code in enumerate(codes):
        lines[28 + i * 56] = f"line {29 + i * 56}: marker {code}"
    with open(path, "w") as f:
        f.write("\n".join(lines) + "\n")
    return codes


def long_pdf(path):
    """40 pages full of text, about 110,000 characters, with a random code on some pages. Needs PyMuPDF."""
    import fitz
    doc, codes = fitz.open(), {}
    for n in range(1, 41):
        lines = [" ".join(random.choices(WORDS, k=12)) for _ in range(38)]
        if n in (3, 18, 33):
            codes[n] = f"CODE-{random.randint(10000, 99999)}"
            lines[20] = f"The marker on this page is {codes[n]}."
        doc.new_page().insert_text((50, 60), "\n".join(lines), fontsize=9)
    doc.save(path)
    return codes


def big_pdf_ok(reply):
    return all(code in reply for code in BIG_PDF_CODES.values())


def main():
    os.makedirs(WORK, exist_ok=True)
    with open(os.path.join(WORK, "notes.txt"), "w") as f:
        f.write("the magic word is MANGO-77\n")
    png(os.path.join(WORK, "red.png"), (230, 20, 20))
    pdf(os.path.join(WORK, "doc.pdf"), "The secret code is PDF-4417")
    big_pdf(os.path.join(WORK, "big.pdf"))
    allow_all = [{"action": "*", "resource": "*", "effect": "allow"}]
    ask_read = allow_all + [{"action": "read", "resource": "*", "effect": "ask"}]

    # T1 cancel mid-generation, then continue
    s = api.create(WORK, permissions=allow_all)["data"]["id"]
    before = idle_count(s)
    existing = api.acp_pids()
    api.prompt(s, "Write a 2000-word story about a lighthouse keeper named Ada.")
    time.sleep(8)
    mine = api.acp_pids() - existing
    api.call("POST", f"/api/session/{s}/interrupt")
    check("T1 kiro process running before cancel", len(mine) >= 1, f"new={mine}")
    check("T1 turn ends after cancel", wait_idle(s, before, 60))
    # As in claude-agent, a cancelled turn keeps its process.
    check("T1 kiro process kept after cancel", bool(mine & api.acp_pids()), f"new={mine}")
    ok, reply = ask(s, "In one short sentence: what was the name of the keeper in the story I asked for?")
    check("T1 next turn remembers the conversation", ok and "Ada" in reply, reply[:200])

    # T2 cancel while a tool call waits for permission
    s = api.create(WORK, permissions=ask_read)["data"]["id"]
    before = idle_count(s)
    existing = api.acp_pids()
    api.prompt(s, "Use the read tool to read notes.txt and tell me the magic word.")
    perm = wait_permission(s)
    mine = api.acp_pids() - existing
    check("T2 OpenCode asks permission for Kiro's tool call", perm is not None)
    api.call("POST", f"/api/session/{s}/interrupt")
    check("T2 turn ends after cancel", wait_idle(s, before, 60))
    check("T2 kiro process kept after cancel", bool(mine & api.acp_pids()), f"new={mine}")
    ok, reply = ask(s, "Reply with exactly: AFTER-CANCEL")
    check("T2 next turn works", ok and "AFTER-CANCEL" in reply, reply[:200])

    # T3 approve a permission prompt after a pause
    s = api.create(WORK, permissions=ask_read)["data"]["id"]
    before = idle_count(s)
    api.prompt(s, "Use the read tool to read notes.txt and reply with the magic word only.")
    perm = wait_permission(s)
    time.sleep(20)  # the user takes a while to decide
    if perm:
        api.call("POST", f"/api/session/{s}/permission/{perm['id']}/reply", {"decision": "once"})
    check("T3 turn finishes after approval", wait_idle(s, before))
    reply = last_reply(s)
    check("T3 approved tool result reaches Kiro", "MANGO-77" in reply, reply[:200])

    # T4 image and PDF tool results
    s = api.create(WORK, permissions=allow_all)["data"]["id"]
    ok, reply = ask(s, "Use the read tool on red.png and on doc.pdf. Then answer in one line: "
                       "COLOR=<the dominant color of the image> CODE=<the secret code in the PDF>.")
    used = tools_used(s)
    check("T4 read tool ran on both files", sum(1 for n, st in used if n == "read" and st == "completed") >= 2, str(used))
    check("T4 image reached Kiro", "red" in reply.lower(), reply[:200])
    # The plugin turns a PDF into text and page images, since Kiro ignores PDF resources in tool results.
    check("T4 PDF reached Kiro", "PDF-4417" in reply, reply[:200])

    # T5 user message sent while a tool call waits (steering)
    s = api.create(WORK, permissions=ask_read)["data"]["id"]
    before = idle_count(s)
    api.prompt(s, "Use the read tool to read notes.txt, then tell me the magic word.")
    perm = wait_permission(s)
    api.prompt(s, "Also: end your answer with the word BANANA.")
    time.sleep(2)
    if perm:
        api.call("POST", f"/api/session/{s}/permission/{perm['id']}/reply", {"decision": "once"})
    wait_idle(s, before)
    time.sleep(3)
    wait_idle(s, before + 1, 120)
    reply = last_reply(s)
    check("T5 steered message is honored", "MANGO-77" in reply and "BANANA" in reply.upper(), reply[:300])

    # T6 two sessions at the same time
    with open(os.path.join(WORK, "x.txt"), "w") as f:
        f.write("x=19\n")
    with open(os.path.join(WORK, "y.txt"), "w") as f:
        f.write("y=23\n")
    a = api.create(WORK, permissions=allow_all)["data"]["id"]
    b = api.create(WORK, permissions=allow_all)["data"]["id"]
    out = {}
    peak = [0]

    def run(sid, text, key):
        out[key] = ask(sid, text)

    threads = [threading.Thread(target=run, args=(a, "Read x.txt with the read tool and reply with x*2 as a number only.", "a")),
               threading.Thread(target=run, args=(b, "Read y.txt with the read tool and reply with y*3 as a number only.", "b"))]
    for t in threads:
        t.start()
    while any(t.is_alive() for t in threads):
        peak[0] = max(peak[0], api.acp_count())
        time.sleep(0.5)
    check("T6 session A correct", out["a"][0] and "38" in out["a"][1], out["a"][1][:100])
    check("T6 session B correct", out["b"][0] and "69" in out["b"][1], out["b"][1][:100])
    check("T6 at least two kiro processes", peak[0] >= 2, f"peak={peak[0]}")

    # T7 resume: the conversation's process dies; the next turn loads the same Kiro session instead of starting one
    s = api.create(WORK, permissions=allow_all)["data"]["id"]
    existing = api.acp_pids()
    ok, reply = ask(s, "Remember the code word ORCHID-58. Reply OK.")
    mine = api.acp_pids() - existing
    kiro_before = kiro_sessions()
    for pid in mine:
        subprocess.run(["kill", "-9", pid])
    time.sleep(2)
    ok, reply = ask(s, "What was the code word? Reply with it only.")
    check("T7 resumed turn remembers", ok and "ORCHID-58" in reply, reply[:200])
    check("T7 no new Kiro session after the restart", kiro_sessions() == kiro_before, f"{len(kiro_before)} -> {len(kiro_sessions())}")

    # T12 the Kiro session is gone after a restart: the next turn replays the history into a new one
    others = kiro_sessions()
    s = api.create(WORK, permissions=allow_all)["data"]["id"]
    existing = api.acp_pids()
    ok, reply = ask(s, "Remember the code word TULIP-26. Reply OK.")
    for pid in api.acp_pids() - existing:
        subprocess.run(["kill", "-9", pid])
    time.sleep(2)
    lost = kiro_sessions() - others
    for kiro_id in lost:
        subprocess.run(["kiro-cli", "chat", "--delete-session", kiro_id], cwd=WORK, capture_output=True)
    check("T12 Kiro session deleted", len(lost) >= 1 and not (lost & kiro_sessions()), str(lost))
    ok, reply = ask(s, "What was the code word? Reply with it only.")
    check("T12 history replayed into a new session", ok and "TULIP-26" in reply, reply[:200])
    check("T12 lost session was not recreated", not (lost & kiro_sessions()), str(lost & kiro_sessions()))

    # T8 token estimates and output speed
    steps = [m for m in api.messages(s)["data"] if m.get("type") == "assistant"]
    last = steps[0] if steps else {}
    tokens, times = last.get("tokens", {}), last.get("time", {})
    check("T8 input tokens reported", tokens.get("input", 0) > 1000, json.dumps(tokens))
    check("T8 output tokens reported", tokens.get("output", 0) > 0, json.dumps(tokens))
    check("T8 timing for tok/s present", "firstToken" in times and "streamed" in times, json.dumps(times))
    check("T8 marked as estimates", last.get("native", {}).get("estimatedTokens") is True, json.dumps(last.get("native")))

    # T9 deleting the OpenCode session deletes its Kiro session
    before = kiro_sessions()
    s = api.create(WORK, permissions=allow_all)["data"]["id"]
    ask(s, "Reply with exactly: OK")
    created = kiro_sessions() - before
    api.call("DELETE", f"/api/session/{s}")
    end = time.time() + 30
    while time.time() < end and created & kiro_sessions():
        time.sleep(1)
    check("T9 Kiro session created for the chat", len(created) >= 1, str(created))
    check("T9 Kiro session deleted with the chat", bool(created) and not (created & kiro_sessions()), str(created & kiro_sessions()))

    # T10 a long PDF as a tool result
    question = "Answer in one line: p5=<code on page 5> p60=<code on page 60> p95=<code on page 95> p110=<code on page 110>."
    s = api.create(WORK, permissions=allow_all)["data"]["id"]
    ok, reply = ask(s, "Use the read tool on big.pdf, then answer from it. " + question, timeout=420)
    check("T10 long PDF tool result: all four pages read (incl. scanned page 95)", big_pdf_ok(reply), reply[:300])

    # T11 the same PDF attached to the prompt
    s = api.create(WORK, permissions=allow_all)["data"]["id"]
    before = idle_count(s)
    api.prompt(s, "Do not use any tools; answer from the attached PDF. " + question,
               files=[{"uri": "file://" + os.path.join(WORK, "big.pdf"), "name": "big.pdf"}])
    wait_idle(s, before, timeout=420)
    reply = last_reply(s)
    check("T11 long PDF attachment: all four pages read (incl. scanned page 95)", big_pdf_ok(reply), reply[:300])

    # T13 results over Kiro's size limit reach it in pages
    log_codes = long_log(os.path.join(WORK, "long.log"))
    pdf_codes = long_pdf(os.path.join(WORK, "long.pdf"))
    s = api.create(WORK, permissions=allow_all)["data"]["id"]
    ok, reply = ask(s, "Read long.log with the read tool, once. List every CODE-xxxxx marker in it, and nothing else.", timeout=300)
    check("T13 long text result: all ten codes read", ok and all(c in reply for c in log_codes), reply[:300])
    check("T13 paging stays out of OpenCode", tools_used(s) == [("read", "completed")], str(tools_used(s)))
    s = api.create(WORK, permissions=allow_all)["data"]["id"]
    ok, reply = ask(s, "Read long.pdf with the read tool. What is the CODE-xxxxx marker on PDF page 33? Reply with it only.", timeout=300)
    check("T13 long text PDF: code deep in the document read", ok and pdf_codes[33] in reply, reply[:300])

    passed = sum(1 for _, ok in results if ok)
    print(f"passed={passed} failed={len(results) - passed}")
    sys.exit(0 if passed == len(results) else 1)


if __name__ == "__main__":
    main()
