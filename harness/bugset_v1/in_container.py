"""Runs only inside a throwaway container. `prepare` needs the network; `check` runs after it is cut."""
import json, os, re, shutil, subprocess, sys, tomllib
import xml.etree.ElementTree as ET
from pathlib import Path

bug = json.loads(sys.argv[2])
ROOT = Path('/ram/work')  # everything lives in tmpfs: Docker's virtual disk never shrinks once written
SRC = ROOT / bug['sourceFile']
TESTS = [t for t in bug['testFiles'] if re.search(r'(^|/)(test_[^/]*|[^/]*_test)\.py$', t)] or \
    [t for t in bug['testFiles'] if not re.search(r'(^|/)(conftest|__init__)\.py$', t)]  # unittest-style names such as testdense.py

def finish(status, **extra):
    print('RESULT ' + json.dumps({'status': status, **extra}))
    sys.exit(0)

def sh(*cmd, limit=300, cwd=ROOT):
    try:
        r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=limit)
        return r.returncode, r.stdout + r.stderr
    except subprocess.TimeoutExpired:
        return 124, 'TIMEOUT'

def project():
    d = SRC.parent
    while d != ROOT and not any((d / n).exists() for n in ('pyproject.toml', 'setup.py')):
        d = d.parent
    return d

def add_missing(p, meta):
    """Install modules the tests lack, but only ones this repository declares or contains."""
    norm = lambda n: re.sub(r'[-_.]+', '-', n).lower()
    tool = meta.get('tool', {})
    declared = [d for ds in meta.get('project', {}).get('optional-dependencies', {}).values() for d in ds]
    declared += [d for ds in meta.get('dependency-groups', {}).values() for d in ds if isinstance(d, str)]
    declared += [d for d in tool.get('uv', {}).get('dev-dependencies', [])] + list(tool.get('poetry', {}).get('dependencies', {}))
    declared += [m.group(1) for f in ('setup.py',) if (p / f).exists() for m in re.finditer(r'["\']([A-Za-z][\w.-]*(?:\[[\w,]+\])?(?:[<>=~!][^"\']*)?)["\']', (p / f).read_text('utf8'))]
    declared += [l.strip() for f in ROOT.glob('**/requirements*.txt') for l in f.read_text('utf8', 'ignore').splitlines() if re.match(r'[A-Za-z]', l)]
    alias = {'yaml': 'pyyaml', 'pil': 'pillow', 'dotenv': 'python-dotenv', 'bs4': 'beautifulsoup4', 'cv2': 'opencv-python-headless',
             'sklearn': 'scikit-learn', 'google': 'google-genai', 'jwt': 'pyjwt', 'git': 'gitpython', 'telegram': 'python-telegram-bot', 'dateutil': 'python-dateutil'}
    added = []
    for _ in range(8):
        got, tail = run('fixed')
        text = tail + ' '.join(v[1] for v in (got or {}).values())
        names = re.findall(r"No module named '([\w.]+)'", text) + re.findall(r'ImportError: ([\w-]+) is not (?:available|installed)', text)
        names = [n for n in dict.fromkeys(n.split('.')[0] for n in names) if n not in added]
        if not names:
            break
        for n in names:
            added.append(n)
            want = norm(alias.get(n.lower(), n))
            spec = next((d for d in declared if norm(re.split(r'[\s\[<>=~!;(@]', d)[0]) == want), None)
            local = next((q.parent for q in ROOT.glob('**/pyproject.toml') if (q.parent / n).is_dir() or (q.parent / 'src' / n).is_dir()), None)
            if local or spec:
                sh('uv', 'pip', 'install', '--python', '/ram/venv', '-q', *(['-e', str(local)] if local else [spec]), limit=300)
    return added

