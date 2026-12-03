# SPDX-License-Identifier: LGPL-3.0-only
"""Select visual inputs from Git objects; read declarations as data."""
import hashlib
import json
import pathlib
import re
import subprocess
import sys
from urllib.parse import unquote, urlsplit

ROOT = 'tests/browser/visual/'
MAP = ROOT + 'scenes.json'
SPEC = ROOT + 'canonical.spec.ts'
CONFIG = 'tests/browser/playwright.visual.config.ts'
SCENES = ('composer-idle', 'composer-steer', 'model-picker', 'task-crumbs', 'sidebar',
          'toast-update', 'question-dock', 'settings-rows')
WIDTHS = (1280, 600)
KEYS = {f'{scene}@{width}' for width in WIDTHS for scene in SCENES}
PNGS = {f'dark-{width}/{scene}.png' for width in WIDTHS for scene in SCENES}
CONTRACT = {CONFIG, 'scripts/tests/visual-web.ts', 'tests/support/visual-canon-scenario.ts'}
CONTRACT.update({'scripts/tests/browser.ts', 'tests/support/visual-canon-content.ts',
                 'tests/support/visual-canon-review.png', 'tests/browser/fixtures/protocol.ts',
                 'scripts/tests/visual-hook.sh',
                 'scripts/tests/visual-git.py', 'scripts/tests/visual-hook.Containerfile',
                 'scripts/install-hooks.sh', '.githooks/pre-commit'})
ATTACHMENTS = ROOT + 'diffs/'
COVERAGE = ROOT + 'coverage/'
PRODUCT = ('packages/ui/', 'packages/client/')
INTENT = re.compile(ROOT + r'intents/[a-z0-9][a-z0-9-]*\.json\Z')
SHA256 = re.compile(r'[0-9a-f]{64}\Z')


def checked_json(data):
    def unique(pairs):
        value = {}
        for key, field in pairs:
            if key in value:
                raise ValueError(f'Duplicate visual JSON key: {key}')
            value[key] = field
        return value
    return json.loads(data, object_pairs_hook=unique)


def touches(paths):
    return any(path.startswith(ROOT) or path in CONTRACT for path in paths)


def product_path(path):
    if path.startswith(PRODUCT):
        return True
    return bool(path.startswith(('web/', 'packages/')) and
                re.search(r'(?:^|/)(?:themes?(?:[./_-]|$)|theme[A-Z]|tokens\.css$)', path))


def changed_paths(source, parent, commit):
    out = subprocess.check_output(['git', '-C', source, 'diff', '--no-renames', '--name-only',
                                   '-z', parent, commit])
    return [p.decode() for p in out.split(b'\0') if p]


def history(source, base, candidate, exclude_candidate=True):
    out = subprocess.check_output(['git', '-C', source, 'rev-list', '--reverse', '--topo-order',
                                   '--parents', f'{base}..{candidate}'], text=True)
    for line in out.splitlines():
        sha, *parents = line.split()
        if exclude_candidate and sha == candidate:
            continue
        if not parents:
            raise ValueError(f'{sha}: no parent for visual comparison')
        yield parents[0], sha, changed_paths(source, parents[0], sha)


def require_singleton(visual, paths, members):
    return bool(members > 1 and visual and (visual['mode'] == 'bootstrap' or touches(paths)))


def tree(source, sha):
    raw = subprocess.check_output(['git', '-C', source, 'ls-tree', '-rz', sha])
    rows = {}
    for entry in raw.split(b'\0')[:-1]:
        record, path = entry.split(b'\t', 1)
        mode, kind, oid = record.decode().split()
        rows[path.decode()] = (mode, kind, oid)
    return rows, hashlib.sha256(raw).hexdigest()


def blob(source, rows, path, limit):
    mode, kind, oid = rows[path]
    if mode != '100644' or kind != 'blob':
        raise ValueError(f'Non-regular visual input: {path}')
    git = ['git', '-C', source, 'cat-file']
    size = int(subprocess.check_output([*git, '-s', oid]))
    if not 0 < size <= limit:
        raise ValueError(f'Oversize or empty visual input: {path}')
    return subprocess.check_output([*git, 'blob', oid])


def inventory(source, rows):
    prefix = ROOT + 'baselines/'
    return {p[len(prefix):]: hashlib.sha256(blob(source, rows, p, 8 * 1024 * 1024)).hexdigest()
            for p in sorted(rows) if p.startswith(prefix)}


