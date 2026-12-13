#!/usr/bin/env python3
"""Write the receipt of a product component package build.

A product package (docs/developer/product-packages.md) is not released into a
distribution repository: the product's own build runs ui-builder and keeps the
output. What a consumer pins is this receipt, `package-receipt.json`
(schema `simai.framework.product-package-receipt` v1): what was built (the
package name, its source repository, revision and path), over what (the
ui-source revision, and the free release `ui-<12>` built from it when a `ui`
checkout is given), by what (the ui-builder revision), and the output's hashes
(every file, a manifest digest, and a deterministic tar archive written beside
the receipt), its required files and its element and rule inventory, and under
what licence: `licence.ref`, the `license` of the package folder's
`package.json` at the built revision (an SPDX id, a `LicenseRef-...` or an SPDX
expression). A package without a declared licence gets no receipt.

With `--ui`, the package is also checked against the free release:

- every relation of a package rule names a rule of the package or of the
  release (`distr/rule/rule.json`), or a former rule name the release still
  forwards (`distr/core/contracts/smart-rule-forwards.v1.json`, a dated
  redirect to one of those rules) on or before its remove_after; the receipt
  records each such relation as resolved, and an expired forward is refused.
  No package element is a free one;
- when the release publishes a package reference for this name
  (`distr/core/contracts/packages/<name>.package.json`), it must agree with the
  package rules: the same rules, elements and folders, none of the folders in
  the release's `distr/smart`, and each entry's `requires` equal to its rule's
  relations as registry ids. A missing reference is a warning, not a failure.

A component set (standard simai.component-set) carries its passport,
set.json, beside smart/ in the output. Its receipt adds a `set` block, and the
passport is checked against the build: the same id, rules, elements and api,
the licence of package.json, the ui-source revision the build was over; with
`--registry` (ui-source contracts/registry/names.json, read from main), the
families it claims are the ones the shared name registry gives it. A set has
no package reference in the free release: SIMAI Framework keeps none.

A package may carry its component tags, contracts/component-tags.v1.json
(format simai.framework.component-tags 1, ui-source
core/contracts/component-tags.v1.schema.json). They are not in the output or
the archive (which stay smart/ and a set's set.json only): the build copies the
file to an asset of its own, which this script checks against the build (the
bytes the build copied, every entry of this package -- or, for a build under a
dated alias of its name, of the package it aliases, until remove_after -- and
the tags with a rule exactly the tags the rule file lists, each under its own
rule), writes beside the archive as component-tags.v1.json (--component-tags),
and records in a `component_tags` block: the asset's name, sha256 and size.

Usage:
  write-package-receipt.py --report WORKSPACE/report.json [--ui UI]
      [--registry NAMES_JSON] [--output FILE] [--archive FILE]
      [--component-tags FILE]
"""
import argparse
import datetime
import hashlib
import importlib.util
import io
import json
import re
import subprocess
import sys
import tarfile
from pathlib import Path

SCHEMA_ID = 'simai.framework.product-package-receipt'
SCHEMA_VERSION = 1
RUNTIME_PATH = 'smart'
RULE_FILE = 'smart/rule.js'
RULE_FILE_PATTERN = re.compile(r'(?s)(?://[^\n]*\n)*SF\.RuleLoader\.registerPackage\("([a-z][a-z0-9-]*)", \{\n(?:  api: "(cl-[a-z][a-z0-9-]*)",\n)?  rules: (.*),\n\}\);\n')
SET_PASSPORT = 'set.json'
COMPONENT_TAGS = 'contracts/component-tags.v1.json'
COMPONENT_TAGS_ASSET = 'component-tags.v1.json'
# Former Smart rule names the free release still answers to: each is a dated
# redirect to a current rule (the Loader takes a relation that names one as its
# target) until its remove_after, inclusive.
RULE_FORWARDS = 'distr/core/contracts/smart-rule-forwards.v1.json'
RULE_FORWARD_HOPS = 8
RELEASE_LOCK = re.compile(r'ui-[0-9a-f]{12}\.lock\.json')
# An SPDX license expression: ids (`Apache-2.0`, `LicenseRef-SIMAI-Commercial`,
# `GPL-2.0-or-later`, `MIT+`), AND / OR / WITH, parentheses. npm's
# `UNLICENSED` and `SEE LICENSE IN <file>` name no licence and are refused.
LICENCE_TOKEN = re.compile(r'\(|\)|[A-Za-z0-9][A-Za-z0-9.\-]*\+?')
LICENCE_OPERATORS = {'AND', 'OR', 'WITH'}