def prepare():
    ROOT.mkdir()
    sh('uv', 'venv', '-q', '/ram/venv')
    sh('git', 'init', '-q')
    sh('git', 'remote', 'add', 'origin', f"https://github.com/{bug['repo']}.git")
    code, out = sh('git', 'fetch', '-q', '--depth', '2', '--filter=blob:none', 'origin', bug['fixCommit'])
    if code == 0:
        code, out = sh('git', 'checkout', '-q', 'FETCH_HEAD')
    if code:
        finish('FETCH_FAILED', detail=out[-300:])
    changed = sh('git', 'diff', '--name-only', 'HEAD^', 'HEAD')[1].splitlines()
    if bug['sourceFile'] not in changed or not TESTS or not all((ROOT / t).exists() for t in TESTS):
        finish('COMMIT_MISMATCH')
    old = subprocess.run(['git', 'show', 'HEAD^:' + bug['sourceFile']], cwd=ROOT, capture_output=True)
    if old.returncode:
        finish('COMMIT_MISMATCH')
    Path('/ram/tmp/buggy').write_bytes(old.stdout)
    shutil.copy(SRC, '/ram/tmp/fixed')

    p, want = project(), {'dev', 'test', 'tests', 'testing'}
    meta = tomllib.loads((p / 'pyproject.toml').read_text('utf8')) if (p / 'pyproject.toml').exists() else {}
    extras = sorted(want & set(meta.get('project', {}).get('optional-dependencies', {})))
    groups = [a for g in sorted(want & set(meta.get('dependency-groups', {}))) for a in ('--group', f'{p}/pyproject.toml:{g}')]
    poetry = [n for g, v in meta.get('tool', {}).get('poetry', {}).get('group', {}).items() if g in want for n in v.get('dependencies', {})]
    base = ['pytest', 'pytest-asyncio', 'pytest-mock', 'pytest-timeout', 'anyio']
    reqs = [a for f in sorted(p.glob('requirements*.txt')) for a in ('-r', str(f))]
    installable = bool(meta.get('project') or meta.get('tool', {}).get('poetry') or (p / 'setup.py').exists())
    os.environ['PATH'] = '/ram/venv/bin:' + os.environ['PATH']
    main = ['-e', f'{p}[{",".join(extras)}]' if extras else str(p)] if installable else reqs
    out = ''
    for args in (main + groups + poetry, main, reqs):
        if not args and args is not main:
            continue
        code, out = sh('uv', 'pip', 'install', '--python', '/ram/venv', '-q', *args, *base, limit=420)
        if code == 0:
            finish('PREPARED', added=add_missing(p, meta))
        if 'No space left' in out:
            finish('TOO_LARGE')
    finish('INSTALL_FAILED', detail=out[-500:])

def run(version):
    shutil.copy('/ram/tmp/' + version, SRC)
    p, xml = project(), Path('/ram/tmp/r.xml')
    xml.unlink(missing_ok=True)
    os.environ['PYTHONPATH'] = f'{p}:{ROOT}'
    code, out = sh('/ram/venv/bin/python', '-m', 'pytest', '-q', '-o', 'addopts=', '--timeout=60', f'--junitxml={xml}',
                   '-W', 'ignore::pytest.PytestDeprecationWarning', *[str(ROOT / t) for t in TESTS], limit=180, cwd=p)
    if not xml.exists():
        return None, f'exit {code}: ' + out[-400:]
    got = {}
    for c in ET.parse(xml).iter('testcase'):
        bad = next((k for k in c if k.tag in ('failure', 'error', 'skipped')), None)
        got[f"{c.get('classname')}::{c.get('name')}"] = ('passed', '') if bad is None else (bad.tag, ((bad.get('message') or '') + (' ' + (bad.text or '')[-300:] if bad.tag == 'error' else ''))[:500])
    return got, re.sub(r'\S*PytestDeprecationWarning.*', '', out, flags=re.S)[-400:]

