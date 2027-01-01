import ast, asyncio, json, math, os, pathlib, struct, sys, threading
slot = sys.argv[1]
def show(**values):
    print(json.dumps(values, ensure_ascii=False), flush=True)

if slot == "M2":
    try:
        from twscrape.db import DB
    except Exception as exc:
        show(importError=type(exc).__name__, message=str(exc))
        sys.exit(0)

    async def probe():
        try:
            async with DB(":memory:") as db:
                async with db.execute("PRAGMA user_version") as cursor:
                    version = (await cursor.fetchone())[0]
                async with db.execute("SELECT restricted FROM accounts") as cursor:
                    await cursor.fetchall()
                show(version=version, schema="restricted available")
        except Exception as exc:
            show(error=type(exc).__name__, message=str(exc))
    asyncio.run(probe())
    show(nonDaemonWorkers=[t.name for t in threading.enumerate() if t is not threading.main_thread() and not t.daemon])

elif slot == "M3":
    from retrying import Retrying, retry
    def execute(fn):
        try:
            return {"result":fn()}
        except Exception as exc:
            return {"error":type(exc).__name__, "message":str(exc)}
    def attempt():
        calls = []
        def operation():
            calls.append(1)
            if len(calls) <= 2:
                raise ValueError("retry")
            return "ok"
        result = execute(lambda: Retrying(stop_max_attempt_number=2).call(operation))
        return {"calls":len(calls), **result}
    def fail():
        raise ValueError("failure")
    show(decorator=execute(lambda: retry()(lambda: "ok")()),
         bareDecorator=execute(lambda: retry(lambda: "ok")()),
         boundedAttempt=attempt(), fixedWait=Retrying(wait_fixed=50).wait(1,0),
         defaultWait=Retrying().wait(1,0),
         reraise=execute(lambda: Retrying(stop_max_attempt_number=1).call(fail)),
         increments=[Retrying(wait_incrementing_start=v, wait_incrementing_increment=50).wait(n,0)
                     for v in (None,-50,0,50,500) for n in (1,2,3)])

elif slot == "M4":
    from sqlglot import parse_one
    from sqlglot.diff import diff
    cases = [
        ("SELECT a, b, c, d, e", "SELECT a, b, c, x, y"),
        ("SELECT a FROM t", "SELECT a FROM t WHERE a > 0"),
        ("SELECT a, a, b", "SELECT a, b, a"),
        ("SELECT 1", "SELECT 2"),
        ("SELECT 1 AS x", "SELECT 1 AS y"),
        ("SELECT a FROM t JOIN x ON t.id = x.id", "SELECT b FROM t JOIN x ON t.id = x.id"),
    ]
    observations = []
    for a,b in cases:
        for match in (None,[],True):
            src,tgt = parse_one(a),parse_one(b)
            matchings = [(src,tgt)] if match is True else match
            edits = diff(src,tgt,matchings=matchings)
            observations.append(sorted(repr(edit) for edit in edits))
    show(edits=observations)

elif slot == "M5":
    import humanize
    # Compile only the original Spanish ordinal messages into a temporary gettext catalog.
    po = pathlib.Path("src/humanize/locale/es_ES/LC_MESSAGES/humanize.po").read_text(encoding="utf8")
    messages = {"":"Content-Type: text/plain; charset=UTF-8\n"}
    for block in po.split("\n\n"):
        lines = block.splitlines()
        context = next((ast.literal_eval(l[8:]) for l in lines if l.startswith("msgctxt ")), None)
        if not context or not context.endswith((" (male)", " (female)")):
            continue
        source = next(ast.literal_eval(l[6:]) for l in lines if l.startswith("msgid "))
        value = next(ast.literal_eval(l[7:]) for l in lines if l.startswith("msgstr "))
        messages[context+"\x04"+source] = value
    assert len(messages) == 21
    keys = sorted(messages)
    def table(items, start):
        offsets = b""
        data = b""
        for item in items:
            entry = item.encode()
            offsets += struct.pack("<2I",len(entry),start+len(data))
            data += entry+b"\0"
        return offsets,data
    n = len(keys)
    headers,ids = table(keys,28+n*16)
    translations,values = table([messages[k] for k in keys],28+n*16+len(ids))
    location = pathlib.Path("/tmp/locale/es_ES/LC_MESSAGES/humanize.mo")
    location.parent.mkdir(parents=True,exist_ok=True)
    location.write_bytes(struct.pack("<7I",0x950412de,0,n,28,28+n*8,0,0)+headers+translations+ids+values)
    humanize.i18n.activate("es_ES",path="/tmp/locale")
    show(ordinal=[humanize.ordinal(n,gender=g) for n,g in [(1,"male"),(5,"female")]])