def validate_intent(manifest, frames, per_commit=False):
    version = 2 if per_commit else 1
    if (not isinstance(manifest, dict) or set(manifest) != ({'schema', 'reason', 'changes', 'issue'} if per_commit else {'schema', 'reason', 'changes'}) or
            type(manifest['schema']) is not int or manifest['schema'] != version or
            (per_commit and (not isinstance(manifest['issue'], str) or not manifest['issue'].strip())) or
            not isinstance(manifest['reason'], str) or not manifest['reason'].strip() or
            not isinstance(manifest['changes'], list) or not manifest['changes']):
        raise ValueError('Invalid visual intent')
    pairs = set()
    for entry in manifest['changes']:
        if (not isinstance(entry, dict) or set(entry) != ({'scene', 'width', 'region', 'expect'} if per_commit else {'scene', 'width', 'region'}) or
                (per_commit and (not isinstance(entry['expect'], str) or not entry['expect'].strip())) or
                not isinstance(entry['scene'], str) or type(entry['width']) is not int or
                not isinstance(entry['region'], str)):
            raise ValueError('Invalid visual intent entry')
        key, region = f"{entry['scene']}@{entry['width']}", entry['region']
        if region == 'unassigned' or region not in frames.get(key, {}) or (key, region) in pairs:
            raise ValueError(f'Invalid visual intent pair: {key}:{region}')
        pairs.add((key, region))
    return pairs


def validate_coverage(source, previous, proposed, changed, before, after):
    """First PNGs name the new paint, but have no old pixels to diff."""
    paths = sorted(p for p in changed if p.startswith(COVERAGE))
    added = {f'{scene[:-4]}@{width[5:]}' for path in after.keys() - before.keys()
             for width, scene in [path.split('/', 1)]}
    if len(paths) != int(bool(added)):
        raise ValueError('New baseline frames require one new coverage declaration')
    if not paths:
        return
    path = paths[0]
    if not re.fullmatch(COVERAGE + r'[a-z0-9][a-z0-9-]*\.json', path) or path in previous or path not in proposed:
        raise ValueError('Coverage declarations must be new files')
    declaration = checked_json(blob(source, proposed, path, 64 * 1024))
    if (not isinstance(declaration, dict) or set(declaration) != {'issue', 'frames'} or
            not isinstance(declaration['issue'], str) or not declaration['issue'].strip() or
            not isinstance(declaration['frames'], dict) or set(declaration['frames']) != added or
            any(not isinstance(paint, str) or not paint.strip() for paint in declaration['frames'].values())):
        raise ValueError('Coverage declaration must describe exactly the new frames')