def check():
    runs = {}
    for name in ('fixed1', 'fixed2', 'buggy1', 'buggy2'):
        got, tail = run(name[:-1])
        if got is None:
            finish('NO_REPORT', phase=name, detail=tail)
        runs[name] = got
        if name == 'fixed1' and not any(v[0] == 'passed' for v in got.values()):
            finish('FIXED_NOT_PASSING', detail=str([v for v in got.values()][:2]) + ' ' + tail)
    state = lambda name, t: runs[name].get(t, ('missing', ''))[0]
    clean = [t for t in runs['fixed1'] if state('fixed1', t) == state('fixed2', t) == 'passed']
    hits = [t for t in clean if state('buggy1', t) == state('buggy2', t) == 'failure']
    info = dict(passOnFixed=len(clean), notPassOnFixed=len(runs['fixed1']) - len(clean), detecting=hits[:20], detectingCount=len(hits))
    if not hits:
        broke = not any(state('buggy1', t) == 'passed' for t in clean)
        finish('BUGGY_NOT_IMPORTABLE' if broke else 'NOT_REPRODUCED', **info)
    # A missing name or argument means the tests need new API, not that behaviour differed.
    api = re.compile(r'^(AttributeError|ImportError|ModuleNotFoundError|NameError)|unexpected keyword|takes \d+ positional')
    messages = [runs['buggy1'][t][1] for t in hits]
    finish('NEW_API_ONLY' if all(api.search(m) for m in messages) else 'VERIFIED', messages=messages[:3], **info)

def stage():
    """Fixed source plus the PARENT version of everything else, so the fix's own tests never leak."""
    import ast, difflib, tarfile
    added = sh('git', 'diff', '--name-only', '--diff-filter=A', 'HEAD^', 'HEAD')[1].splitlines()
    code, out = sh('git', 'checkout', '-q', 'HEAD^', '--', '.')
    if code:
        finish('STAGE_FAILED', detail=out[-300:])
    for name in added:
        (ROOT / name).unlink(missing_ok=True)
    shutil.copy('/ram/tmp/fixed', SRC)
    p = project()
    old, new = (Path('/ram/tmp/' + n).read_text('utf8').splitlines() for n in ('buggy', 'fixed'))
    touched = {i for op, _, _, a, b in difflib.SequenceMatcher(None, old, new, autojunk=False).get_opcodes() if op != 'equal' for i in range(a + 1, max(b, a + 1) + 1)}
    focus = set()
    def walk(node, prefix):
        for c in ast.iter_child_nodes(node):
            if isinstance(c, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                name = prefix + c.name
                inner = walk(c, name + '.')
                own = {i for i in touched if c.lineno <= i <= c.end_lineno}
                if own and not inner:
                    focus.add(name)
        return any(f.startswith(prefix) for f in focus) if prefix else False
    walk(ast.parse('\n'.join(new)), '')
    rel = lambda f: str(Path(f).relative_to(p)) if p in Path(f).parents else None
    related = [rel(ROOT / t) for t in bug['testFiles'] if (ROOT / t).exists() and rel(ROOT / t)]
    shutil.rmtree(ROOT / '.git')
    with tarfile.open('/ram/ws.tar', 'w') as tar:
        for f in sorted(p.rglob('*')):
            if f.is_file() and not f.is_symlink() and f.stat().st_size < 400_000 and f.suffix in TEXT and not SKIP & set(f.relative_to(p).parts):
                tar.add(f, str(f.relative_to(p)))
    shutil.copytree(p, '/ram/orig', symlinks=True)
    print('BUGGY ' + __import__('base64').b64encode(Path('/ram/tmp/buggy').read_bytes()).decode())
    for n in ('buggy', 'fixed'):
        Path('/ram/tmp/' + n).unlink()
    finish('STAGED', project=str(p), source=rel(SRC), focus=sorted(focus), existingTests=related)

TEXT = {'.py', '.md', '.toml', '.cfg', '.ini', '.txt', '.json', '.yaml', '.yml', '.j2', '.jinja'}
SKIP = {'node_modules', '__pycache__', '.venv', 'dist', 'build'}
Path('/ram/tmp').mkdir(exist_ok=True)
os.environ.update(TMPDIR='/ram/tmp', HOME='/ram/tmp')
{'prepare': prepare, 'check': check, 'stage': stage}[sys.argv[1]]()