class ReceiptError(ValueError):
    """The build output, the report and the free release disagree."""


def sha(data):
    return hashlib.sha256(data).hexdigest()


def git(root, *args):
    return subprocess.check_output(['git', '-C', str(root), *args])


def text(root, *args):
    return git(root, *args).decode().strip()


def exists(root, revision, path):
    return subprocess.run(['git', '-C', str(root), 'cat-file', '-e', f'{revision}:{path}'], capture_output=True).returncode == 0


def warn(message):
    print('PACKAGE_RECEIPT_WARNING — ' + message, file=sys.stderr)


def files_under(root, current=None):
    """In the order verify-package-reproducibility.cjs hashes: each
    directory's entries by name, a directory expanded where it falls."""
    current = current or root
    found = []
    for path in sorted(Path(current).iterdir(), key=lambda item: item.name):
        if path.is_symlink():
            raise ReceiptError(f'output symlink is forbidden: {path}')
        if path.is_dir():
            found.extend(files_under(root, path))
        else:
            data = path.read_bytes()
            found.append({'path': path.relative_to(root).as_posix(), 'sha256': sha(data), 'size': len(data)})
    return found


def read_rule_file(path):
    match = RULE_FILE_PATTERN.fullmatch(Path(path).read_text())
    if not match:
        raise ReceiptError(f'{path}: not a generated package rule file')
    return match.group(1), json.loads(match.group(3))


def read_rule_api(path):
    match = RULE_FILE_PATTERN.fullmatch(Path(path).read_text())
    return match.group(2) if match else None


def check_set(report, output_root, name, rules, licence, registry_path):
    """A component set's passport against its own build (and the registry)."""
    path = Path(output_root) / SET_PASSPORT
    data = path.read_bytes()
    if sha(data) != report['set']['sha256']:
        raise ReceiptError(f'{SET_PASSPORT} is not the passport the build copied')
    passport = json.loads(data)
    problems = []
    if passport.get('id') != name:
        problems.append(f'id {passport.get("id")}, built as {name}')
    if passport.get('licence', {}).get('spdx') != licence['ref']:
        problems.append(f'licence {passport.get("licence", {}).get("spdx")}, package.json says {licence["ref"]}')
    if passport.get('framework', {}).get('source_revision') != report['source_revision']:
        problems.append(f'framework.source_revision {passport.get("framework", {}).get("source_revision")}, built over {report["source_revision"]}')
    components = passport.get('components') or []
    if sorted(item.get('rule') for item in components) != sorted(rules):
        problems.append(f'components name {sorted(item.get("rule") for item in components)}, the rule file {sorted(rules)}')
    families = set(passport.get('families') or [])
    for item in components:
        rule = rules.get(item.get('rule')) or {}
        tags = rule.get('tags') or []
        if not tags or tags[0] != item.get('element'):
            problems.append(f'{item.get("rule")}: element {item.get("element")}, the rule says {tags[:1]}')
        if item.get('folder') != str(item.get('rule', ''))[3:]:
            problems.append(f'{item.get("rule")}: folder {item.get("folder")}')
        if str(item.get('element', '')).split('-')[1:2] and str(item.get('element')).split('-')[1] not in families:
            problems.append(f'{item.get("element")}: family not in {sorted(families)}')
    api = read_rule_api(Path(output_root) / RULE_FILE)
    if report['set'].get('api') != api or (api is not None and api not in rules):
        problems.append(f'api {report["set"].get("api")} in package.json, {api} in the rule file')
    registry = {'status': 'not-checked'}
    if registry_path:
        names = json.loads(Path(registry_path).read_text())
        owner = next((item for item in names.get('owners', []) if item.get('id') == name), None)
        if owner is None:
            problems.append(f'the registry has no owner {name}')
        else:
            if sorted(owner.get('families', [])) != sorted(families):
                problems.append(f'families {sorted(families)}, the registry gives {sorted(owner.get("families", []))}')
            if owner.get('repository') != passport.get('repository'):
                problems.append(f'repository {passport.get("repository")}, the registry says {owner.get("repository")}')
            registry = {'status': 'agrees', 'sha256': sha(Path(registry_path).read_bytes())}
    if problems:
        raise ReceiptError('the set passport and the build disagree:\n  ' + '\n  '.join(problems))
    return {
        'id': name,
        'passport': SET_PASSPORT,
        'sha256': report['set']['sha256'],
        'api': api,
        'families': sorted(families),
        'framework': passport['framework'],
        'requires_sets': passport.get('requires_sets', []),
        'registry': registry,
    }