def selection(source, base, candidate, changed, *, scope=None, reviewed=None):
    # Old trees without the visual project continue using the ordinary gate.
    previous, _ = tree(source, base)
    proposed, tracked = tree(source, candidate)
    if SPEC not in previous and SPEC not in proposed and not touches(changed):
        return None
    mode = 'check' if SPEC in previous else 'bootstrap'
    if any(path not in proposed for path in (SPEC, MAP, CONFIG)):
        raise ValueError('Missing canonical visual project')
    if mode == 'bootstrap' and any(not (path.startswith(('tests/', 'scripts/tests/', 'docs/')) or path == 'deno.json') for path in changed):
        raise ValueError('Visual bootstrap must be test infrastructure only')
    contract = any((p.startswith(ROOT) and not p.startswith((ROOT + 'intents/', ROOT + 'baselines/', ATTACHMENTS))) or p in CONTRACT for p in changed)
    if mode == 'check' and contract:
        if (reviewed != tracked or scope is not None or
                any((p not in CONTRACT and not p.startswith(('tests/', 'scripts/tests/', 'docs/'))) or product_path(p) for p in changed)):
            raise ValueError('Visual contract change needs separate infrastructure review')
        mode = 'bootstrap'
    raw_map = blob(source, proposed, MAP, 128 * 1024)
    registry = checked_json(raw_map)
    keys = set(registry['frames'])
    if (registry['schema'] != 1 or registry['height'] != 800 or registry['widths'] != list(WIDTHS) or
            not KEYS <= keys or len(keys) > 100 or
            any(not re.fullmatch(r'[a-z][a-z0-9-]+@(1280|600)', key) for key in keys) or
            len(set(registry['scenes'])) != len(registry['scenes']) or
            set(registry['scenes']) != {key.rsplit('@', 1)[0] for key in keys} or
            (mode == 'check' and raw_map != blob(source, previous, MAP, 128 * 1024))):
        raise ValueError('Incomplete visual registry')
    pngs = {f'dark-{width}/{scene}.png' for scene, width in (key.rsplit('@', 1) for key in keys)}
    intent_paths = sorted(p for p in changed if p.startswith(ROOT + 'intents/'))
    if scope == 'merge':
        intent_paths = []  # All branch intent already belongs to a selected commit.
    if len(intent_paths) > 1 or any(not INTENT.fullmatch(p) or p in previous or p not in proposed for p in intent_paths):
        raise ValueError('Visual intent must be one new file; no rewriting history')
    intent = checked_json(blob(source, proposed, intent_paths[0], 64 * 1024)) if intent_paths else None
    expected = validate_intent(intent, registry['frames'], scope == 'commit') if intent_paths else set()
    if mode == 'bootstrap' and intent_paths:
        raise ValueError('Visual bootstrap cannot include intent')
    before, after = inventory(source, previous), inventory(source, proposed)
    if (mode == 'check' and set(before) != pngs) or set(after) != pngs:
        raise ValueError('Unexpected visual baseline inventory')
    if mode == 'bootstrap':
        if reviewed == tracked and any(after.get(path) != digest for path, digest in before.items()):
            raise ValueError('Coverage expansion must preserve the existing approved frames')
        if reviewed == tracked:
            validate_coverage(source, previous, proposed, changed, before, after)
        before = {}
    elif scope == 'merge':
        before = after
    # Keep undeclared encoding rewrites out, also checked in the guest.
    if mode == 'check':
        intended = {f"dark-{w}/{s}.png" for key, _ in expected for s, w in [key.rsplit('@', 1)]}
        if any(before[p] != after[p] and p not in intended for p in pngs):
            raise ValueError('Undeclared candidate baseline edit')
    diffs = {}
    diff_paths = {p for p in changed if p.startswith(ATTACHMENTS)}
    if scope == 'commit':
        folder = pathlib.PurePosixPath(intent_paths[0]).stem if intent_paths else ''
        required = {ATTACHMENTS + folder + '/' + key + '.png' for key, _ in expected}
        if diff_paths != required or any(p not in proposed for p in required):
            raise ValueError('Visual intent requires changed diff PNGs in the same commit: ' +
                             ', '.join(sorted(diff_paths ^ required or required)))
        diffs = {pathlib.PurePosixPath(p).name: hashlib.sha256(blob(source, proposed, p, 8 * 1024 * 1024)).hexdigest()
                 for p in sorted(required)}
    elif scope != 'merge' and diff_paths:
        raise ValueError('Visual diff without commit-scoped intent')
    return {'stage': 'visual-canonical', 'spec': SPEC, 'workers': 1, 'retries': 0,
            'mode': mode, 'scope': scope, 'keys': sorted(keys), 'diffs': diffs,
            'reason': 'canonical Dark frames (first parent for commits, exact goldens for merge)',
            'schema': 1, 'base': base, 'candidate': candidate, 'tracked': tracked,
            'map': hashlib.sha256(raw_map).hexdigest(), 'approved': before, 'proposed': after,
            'intent': intent, 'intentPath': intent_paths[0] if intent_paths else None,
            'expected': sorted([key, region] for key, region in expected)}


def plan(source, base, candidate, changed, *, reviewed=None):
    previous, _ = tree(source, base)
    if SPEC not in previous or reviewed:
        return selection(source, base, candidate, changed, reviewed=reviewed), []
    commits = []
    for parent, sha, paths in history(source, base, candidate):
        if not any(map(product_path, paths)) and not touches(paths):
            continue
        try:
            selected = selection(source, parent, sha, paths, scope='commit')
            if not selected or selected['mode'] != 'check':
                raise ValueError('Missing parent visual contract; rebase before landing')
            commits.append(selected)
        except (ValueError, KeyError, TypeError) as error:
            raise ValueError(f'{sha}: {error}') from error
    # At the merged source, no branch may lend its declared regions to any
    # other commit. The exact result must match the already-approved goldens.
    return selection(source, base, candidate, changed, scope='merge'), commits


def stage_inputs(source, selected, directory):
    base, _ = tree(source, selected['candidate'] if selected['scope'] == 'merge' else selected['base'])
    directory.mkdir(parents=True, exist_ok=False)
    for path, digest in selected['approved'].items():
        raw = blob(source, base, ROOT + 'baselines/' + path, 8 * 1024 * 1024)
        if (hashlib.sha256(raw).hexdigest() != digest or
                not re.fullmatch(r'dark-(1280|600)/[a-z][a-z0-9-]+\.png', path)):
            raise ValueError('Visual selection input changed')
        target = directory / 'approved' / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(raw)
    (directory / 'input.json').write_text(json.dumps(selected))


def receipt_errors(receipt, selected):
    if (receipt.get('schema') != 1 or receipt.get('stage') != selected['stage'] or
            any(receipt.get(k) != selected[k] for k in ('base', 'candidate', 'tracked', 'mode')) or
            not isinstance(receipt.get('web'), str) or not SHA256.fullmatch(receipt['web']) or
            not receipt.get('complete') or set(receipt.get('entries', {})) != set(selected['keys']) or
            receipt.get('scope') != selected['scope'] or receipt.get('intent') != selected['intent']):
        raise ValueError('Incomplete or foreign visual receipt')
    expected = sorted([key, region] for key, row in receipt['entries'].items() for region in row['expected'])
    if expected != selected['expected']:
        raise ValueError('Visual receipt intent differs from selection')
    failures = dict(receipt['failures'])
    for key, row in receipt['entries'].items():
        if not SHA256.fullmatch(row['pixels']):
            raise ValueError(f'Missing decoded frame identity: {key}')
        if set(row['expected']) != set(row['actual']) and not failures:
            raise ValueError(f'Unreported visual change: {key}')
        for path in row['pngs'].values():
            parts = pathlib.PurePosixPath(path).parts
            if len(parts) != 2 or parts[0] != 'visual' or not parts[1].startswith(key + '-') or not path.endswith('.png'):
                raise ValueError('Invalid visual artifact path')
        if (row['actual'] or row['expected']) and not {'before', 'after', 'diff'} <= set(row['pngs']) and not failures:
            raise ValueError(f'Missing changed-frame evidence: {key}')
        if row['expected'] and selected['scope'] == 'commit' and not failures and \
                row.get('attachedDiff') != selected['diffs'].get(key + '.png'):
            raise ValueError(f'Missing matching committed diff: {key}')
    return failures


def capture_imports(directory, workspace):
    files = sorted(directory.glob('*.json'))
    if not files:
        raise ValueError('Missing visual capture import graphs')
    paths = set()
    for graph in files:
        data = checked_json(graph.read_text())
        modules = {module['specifier']: module for module in data['modules']}
        if not data['roots'] or any(root not in modules for root in data['roots']):
            raise ValueError(f'Missing visual capture entry in {graph.name}')
        for specifier, module in modules.items():
            url = urlsplit(specifier)
            if url.scheme != 'file':
                continue
            file = pathlib.Path(unquote(url.path))
            if not file.is_relative_to(workspace):
                continue
            if 'error' in module:
                raise ValueError(f'Cannot read visual capture import: {specifier}: {module["error"]}')
            paths.add(file.relative_to(workspace).as_posix())
    return paths


def selftest_capture_imports(work, write_tree, base):
    root = pathlib.Path(work)
    source = pathlib.Path(__file__).resolve().parents[2]
    graphs = root / '.git' / 'capture-graphs'
    subprocess.run(['bash', '-ec', 'source scripts/tests/visual-hook.sh; visual_capture_graphs "$1" "$2" deno',
                    'visual-graph-selftest', str(source), str(graphs)], cwd=source, check=True)
    imported = capture_imports(graphs, source)
    for path in ('tests/support/inbox-browser.ts', 'core/features/program-container-runtime.ts'):
        original = (root / path).read_text()
        candidate = write_tree({path: original + '\n// Change a capture dependency.\n'})
        output = root / '.git' / pathlib.Path(path).stem
        hook(work, base, candidate, output, imported)
        assert (output / 'input.json').is_file(), f'Visual hook skipped capture for {path}'
        manifest = checked_json((output / 'input.json').read_text())
        assert manifest['mode'] == 'check' and manifest['scope'] == 'commit'
        assert manifest['approved'] == manifest['proposed']
        write_tree({path: original})
    docs = write_tree({'README': 'unrelated docs'})
    output = root / '.git' / 'docs'
    hook(work, base, docs, output, imported)
    assert not output.exists()