def check_component_tags(report, workspace, name, rules, as_of=None):
    """A package's component tags, the asset the build copied, against the
    build. Answers (block, bytes)."""
    block = report['component_tags']
    path = Path(workspace) / block['path']
    data = path.read_bytes()
    if sha(data) != block['sha256']:
        raise ReceiptError(f'{block["path"]} is not the component tags the build copied')
    alias = block.get('alias')
    owner = alias['of'] if alias else name
    built = f'{name} (a dated alias of {owner})' if alias else name
    if alias and (as_of or today()) > alias['remove_after']:
        raise ReceiptError(f'{COMPONENT_TAGS}: {name} was a dated alias of {owner} until {alias["remove_after"]}; build as {owner}')
    value = json.loads(data)
    problems = []
    if value.get('schema') != 'simai.framework.component-tags' or value.get('schema_version') != 1:
        problems.append('not simai.framework.component-tags, schema_version 1')
    entries = value.get('entries') if isinstance(value.get('entries'), list) else []
    if not entries:
        problems.append('no entries')
    others = sorted({str(entry.get('package')) for entry in entries} - {owner})
    if others:
        problems.append(f'entries of package {", ".join(others)}, built as {built}')
    if value.get('counts') != {owner: len(entries)}:
        problems.append(f'counts {value.get("counts")}, {len(entries)} entries of {owner}')
    if len({entry.get('tag') for entry in entries}) != len(entries):
        problems.append('a tag is listed twice')
    listed = {}
    for rule_name, rule in rules.items():
        for tag in rule.get('tags') or []:
            listed[tag] = rule_name
    said = {entry.get('tag'): entry.get('rule') for entry in entries if entry.get('rule') is not None}
    for tag in sorted(set(listed) - set(said)):
        problems.append(f'{tag}: rule {listed[tag]} lists it, no entry does')
    for tag in sorted(set(said) - set(listed)):
        problems.append(f'{tag}: the entry names rule {said[tag]}, no rule lists it')
    for tag in sorted(set(said) & set(listed)):
        if said[tag] != listed[tag]:
            problems.append(f'{tag}: the entry names rule {said[tag]}, {listed[tag]} lists it')
    if problems:
        raise ReceiptError(f'{COMPONENT_TAGS} and the build disagree:\n  ' + '\n  '.join(problems))
    return {
        'asset': COMPONENT_TAGS_ASSET,
        'source': COMPONENT_TAGS,
        'sha256': block['sha256'],
        'size': len(data),
        'package': owner,
        'entries': len(entries),
        **({'alias': alias} if alias else {}),
    }, data


# The shared name registry a set's receipt is checked against (--registry);
# build_receipt sets it before the checks run.
SET_REGISTRY = {'path': None}


def required_set_rules(output_root):
    """The rules of the sets a set's passport requires (requires_sets): cl- and
    the element without sf-, for every name the shared registry gives that set's
    owner. A relation to one is met on the page, which declares the required set
    itself (data-sf-sets), so it is neither a rule of the set nor of the free
    release. Without a registry, or a set that requires none, there are none."""
    passport_path = Path(output_root) / SET_PASSPORT
    if not SET_REGISTRY['path'] or not passport_path.is_file():
        return set()
    required = {item.get('id') for item in json.loads(passport_path.read_text()).get('requires_sets') or []}
    if not required:
        return set()
    names = json.loads(Path(SET_REGISTRY['path']).read_text())
    return {
        'cl-' + item['element'][3:]
        for owner in names.get('owners', [])
        if owner.get('kind') == 'set' and owner.get('id') in required
        for item in owner.get('names', [])
        if str(item.get('element', '')).startswith('sf-')
    }