def selftest():
    import tempfile
    with tempfile.TemporaryDirectory() as work:
        root = pathlib.Path(work)
        git = ['git', '-C', work]
        subprocess.run([*git, 'init', '-q'], check=True)
        def write_tree(paths):
            for file, content in paths.items():
                path = root / file
                if content is None:
                    path.unlink()
                    continue
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content)
            subprocess.run([*git, 'add', '.'], check=True)
            return subprocess.check_output([*git, 'write-tree'], text=True).strip()
        def rejected(fn):
            try:
                fn()
            except ValueError:
                return
            raise AssertionError('Expected visual preflight to reject input')
        old = write_tree({'README': 'old'})
        docs = write_tree({'README': 'changed'})
        assert selection(work, old, docs, {'README'}) is None
        frames = {key: {'toolbar': [[0, 0, 1, 1]]} for key in KEYS}
        registry = json.dumps(dict(schema=1, height=800, widths=WIDTHS, scenes=SCENES, frames=frames))
        setup = {SPEC: 'spec', CONFIG: 'config', MAP: registry,
                 **{ROOT + 'baselines/' + path: path for path in PNGS}}
        install = write_tree(setup)
        bootstrap = selection(work, docs, install, set(setup))
        assert bootstrap['mode'] == 'bootstrap' and len(bootstrap['proposed']) == 16
        assert require_singleton(bootstrap, setup, 2)
        edit = write_tree({'README': 'updated'})
        clean = selection(work, install, edit, {'README'})
        assert clean['stage'] == 'visual-canonical' and clean['expected'] == []
        assert not require_singleton(clean, {'README'}, 2)
        intended = {'schema': 1, 'reason': 'controlled change',
                    'changes': [{'scene': 'composer-idle', 'width': 600, 'region': 'toolbar'}]}
        path = ROOT + 'intents/proof.json'
        addition = write_tree({path: json.dumps(intended)})
        chosen = selection(work, edit, addition, {path})
        assert chosen['expected'] == [['composer-idle@600', 'toolbar']]
        assert require_singleton(chosen, {path}, 2) and not require_singleton(chosen, {path}, 1)
        missing = write_tree({SPEC: None})
        rejected(lambda: selection(work, addition, missing, {SPEC}))
        assert selection(work, edit, addition, {path})['approved'] == chosen['proposed']
        assert not touches(['docs/testing.md'])
        rejected(lambda: receipt_errors({'stage': 'visual-canonical'}, chosen))
        rejected(lambda: checked_json('{"changes": [], "changes": []}'))
        scenario = 'tests/support/visual-canon-scenario.ts'
        dependencies = write_tree({
            SPEC: 'import "../../support/visual-canon-scenario.ts";\n',
            scenario: ('import "./inbox-browser.ts";\n'
                       'import "../../core/features/program-container-runtime.ts";\n'),
            'tests/support/inbox-browser.ts': 'export const inbox = 1;\n',
            'core/features/program-container-runtime.ts': 'export const runtime = 1;\n',
        })
        selftest_capture_imports(work, write_tree, dependencies)
    print('visual selection selftest ok (old tree, bootstrap, docs, imports, singleton, deleted project, missing receipt)')


def hook(source, base, candidate, directory, imported):
    changed = changed_paths(source, base, candidate)
    product = any(map(product_path, changed))
    visual = touches(changed)
    if not product and not visual and imported.isdisjoint(changed):
        print('skip')
        return
    contract_only = not product and any(p in CONTRACT or p.startswith(ROOT) and
                        not p.startswith((ROOT + 'intents/', ROOT + 'baselines/', ATTACHMENTS))
                        for p in changed)
    if not product and not contract_only and visual:
        raise ValueError('Baseline, declaration or diff changed without a UI/client/theme change')
    selected = selection(source, base, candidate, changed,
                         scope=None if contract_only else 'commit',
                         reviewed=tree(source, candidate)[1] if contract_only else None)
    stage_inputs(source, selected, directory)
    print(selected['tracked'] + (' ' if contract_only else ' --per-commit'))


if __name__ == '__main__':
    if len(sys.argv) == 1:
        selftest()
    else:
        try:
            source, base, candidate, directory, graphs, workspace = sys.argv[1:]
            hook(source, base, candidate, pathlib.Path(directory),
                 capture_imports(pathlib.Path(graphs), pathlib.Path(workspace)))
        except (ValueError, TypeError, KeyError) as error:
            sys.exit('visual-hook: ' + str(error))