def deterministic_tar(root, files):
    """A plain ustar archive of the output: entries sorted, directories before
    their files, owner 0:0 with empty names, mtime 0, modes 0755 and 0644. The
    same files always give the same bytes."""
    buffer = io.BytesIO()
    directories = sorted({'/'.join(item['path'].split('/')[:depth]) for item in files for depth in range(1, item['path'].count('/') + 1)})
    entries = sorted([(name, True) for name in directories] + [(item['path'], False) for item in files])
    with tarfile.open(fileobj=buffer, mode='w', format=tarfile.USTAR_FORMAT) as archive:
        for name, is_directory in entries:
            info = tarfile.TarInfo(name)
            info.mtime = 0
            info.uid = info.gid = 0
            info.uname = info.gname = ''
            if is_directory:
                info.type = tarfile.DIRTYPE
                info.mode = 0o755
                archive.addfile(info)
            else:
                data = (Path(root) / name).read_bytes()
                info.mode = 0o644
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def load_registry_builder(ui_root):
    """ui's own registry builder: relation ids are the free registry's."""
    path = Path(ui_root) / 'scripts/build-framework-registry.py'
    spec = importlib.util.spec_from_file_location('framework_registry_builder_package', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def writer(root, revision, path):
    commit = text(root, 'log', '-1', '--format=%H', revision, '--', path)
    if not commit:
        raise ReceiptError(f'no commit in {root} has written {path}')
    return commit


def resolve_release(ui_root, source_revision):
    """The free release built from the ui-source revision the package pins:
    the v2 lock in ui/contracts/releases whose build_inputs name it. Several
    (a rebuild of the same source): the newest build commit wins."""
    found = []
    for path in sorted((Path(ui_root) / 'contracts/releases').iterdir()):
        if not RELEASE_LOCK.fullmatch(path.name):
            continue
        lock = json.loads(path.read_text())
        if lock.get('schema_version') == 2 and lock['build_inputs']['source']['commit'] == source_revision:
            found.append(lock)
    if not found:
        return None, []
    found.sort(key=lambda lock: int(text(ui_root, 'log', '-1', '--format=%ct', lock['runtime_sources']['core']['revision'])))
    return found[-1], [lock['compatibility_id'] for lock in found]


def today():
    """The date a forward's remove_after is compared with: today, in UTC."""
    return datetime.datetime.now(datetime.timezone.utc).date().isoformat()


def read_rule_forwards(ui_root, revision):
    """The release's former rule names: {name: {to, since, remove_after, journal}}.
    A release from before the contract forwards none."""
    if not exists(ui_root, revision, RULE_FORWARDS):
        return {}
    return json.loads(git(ui_root, 'show', f'{revision}:{RULE_FORWARDS}')).get('forwards') or {}


def resolve_relation(name, known, forwards, as_of):
    """A relation as the page's Loader resolves it.

    Returns (target, hops, problem): a name in `known` (the package's rules,
    the release's, those of the sets a passport requires) is itself, with no
    hops; a former name the release forwards is followed, hop by hop, to a
    known rule, each hop live on `as_of` (remove_after is the last day it
    works). Anything else is (None, hops, why)."""
    hops = []
    current = name
    while current not in known:
        forward = forwards.get(current)
        if not isinstance(forward, dict) or not forward.get('to'):
            return None, hops, None if not hops else f'leads through {" -> ".join([name, *(hop["to"] for hop in hops)])} to no rule'
        remove_after = forward.get('remove_after')
        if not isinstance(remove_after, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', remove_after):
            return None, hops, f'is forwarded to {forward["to"]} with no remove_after date'
        if as_of > remove_after:
            return None, hops, f'is a former name forwarded to {forward["to"]} until {remove_after}; the forward has expired ({as_of})'
        hops.append({'from': current, 'to': forward['to'], 'since': forward.get('since'), 'remove_after': remove_after, 'journal': forward.get('journal')})
        if len(hops) > RULE_FORWARD_HOPS or forward['to'] in (hop['from'] for hop in hops):
            return None, hops, 'is forwarded in a loop'
        current = forward['to']
    return current, hops, None


def check_against_release(ui_root, release_lock, name, rules, folders, output_root, is_set=False, core_rule=None, as_of=None):
    framework = release_lock['compatibility_id']
    release = release_lock['runtime_sources']['core']['revision']
    # Contracts are read where the release's own lock is: the bind commit that
    # wrote it (the build commit does not carry the bound contracts yet).
    bind = writer(ui_root, 'HEAD', f'contracts/releases/{framework}.lock.json')
    free_rules = json.loads(git(ui_root, 'show', f'{release}:distr/rule/rule.json'))
    free_names = {rule['name'] for rule in free_rules}
    free_tags = {tag for rule in free_rules for tag in rule.get('tags', [])}
    of_required_sets = required_set_rules(output_root) if is_set else set()
    forwards = read_rule_forwards(ui_root, release)
    known = set(rules) | free_names | of_required_sets
    as_of = as_of or today()
    problems = []
    resolved = {}
    aliases = []
    for rule_name, rule in rules.items():
        for relation in rule.get('relation', []):
            target, hops, why = resolve_relation(relation['name'], known, forwards, as_of)
            if target is None:
                problems.append(f'{rule_name}: relation {relation["name"]} '
                                + (why or f'is neither a package rule nor a rule of {framework}' + (' nor of a set the passport requires' if is_set else '')
                                   + ' nor a former name it forwards'))
                continue
            resolved[relation['name']] = target
            if hops:
                aliases.append({
                    'rule': rule_name,
                    'relation': relation['name'],
                    'resolves_to': target,
                    'kind': 'rule-forward',
                    'contract': RULE_FORWARDS,
                    'since': hops[0]['since'],
                    'remove_after': min(hop['remove_after'] for hop in hops),
                    'journal': [hop['journal'] for hop in hops],
                })
        for tag in rule['tags']:
            if tag in free_tags:
                problems.append(f'{rule_name}: <{tag}> is also an element of the free release {framework}')
    if core_rule and exists(ui_root, release, f'distr/smart/{core_rule[3:]}'):
        problems.append(f'{core_rule}: the free release {framework} ships distr/smart/{core_rule[3:]}')
    if problems:
        raise ReceiptError(f'the package and the free release {framework} disagree:\n  ' + '\n  '.join(problems))
    for alias in aliases:
        warn(f'{alias["rule"]}: relation {alias["relation"]} is a former name; {framework} forwards it to {alias["resolves_to"]} until {alias["remove_after"]}')
    # The package core's rule is the builder's, not a component: a reference
    # names the components only, and their relation to the core is not a
    # registry requirement.
    rules = {key: rule for key, rule in rules.items() if key != core_rule}

    reference_path = f'distr/core/contracts/packages/{name}.package.json'
    result = {'path': reference_path, 'release': framework}
    if aliases:
        result['relation_aliases'] = sorted(aliases, key=lambda item: (item['rule'], item['relation']))
    if is_set:
        # A set describes itself (set.json); SIMAI Framework keeps no reference.
        return {**result, 'status': 'set-passport'}
    if not exists(ui_root, bind, reference_path):
        warn(f'{framework} publishes no package reference {reference_path}; the rules are not checked against one')
        return {**result, 'status': 'absent'}

    builder = load_registry_builder(ui_root)
    reference = json.loads(git(ui_root, 'show', f'{bind}:{reference_path}'))
    package_ids = {item['rule_name']: item['id'] for item in reference['provides']}
    kinds = {rule['name']: rule.get('type', 'utility') for rule in free_rules}
    declared = {item['rule_name']: item for item in reference['provides']}
    if reference.get('package') != name:
        problems.append(f'the reference names package {reference.get("package")}')
    if set(declared) != set(rules):
        problems.append(f'rules {sorted(rules)} but the reference names {sorted(declared)}')
    for rule_name, item in declared.items():
        rule = rules.get(rule_name)
        if rule is None:
            continue
        # A renamed element keeps its former tags as dated aliases (rename plan
        # R0): the rule lists the element first, then each former tag.
        element_tags = [item['element'], *(alias['from'] for alias in item.get('element_aliases', []))]
        if rule.get('tags') != element_tags:
            problems.append(f'{rule_name}: tags {rule.get("tags")}, the reference says {element_tags}')
        if item['folder'] not in folders or not (Path(output_root) / RUNTIME_PATH / item['folder']).is_dir():
            problems.append(f'{rule_name}: no folder {item["folder"]} in the build output')
        if exists(ui_root, release, f'distr/smart/{item["folder"]}'):
            problems.append(f'{rule_name}: the free release {framework} still ships distr/smart/{item["folder"]}')
        # A forwarded relation requires what it resolves to.
        requires = sorted({
            package_ids[target] if target in package_ids else builder.relation_id(target, kinds)
            for target in (resolved[relation['name']] for relation in rule.get('relation', []))
            if target != core_rule
        })
        if requires != item['requires']:
            problems.append(f'{rule_name}: relations {requires}, the reference requires {item["requires"]}')
    if problems:
        raise ReceiptError(f'the package rules and ui {reference_path} at {framework} disagree:\n  ' + '\n  '.join(problems))
    return {**result, 'status': 'agrees'}


RUNTIME_CONTRACT = 'distr/core/contracts/shared-runtime.v1.json'


def check_runtime_against_release(ui_root, release_lock, runtime):
    """The shared runtime modules the package asks for, against the release's.

    A package carries no element layer of its own: its bundles ask the page's
    runtime (SF.runtimeModule) for lit, smart-base, element-manifest and the
    rest, with the runtime ABI of the ui-source they were built over. The page
    runs the release's runtime, so the release must have the same ABI, every
    module the package asks for and every name it imports from one.
    """
    framework = release_lock['compatibility_id']
    release = release_lock['runtime_sources']['core']['revision']
    used = (runtime or {}).get('modules') or {}
    if not exists(ui_root, release, RUNTIME_CONTRACT):
        if (runtime or {}).get('abi') is not None:
            raise ReceiptError(f'the package was built for runtime ABI {runtime["abi"]}; {framework} publishes no {RUNTIME_CONTRACT}')
        return {'contract': None, 'status': 'not-published'}
    contract = json.loads(git(ui_root, 'show', f'{release}:{RUNTIME_CONTRACT}'))
    problems = []
    if runtime is None:
        problems.append('the build reported no shared runtime usage (a builder from before 2026-10-28)')
    elif runtime.get('abi') != contract['abi']:
        problems.append(f'built for runtime ABI {runtime.get("abi")}, {framework} runs ABI {contract["abi"]}')
    for module_id, names in sorted(used.items()):
        offered = contract['modules'].get(module_id)
        if offered is None:
            problems.append(f'asks for the shared module {module_id}, which {framework} does not hand out')
            continue
        exports = offered.get('exports')
        if exports is None:
            continue
        missing = [name for name in names if name != '*' and name not in exports]
        if missing:
            problems.append(f'{module_id}: imports {", ".join(missing)}, which {framework} does not export')
    if problems:
        raise ReceiptError(f'the package and the runtime of {framework} disagree:\n  ' + '\n  '.join(problems))
    return {'contract': RUNTIME_CONTRACT, 'status': 'agrees'}


def is_licence_expression(value):
    tokens = value.replace('(', ' ( ').replace(')', ' ) ').split()
    if not tokens or any(not LICENCE_TOKEN.fullmatch(token) for token in tokens):
        return False
    depth, expect_id = 0, True
    for token in tokens:
        if token == '(':
            if not expect_id:
                return False
            depth += 1
        elif token == ')':
            if expect_id or depth == 0:
                return False
            depth -= 1
        elif token in LICENCE_OPERATORS:
            if expect_id:
                return False
            expect_id = True
        else:
            if not expect_id or token.upper() in LICENCE_OPERATORS or token == 'UNLICENSED':
                return False
            expect_id = False
    return depth == 0 and not expect_id


def read_licence(root, revision, folder):
    """The licence the package declares: `license` of the package folder's
    package.json at the built revision."""
    path = f'{folder}/package.json' if folder else 'package.json'
    where = f'{path} of {revision[:12]}'
    if not exists(root, revision, path):
        raise ReceiptError(f'{where} does not exist: a package must declare its licence in its package.json "license"')
    try:
        manifest = json.loads(git(root, 'show', f'{revision}:{path}'))
    except json.JSONDecodeError as error:
        raise ReceiptError(f'{where} is not JSON: {error}') from None
    licence = manifest.get('license') if isinstance(manifest, dict) else None
    if licence is None:
        raise ReceiptError(f'{where} declares no "license": a package must declare its licence (an SPDX id, a LicenseRef-... or an SPDX expression)')
    if not isinstance(licence, str) or not is_licence_expression(licence.strip()):
        raise ReceiptError(f'{where}: "license" {json.dumps(licence)} is not an SPDX id, a LicenseRef-... or an SPDX expression')
    return {'ref': licence.strip()}


def required_files(rules):
    files = [RULE_FILE]
    for rule_name, rule in sorted(rules.items()):
        folder = rule_name[3:]
        if rule.get('js'):
            files.append(f'{RUNTIME_PATH}/{folder}/js/{folder}.js')
        if rule.get('css'):
            files.append(f'{RUNTIME_PATH}/{folder}/css/{folder}.css')
    return files


def build_receipt(args):
    SET_REGISTRY['path'] = args.registry
    report_path = Path(args.report).resolve()
    workspace = report_path.parent
    report = json.loads(report_path.read_text())
    product = (report.get('products') or {}).get('package') or {}
    if report.get('product') != 'package' or report.get('status') != 'PASS' or not product.get('byte_identical'):
        raise ReceiptError('the reproducibility report is not a passing, byte-identical package build')
    name = report['package']
    output_root = workspace / report['output']
    files = files_under(output_root)
    if sha((json.dumps(files, separators=(',', ':')) + '\n').encode()) != product['manifest_sha256']:
        raise ReceiptError(f'{output_root} is not the output the report hashed')

    registered, rules = read_rule_file(output_root / RULE_FILE)
    folders = report['components']
    if registered != name:
        raise ReceiptError(f'{RULE_FILE} registers package {registered}, the build was {name}')
    # A package's shared core (ui-builder libs/packageCore.js): one more rule,
    # the builder's, with a script and no tags; the components that take the
    # core relate to it.
    core = report.get('core')
    core_rule = core['rule'] if core else None
    if core:
        if core_rule != f'cl-{core["folder"]}' or core['folder'] in folders:
            raise ReceiptError(f'the report names the package core {core.get("folder")} with rule {core_rule}')
        if rules.get(core_rule) != {'css': False, 'js': True, 'mode': 'smart', 'tags': [], 'type': 'smart'}:
            raise ReceiptError(f'{RULE_FILE}: {core_rule} is not the rule of a package core: {rules.get(core_rule)}')
        for user in core.get('users', []):
            if not any(relation.get('name') == core_rule for relation in rules.get(f'cl-{user}', {}).get('relation', [])):
                raise ReceiptError(f'cl-{user} takes the package core but does not relate to {core_rule}')
    if sorted(rules) != sorted([*(f'cl-{folder}' for folder in folders), *([core_rule] if core_rule else [])]):
        raise ReceiptError(f'{RULE_FILE} registers {sorted(rules)}, the package holds {folders}' + (f' and the core {core_rule}' if core_rule else ''))
    component_rules = {key: rule for key, rule in rules.items() if key != core_rule}
    required = required_files(rules)
    present = {item['path'] for item in files}
    missing = [path for path in required if path not in present]
    if missing:
        raise ReceiptError('required files are not in the output: ' + ', '.join(missing))

    source = report['package_source']
    licence = read_licence(source['root'], source['revision'], source['path'])
    is_set = bool(report.get('set'))
    set_block = check_set(report, output_root, name, component_rules, licence, args.registry) if is_set else None
    tags_block, tags_data = check_component_tags(report, workspace, name, component_rules, args.as_of) if report.get('component_tags') else (None, None)

    archive = deterministic_tar(output_root, files)
    archive_path = Path(args.archive) if args.archive else workspace / f'package-{name}.tar'
    archive_path.write_bytes(archive)
    if tags_data is not None:
        tags_path = Path(args.component_tags) if args.component_tags else archive_path.parent / COMPONENT_TAGS_ASSET
        tags_path.write_bytes(tags_data)

    treeish = f'{source["revision"]}:{source["path"]}' if source['path'] else source['revision'] + '^{tree}'
    framework = {'source': {'repository': 'simai/ui-source', 'revision': report['source_revision']}, 'release': None}
    # What the package's bundles ask the page's shared runtime for: its ABI, and
    # the modules and names (docs/developer/product-packages.md).
    runtime = report.get('runtime')
    framework['runtime'] = None if runtime is None else {'abi': runtime.get('abi'), 'modules': runtime.get('modules') or {}}
    reference = {'path': f'distr/core/contracts/packages/{name}.package.json', 'release': None, 'status': 'not-checked'}
    if args.ui:
        release_lock, candidates = resolve_release(args.ui, report['source_revision'])
        if release_lock is None:
            warn(f'no free release in {args.ui}/contracts/releases was built from ui-source {report["source_revision"][:12]}')
            reference['status'] = 'no-release'
        else:
            framework['release'] = release_lock['compatibility_id']
            if len(candidates) > 1:
                framework['release_candidates'] = candidates
            reference = check_against_release(args.ui, release_lock, name, rules, folders, output_root, is_set, core_rule, args.as_of)
            framework['runtime_check'] = check_runtime_against_release(args.ui, release_lock, report.get('runtime'))

    by_path = {item['path']: item for item in files}
    receipt = {
        'schema_id': SCHEMA_ID,
        'schema_version': SCHEMA_VERSION,
        'package': name,
        'loader': {
            'declaration': f'SF_BOOT_CONFIG.packages.{name}.base',
            'base': f'<mount>/{RUNTIME_PATH}',
            'rule_file': RULE_FILE,
        },
        'package_source': {
            'repository': source['repository'],
            'revision': source['revision'],
            'path': source['path'],
            'tree': text(source['root'], 'rev-parse', '--verify', treeish),
        },
        'licence': licence,
        'framework': framework,
        'builder': {
            'repository': 'simai/ui-builder',
            'revision': report['builder']['revision'],
            'clean': report['builder']['clean'],
        },
        'node': report['node'],
        'output': {
            'runtime_path': RUNTIME_PATH,
            'files_count': len(files),
            'manifest_sha256': product['manifest_sha256'],
            'archive': archive_path.name,
            'archive_sha256': sha(archive),
            'archive_format': 'ustar; entries sorted; owner 0:0; mtime 0; modes 0755/0644',
        },
        'required_files': [{'path': path, 'sha256': by_path[path]['sha256'], 'size': by_path[path]['size']} for path in required],
        'inventory': {
            'components': len(folders),
            'rules': len(rules),
            'elements': [
                {
                    'element': tag,
                    'rule_name': rule_name,
                    'folder': rule_name[3:],
                    'js': bool(rule.get('js', False)),
                    'css': bool(rule.get('css', False)),
                    'relations': [relation['name'] for relation in rule.get('relation', [])],
                }
                for rule_name, rule in sorted(rules.items())
                for tag in rule['tags']
            ],
        },
        'package_reference': reference,
        **({'core': {
            'folder': core['folder'],
            'rule': core_rule,
            'abi': core['abi'],
            'id_prefix': core['id_prefix'],
            'script': f'{RUNTIME_PATH}/{core["folder"]}/js/{core["folder"]}.js',
            'users': core.get('users', []),
            'modules': core.get('modules', {}),
            'module_users': core.get('module_users', {}),
        }} if core else {}),
        **({'set': set_block} if set_block else {}),
        **({'component_tags': tags_block} if tags_block else {}),
        'files': files,
        'claims': {'production_ready': False},
    }
    output = Path(args.output) if args.output else workspace / 'package-receipt.json'
    output.write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({
        'receipt': str(output),
        'package': name,
        'framework': framework['release'],
        'source': report['source_revision'][:12],
        'package_reference': reference['status'],
        'archive_sha256': receipt['output']['archive_sha256'],
    }))


def main():
    parser = argparse.ArgumentParser(description='Write package-receipt.json for a product package build.')
    parser.add_argument('--report', type=Path, required=True, help='report.json of verify-package-reproducibility.cjs')
    parser.add_argument('--ui', type=Path, help='a ui checkout: resolve the free release and check the package against it')
    parser.add_argument('--registry', type=Path, help='a component set: the shared name registry (ui-source contracts/registry/names.json at main)')
    parser.add_argument('--as-of', help='the date (YYYY-MM-DD) a forwarded relation must still be live on; default: today, UTC')
    parser.add_argument('--output', type=Path, help='default: package-receipt.json beside the report')
    parser.add_argument('--archive', type=Path, help='default: package-<name>.tar beside the report')
    parser.add_argument('--component-tags', type=Path, help='where to write the component tags asset; default: component-tags.v1.json beside the archive')
    args = parser.parse_args()
    if args.as_of is not None and not re.fullmatch(r'\d{4}-\d{2}-\d{2}', args.as_of):
        parser.error('--as-of takes a date, YYYY-MM-DD')
    try:
        build_receipt(args)
    except ReceiptError as error:
        print('PACKAGE_RECEIPT_ERROR — ' + str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
