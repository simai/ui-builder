"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
    COMPONENT_TAGS,
    COMPONENT_TAGS_ASSET,
    checkComponentTags,
    collectPackageRules,
    materializePackageOverlay,
    packageAliasOf,
    readPackageRuleFile,
    renderPackageRuleFile,
    resolvePackageSource,
} = require("../../libs/packageProduct");
const { runPackageBuild } = require("../../libs/componentBuildLifecycle");

const RECEIPT_SCRIPT = path.resolve(__dirname, "../../scripts/write-package-receipt.py");

function writeFile(root, relativePath, content)
{
    const destination = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, content);
}

function git(root, ...args)
{
    const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
}

function commit(root, files, message = "fixture")
{
    for (const [relativePath, content] of Object.entries(files)) writeFile(root, relativePath, content);
    git(root, "add", "-A");
    git(root, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", message);
    return git(root, "rev-parse", "HEAD");
}

function repository(files)
{
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "package-product-"));
    git(root, "init", "-q");
    commit(root, files);
    return root;
}

function rule(name, extra = "", relations = '[{name: "icons"}]')
{
    return `SF.RuleLoader["cl-${name}"] = {tags: ["sf-${name}"], type: "smart", mode: "smart", js: true, ${extra}relation: ${relations}};\n`;
}

function lock(sourceRevision, extra = {})
{
    return `${JSON.stringify({
        schema: "simai.framework.product-package-source-lock.v1",
        source: { repository: "simai/ui-source", revision: sourceRevision },
        ...extra,
    })}\n`;
}

test("the package rule file registers the package's rules under its name, as sorted plain data", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "package-rules-"));
    writeFile(root, "smart/widget/rule.js", rule("widget", "css: true, "));
    writeFile(root, "smart/gauge/rule.js", rule("gauge"));
    const rules = collectPackageRules(root, ["widget", "gauge"]);
    assert.deepEqual(Object.keys(rules), ["cl-gauge", "cl-widget"]);
    assert.deepEqual(Object.keys(rules["cl-widget"]), ["css", "js", "mode", "relation", "tags", "type"]);

    const rendered = renderPackageRuleFile("acme", rules);
    assert.match(rendered, /^\/\/ Package acme: the package rule file\./u);
    assert.match(rendered, /SF_BOOT_CONFIG\.packages\.acme\./u);
    assert.match(rendered, /\nSF\.RuleLoader\.registerPackage\("acme", \{\n {2}rules: \{/u);
    assert.equal(rendered, renderPackageRuleFile("acme", collectPackageRules(root, ["gauge", "widget"])), "rendering is deterministic");
    assert.deepEqual(readPackageRuleFile(rendered), { packageName: "acme", rules: JSON.parse(JSON.stringify(rules)) });

    const registered = [];
    new Function("SF", rendered)({ RuleLoader: { registerPackage: (name, value) => registered.push([name, value]) } });
    assert.deepEqual(JSON.parse(JSON.stringify(registered)), [["acme", { rules: JSON.parse(JSON.stringify(rules)) }]]);

    assert.throws(() => renderPackageRuleFile("Acme", rules), /package name must match/u);
    assert.throws(() => renderPackageRuleFile("1st", rules), /package name must match/u);
});

test("a package rule.js must write exactly its own rule, as data, and claim its own element", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "package-rules-"));
    writeFile(root, "smart/widget/rule.js", rule("widget") + rule("extra"));
    assert.throws(() => collectPackageRules(root, ["widget"]), /must write exactly cl-widget, wrote cl-widget, cl-extra/u);
    writeFile(root, "smart/widget/rule.js", rule("widget", 'package: "acme", '));
    assert.throws(() => collectPackageRules(root, ["widget"]), /without a package field/u);
    writeFile(root, "smart/widget/rule.js", rule("widget", "regex: /x/, "));
    assert.throws(() => collectPackageRules(root, ["widget"]), /not plain data/u);
    writeFile(root, "smart/widget/rule.js", "SF.RuleLoader['cl-widget'] = eval('({})');\n");
    assert.throws(() => collectPackageRules(root, ["widget"]), /Code generation from strings disallowed/u);
    writeFile(root, "smart/widget/rule.js", rule("widget"));
    writeFile(root, "smart/gauge/rule.js", 'SF.RuleLoader["cl-gauge"] = {tags: ["sf-widget"], type: "smart"};\n');
    assert.throws(() => collectPackageRules(root, ["widget", "gauge"]), /both claim <sf-widget>/u);
    assert.throws(() => collectPackageRules(root, ["missing"]), /smart\/missing has no rule\.js/u);
});

test("the overlay takes a package from a subdirectory of a larger repository, at a commit", () => {
    const uiSource = repository({
        "package.json": "{}\n",
        "src/smart/helpers/dom.js": "export const dom = 1;\n",
        "src/smart/buttons/index.js": "export default 1;\n",
    });
    const pin = git(uiSource, "rev-parse", "HEAD");
    const product = repository({
        "README.md": "the product\n",
        "app/server.php": "<?php\n",
        "resources/ui/framework.lock.json": lock(pin, { package: "acme" }),
        "resources/ui/src/smart/widget/index.js": 'import "../helpers/dom";\n',
        "resources/ui/src/smart/widget/rule.js": rule("widget"),
        "resources/ui/src/smart/gauge/index.js": "export default 2;\n",
        "resources/ui/src/smart/gauge/rule.js": rule("gauge"),
        "resources/ui/tests/widget.test.mjs": "\n",
        "resources/ui/src/smart/acme-helpers/format.js": "export const format = 1;\n",
        "resources/ui/notes.md": "not laid\n",
    });
    const built = git(product, "rev-parse", "HEAD");
    writeFile(product, "resources/ui/src/smart/widget/index.js", "a working-tree edit that must not leak\n");

    const fromInside = resolvePackageSource({ packageRoot: path.join(product, "resources/ui") });
    assert.equal(fromInside.packagePath, "resources/ui");
    assert.equal(fs.realpathSync(fromInside.repositoryRoot), fs.realpathSync(product));
    assert.deepEqual(resolvePackageSource({ repositoryRoot: product, packagePath: "resources/ui/" }).packagePath, "resources/ui");
    assert.throws(() => resolvePackageSource({ repositoryRoot: product, packagePath: "../elsewhere" }), /inside the repository/u);

    const overlayRoot = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "package-overlay-")), "overlay");
    const result = materializePackageOverlay({
        overlayRoot,
        packageName: "acme",
        packagePath: "resources/ui",
        repositoryRoot: product,
        uiSourceRoot: uiSource,
    });
    assert.deepEqual(result, {
        components: ["gauge", "widget"],
        laid_files: 6,
        package_path: "resources/ui",
        package_revision: built,
        source_revision: pin,
    });
    assert.equal(fs.readFileSync(path.join(overlayRoot, "src/smart/widget/index.js"), "utf8"), 'import "../helpers/dom";\n');
    assert.ok(fs.existsSync(path.join(overlayRoot, "src/smart/buttons/index.js")));
    assert.ok(fs.existsSync(path.join(overlayRoot, "tests/widget.test.mjs")));
    assert.ok(fs.existsSync(path.join(overlayRoot, "src/smart/acme-helpers/format.js")), "a folder without rule.js is laid, not built");
    assert.ok(!fs.existsSync(path.join(overlayRoot, "notes.md")), "only src, tests and docs are laid");
    assert.ok(!fs.existsSync(path.join(overlayRoot, "app")), "nothing outside the package path is laid");

    const other = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "package-overlay-")), "overlay");
    assert.throws(() => materializePackageOverlay({
        overlayRoot: other, packageName: "other", packagePath: "resources/ui", repositoryRoot: product, uiSourceRoot: uiSource,
    }), /declares package acme, built as other/u);
    assert.throws(() => materializePackageOverlay({
        components: ["widget"], overlayRoot: other, packageName: "acme", packagePath: "resources/ui", repositoryRoot: product, uiSourceRoot: uiSource,
    }), /holds src\/smart\/gauge, not one of widget/u);
});

test("a package may not shadow ui-source, and must pin a full revision the checkout holds", () => {
    const uiSource = repository({ "package.json": "{}\n", "src/smart/helpers/dom.js": "export const dom = 1;\n" });
    const pin = git(uiSource, "rev-parse", "HEAD");
    const fresh = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "package-overlay-")), "overlay");
    const shadow = repository({
        "framework.lock.json": lock(pin),
        "src/smart/widget/rule.js": rule("widget"),
        "src/smart/helpers/dom.js": "a shadow\n",
    });
    assert.throws(
        () => materializePackageOverlay({ overlayRoot: fresh(), packageName: "acme", repositoryRoot: shadow, uiSourceRoot: uiSource }),
        /would replace ui-source's src\/smart\/helpers\/dom\.js/u,
    );
    const unknown = repository({ "framework.lock.json": lock("0".repeat(40)), "src/smart/widget/rule.js": rule("widget") });
    assert.throws(() => materializePackageOverlay({ overlayRoot: fresh(), packageName: "acme", repositoryRoot: unknown, uiSourceRoot: uiSource }), /cat-file/u);
    const short = repository({ "framework.lock.json": lock("abc123"), "src/smart/widget/rule.js": rule("widget") });
    assert.throws(() => materializePackageOverlay({ overlayRoot: fresh(), packageName: "acme", repositoryRoot: short, uiSourceRoot: uiSource }), /full commit/u);
    const unlocked = repository({ "src/smart/widget/rule.js": rule("widget") });
    assert.throws(() => materializePackageOverlay({ overlayRoot: fresh(), packageName: "acme", repositoryRoot: unlocked, uiSourceRoot: uiSource }), /framework\.lock\.json is missing/u);
});

test("the package lifecycle refuses a malformed package definition before planning", async () => {
    const diagnostics = [];
    const runtime = { adapters: {}, reportDiagnostic: value => diagnostics.push(value), webpack() { throw new Error("not reached"); } };
    const base = { outputRoot: "/tmp/never", sourceRoot: "/tmp/never" };
    assert.equal(await runPackageBuild({ ...base }, runtime), 2);
    assert.equal(await runPackageBuild({ ...base, package: { name: "Acme", components: ["widget"] } }, runtime), 2);
    assert.equal(await runPackageBuild({ ...base, package: { name: "acme", components: [] } }, runtime), 2);
    assert.equal(await runPackageBuild({ ...base, package: { name: "acme", components: ["../x"] } }, runtime), 2);
    assert.equal(diagnostics.length, 4);
});

// --- receipt -----------------------------------------------------------------

function sha256(value)
{
    return crypto.createHash("sha256").update(value).digest("hex");
}

function filesUnder(root, current = root)
{
    return fs.readdirSync(current, { withFileTypes: true })
        .sort((left, right) => left.name < right.name ? -1 : 1)
        .flatMap(entry => {
            const absolute = path.join(current, entry.name);
            if (entry.isDirectory()) return filesUnder(root, absolute);
            const contents = fs.readFileSync(absolute);
            return [{ path: path.relative(root, absolute).split(path.sep).join("/"), sha256: sha256(contents), size: contents.length }];
        });
}

const REGISTRY_BUILDER = [
    "def relation_id(name, rule_kinds):",
    "    if name.startswith('cl-'):",
    "        return 'smart.' + name[3:]",
    "    return 'component.' + name",
    "",
].join("\n");

/** A ui checkout with one free release built from `sourceRevision`. */
function freeRelease(sourceRevision, reference, runtimeContract = null, forwards = null)
{
    const ui = repository({
        "scripts/build-framework-registry.py": REGISTRY_BUILDER,
        ...(forwards ? { "distr/core/contracts/smart-rule-forwards.v1.json": `${JSON.stringify({ version: 1, forwards })}\n` } : {}),
        ...(runtimeContract ? { "distr/core/contracts/shared-runtime.v1.json": `${JSON.stringify(runtimeContract)}\n` } : {}),
        "distr/rule/rule.json": `${JSON.stringify([
            { name: "icons", type: "component", tags: ["sf-icon"] },
            { name: "cl-buttons", type: "smart", tags: ["sf-button"] },
        ])}\n`,
    });
    const build = git(ui, "rev-parse", "HEAD");
    const id = `ui-${build.slice(0, 12)}`;
    commit(ui, {
        [`contracts/releases/${id}.lock.json`]: `${JSON.stringify({
            schema_version: 2,
            compatibility_id: id,
            runtime_sources: { core: { revision: build } },
            build_inputs: { source: { commit: sourceRevision } },
        })}\n`,
        ...(reference ? { "distr/core/contracts/packages/acme.package.json": `${JSON.stringify(reference)}\n` } : {}),
    }, "bind");
    return { id, ui };
}

/** A workspace as verify-package-reproducibility.cjs leaves it. */
function packageWorkspace(sourceRevision, rules, manifest = { name: "@example/acme-ui", private: true, license: "Apache-2.0" }, runtime = undefined)
{
    const product = repository({
        "resources/ui/framework.lock.json": lock(sourceRevision),
        ...(manifest === null ? {} : { "resources/ui/package.json": typeof manifest === "string" ? manifest : `${JSON.stringify(manifest)}\n` }),
    });
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "package-workspace-"));
    const output = path.join(workspace, "wave-1/output/package/acme");
    for (const folder of Object.keys(rules).map(name => name.slice(3)))
    {
        writeFile(output, `smart/${folder}/js/${folder}.js`, `/* ${folder} */\n`);
        writeFile(output, `smart/${folder}/js/${folder}.js.gz`, "gz\n");
        if (rules[`cl-${folder}`].css) writeFile(output, `smart/${folder}/css/${folder}.css`, `.${folder}{}\n`);
    }
    writeFile(output, "smart/rule.js", renderPackageRuleFile("acme", rules));
    const files = filesUnder(output);
    writeFile(workspace, "report.json", `${JSON.stringify({
        builder: { clean: true, revision: "b".repeat(40), root: "/builder" },
        components: Object.keys(rules).map(name => name.slice(3)).sort(),
        node: "v20.19.5",
        output: "wave-1/output/package/acme",
        package: "acme",
        package_source: { path: "resources/ui", repository: "example/product-ui", revision: git(product, "rev-parse", "HEAD"), root: product },
        product: "package",
        products: { package: { byte_identical: true, files_count: files.length, manifest_sha256: sha256(`${JSON.stringify(files)}\n`) } },
        ...(runtime === undefined ? {} : { runtime }),
        schema_version: 1,
        source_revision: sourceRevision,
        status: "PASS",
    }, null, 2)}\n`);
    return { output, product, workspace };
}

function receipt(workspace, ui, extra = [])
{
    const result = spawnSync("python3", [RECEIPT_SCRIPT, "--report", path.join(workspace, "report.json"), ...(ui ? ["--ui", ui] : []), ...extra], { encoding: "utf8" });
    const file = path.join(workspace, "package-receipt.json");
    return { result, value: result.status === 0 ? JSON.parse(fs.readFileSync(file, "utf8")) : null };
}

const RULES = {
    "cl-gauge": { js: true, mode: "smart", relation: [{ name: "icons" }], tags: ["sf-gauge"], type: "smart" },
    "cl-widget": { css: true, js: true, mode: "smart", relation: [{ name: "cl-buttons" }, { name: "cl-gauge" }], tags: ["sf-widget"], type: "smart" },
};
const REFERENCE = {
    package: "acme",
    provides: [
        { id: "smart.gauge", element: "sf-gauge", rule_name: "cl-gauge", folder: "gauge", requires: ["component.icons"] },
        { id: "smart.widget", element: "sf-widget", rule_name: "cl-widget", folder: "widget", requires: ["smart.buttons", "smart.gauge"] },
    ],
};

test("the receipt names the package, its source, the free release, the builder and the output's hashes", () => {
    const source = "c".repeat(40);
    const { id, ui } = freeRelease(source, REFERENCE);
    const { output, product, workspace } = packageWorkspace(source, RULES);
    const { result, value } = receipt(workspace, ui);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(value.schema_id, "simai.framework.product-package-receipt");
    assert.equal(value.schema_version, 1);
    assert.equal(value.package, "acme");
    assert.equal(value.loader.declaration, "SF_BOOT_CONFIG.packages.acme.base");
    assert.deepEqual(value.package_source, {
        repository: "example/product-ui",
        revision: git(product, "rev-parse", "HEAD"),
        path: "resources/ui",
        tree: git(product, "rev-parse", "HEAD:resources/ui"),
    });
    assert.deepEqual(value.licence, { ref: "Apache-2.0" });
    assert.deepEqual(Object.keys(value).slice(0, 6), ["schema_id", "schema_version", "package", "loader", "package_source", "licence"]);
    assert.equal("tier" in value.licence, false);
    assert.deepEqual(value.framework, {
        source: { repository: "simai/ui-source", revision: source },
        release: id,
        runtime: null,
        runtime_check: { contract: null, status: "not-published" },
    });
    assert.deepEqual(value.builder, { repository: "simai/ui-builder", revision: "b".repeat(40), clean: true });
    assert.deepEqual(value.required_files.map(item => item.path), [
        "smart/rule.js", "smart/gauge/js/gauge.js", "smart/widget/js/widget.js", "smart/widget/css/widget.css",
    ]);
    assert.equal(value.required_files[0].sha256, sha256(fs.readFileSync(path.join(output, "smart/rule.js"))));
    assert.deepEqual(value.inventory.elements.map(item => [item.element, item.rule_name, item.folder, item.css]), [
        ["sf-gauge", "cl-gauge", "gauge", false],
        ["sf-widget", "cl-widget", "widget", true],
    ]);
    assert.deepEqual({ components: value.inventory.components, rules: value.inventory.rules }, { components: 2, rules: 2 });
    assert.deepEqual(value.package_reference, { path: "distr/core/contracts/packages/acme.package.json", release: id, status: "agrees" });
    const archive = fs.readFileSync(path.join(workspace, value.output.archive));
    assert.equal(value.output.archive_sha256, sha256(archive));
    assert.equal(value.output.files_count, value.files.length);

    // The archive is a function of the files alone.
    const again = receipt(workspace, ui);
    assert.equal(again.value.output.archive_sha256, value.output.archive_sha256);
    const listing = spawnSync("tar", ["-tvf", path.join(workspace, value.output.archive)], { encoding: "utf8" });
    assert.equal(listing.status, 0, listing.stderr);
    assert.match(listing.stdout, /smart\/widget\/css\/widget\.css/u);
});

test("a renamed package element lists its former tags after it, as the reference's element_aliases say", () => {
    const source = "f".repeat(40);
    const renamed = { ...REFERENCE, provides: [REFERENCE.provides[0], { ...REFERENCE.provides[1], element_aliases: [{ from: "sf-old-widget", since: "2026-11-03", remove_after: "2027-01-01" }] }] };
    const { ui } = freeRelease(source, renamed);
    const both = packageWorkspace(source, { ...RULES, "cl-widget": { ...RULES["cl-widget"], tags: ["sf-widget", "sf-old-widget"] } });
    const agreed = receipt(both.workspace, ui);
    assert.equal(agreed.result.status, 0, agreed.result.stderr);
    assert.equal(agreed.value.package_reference.status, "agrees");

    const newOnly = packageWorkspace(source, RULES);
    const refused = receipt(newOnly.workspace, ui);
    assert.equal(refused.result.status, 1);
    assert.match(refused.result.stderr, /cl-widget: tags \['sf-widget'\], the reference says \['sf-widget', 'sf-old-widget'\]/u);
});

test("a missing package reference is a warning; a disagreeing one, a dangling relation or a free element fail", () => {
    const source = "d".repeat(40);
    const absent = freeRelease(source, null);
    const { workspace } = packageWorkspace(source, RULES);
    const warned = receipt(workspace, absent.ui);
    assert.equal(warned.result.status, 0, warned.result.stderr);
    assert.equal(warned.value.package_reference.status, "absent");
    assert.match(warned.result.stderr, /PACKAGE_RECEIPT_WARNING .* publishes no package reference/u);

    const wrong = freeRelease(source, { ...REFERENCE, provides: [REFERENCE.provides[0], { ...REFERENCE.provides[1], requires: ["smart.buttons"] }] });
    const refused = receipt(workspace, wrong.ui);
    assert.equal(refused.result.status, 1);
    assert.match(refused.result.stderr, /cl-widget: relations \['smart\.buttons', 'smart\.gauge'\], the reference requires \['smart\.buttons'\]/u);

    const dangling = packageWorkspace(source, { ...RULES, "cl-gauge": { ...RULES["cl-gauge"], relation: [{ name: "nowhere" }] } });
    assert.match(receipt(dangling.workspace, absent.ui).result.stderr, /relation nowhere is neither a package rule nor a rule of/u);

    const clash = packageWorkspace(source, { ...RULES, "cl-gauge": { ...RULES["cl-gauge"], tags: ["sf-button"] } });
    assert.match(receipt(clash.workspace, absent.ui).result.stderr, /<sf-button> is also an element of the free release/u);

    const none = freeRelease("e".repeat(40), null);
    const unreleased = receipt(workspace, none.ui);
    assert.equal(unreleased.result.status, 0, unreleased.result.stderr);
    assert.equal(unreleased.value.framework.release, null);
    assert.equal(unreleased.value.package_reference.status, "no-release");
});

const FORWARDS = {
    "cl-button-group": { to: "cl-buttons", since: "2026-11-08", remove_after: "2027-01-01", journal: "path-smart-button-group-to-buttons" },
    "cl-old-gauge": { to: "cl-gauge", since: "2026-11-03", remove_after: "2027-01-01", journal: "path-smart-old-gauge-to-gauge" },
    "cl-gone": { to: "cl-nowhere", since: "2026-11-03", remove_after: "2027-01-01", journal: "path-smart-gone" },
};
const FORWARDED_RULES = {
    ...RULES,
    "cl-widget": { ...RULES["cl-widget"], relation: [{ name: "cl-button-group" }, { name: "cl-old-gauge" }] },
};

test("a relation to a former rule name the release forwards is accepted and recorded as resolved", () => {
    const source = "a".repeat(40);
    const { id, ui } = freeRelease(source, REFERENCE, null, FORWARDS);
    const { workspace } = packageWorkspace(source, FORWARDED_RULES);
    for (const asOf of ["2026-11-09", "2027-01-01"])
    {
        const { result, value } = receipt(workspace, ui, ["--as-of", asOf]);
        assert.equal(result.status, 0, result.stderr);
        // The reference requires what the forward resolves to (a free rule, a package rule).
        assert.equal(value.package_reference.status, "agrees");
        assert.deepEqual(value.package_reference.relation_aliases, [
            { rule: "cl-widget", relation: "cl-button-group", resolves_to: "cl-buttons", kind: "rule-forward", contract: "distr/core/contracts/smart-rule-forwards.v1.json", since: "2026-11-08", remove_after: "2027-01-01", journal: ["path-smart-button-group-to-buttons"] },
            { rule: "cl-widget", relation: "cl-old-gauge", resolves_to: "cl-gauge", kind: "rule-forward", contract: "distr/core/contracts/smart-rule-forwards.v1.json", since: "2026-11-03", remove_after: "2027-01-01", journal: ["path-smart-old-gauge-to-gauge"] },
        ]);
        assert.deepEqual(value.inventory.elements.find(item => item.rule_name === "cl-widget").relations, ["cl-button-group", "cl-old-gauge"]);
        assert.match(result.stderr, new RegExp(`cl-widget: relation cl-button-group is a former name; ${id} forwards it to cl-buttons until 2027-01-01`, "u"));
    }
    // Without a former name, the receipt carries no aliases.
    const plain = receipt(packageWorkspace(source, RULES).workspace, ui, ["--as-of", "2026-11-09"]);
    assert.equal(plain.result.status, 0, plain.result.stderr);
    assert.equal("relation_aliases" in plain.value.package_reference, false);
});

test("a relation the release neither has nor forwards, or forwards to no rule, is refused", () => {
    const source = "a".repeat(40);
    const { ui } = freeRelease(source, null, null, FORWARDS);
    const unknown = packageWorkspace(source, { ...RULES, "cl-gauge": { ...RULES["cl-gauge"], relation: [{ name: "cl-button-groups" }] } });
    const refused = receipt(unknown.workspace, ui, ["--as-of", "2026-11-09"]);
    assert.equal(refused.result.status, 1);
    assert.match(refused.result.stderr, /cl-gauge: relation cl-button-groups is neither a package rule nor a rule of ui-[0-9a-f]{12} nor a former name it forwards/u);

    const dangling = packageWorkspace(source, { ...RULES, "cl-gauge": { ...RULES["cl-gauge"], relation: [{ name: "cl-gone" }] } });
    const nowhere = receipt(dangling.workspace, ui, ["--as-of", "2026-11-09"]);
    assert.equal(nowhere.result.status, 1);
    assert.match(nowhere.result.stderr, /cl-gauge: relation cl-gone leads through cl-gone -> cl-nowhere to no rule/u);
});

test("a relation to a former rule name whose forward has expired is refused", () => {
    const source = "a".repeat(40);
    const { ui } = freeRelease(source, REFERENCE, null, FORWARDS);
    const { workspace } = packageWorkspace(source, FORWARDED_RULES);
    const { result } = receipt(workspace, ui, ["--as-of", "2027-01-02"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /cl-widget: relation cl-button-group is a former name forwarded to cl-buttons until 2027-01-01; the forward has expired \(2027-01-02\)/u);
    assert.match(result.stderr, /cl-widget: relation cl-old-gauge is a former name forwarded to cl-gauge until 2027-01-01; the forward has expired/u);
    assert.equal(receipt(workspace, ui, ["--as-of", "1 Jan 2027"]).result.status, 2);
});

test("the receipt refuses an output the report did not hash, or a rule file of another package", () => {
    const source = "f".repeat(40);
    const { output, workspace } = packageWorkspace(source, RULES);
    writeFile(output, "smart/gauge/js/gauge.js", "/* edited after the build */\n");
    assert.match(receipt(workspace).result.stderr, /is not the output the report hashed/u);

    const other = packageWorkspace(source, RULES);
    const report = JSON.parse(fs.readFileSync(path.join(other.workspace, "report.json"), "utf8"));
    writeFile(other.output, "smart/rule.js", renderPackageRuleFile("other", RULES));
    const files = filesUnder(other.output);
    report.products.package.manifest_sha256 = sha256(`${JSON.stringify(files)}\n`);
    writeFile(other.workspace, "report.json", JSON.stringify(report));
    assert.match(receipt(other.workspace).result.stderr, /registers package other, the build was acme/u);
});

test("the receipt records the package's declared licence and refuses a package that declares none", () => {
    const source = "a".repeat(40);
    const expression = "PolyForm-Small-Business-1.0.0 OR LicenseRef-SIMAI-Commercial";
    const dual = packageWorkspace(source, RULES, { name: "@example/acme-ui", license: expression });
    const recorded = receipt(dual.workspace);
    assert.equal(recorded.result.status, 0, recorded.result.stderr);
    assert.deepEqual(recorded.value.licence, { ref: expression });

    // The licence lives in the receipt only: the archive is the same bytes.
    const plain = packageWorkspace(source, RULES);
    assert.equal(receipt(plain.workspace).value.output.archive_sha256, recorded.value.output.archive_sha256);

    const silent = packageWorkspace(source, RULES, { name: "@example/acme-ui", private: true });
    const refused = receipt(silent.workspace);
    assert.equal(refused.result.status, 1);
    assert.match(refused.result.stderr, /PACKAGE_RECEIPT_ERROR — resources\/ui\/package\.json of [0-9a-f]{12} declares no "license": a package must declare its licence/u);
    assert.ok(!fs.existsSync(path.join(silent.workspace, "package-receipt.json")));

    const missing = receipt(packageWorkspace(source, RULES, null).workspace);
    assert.equal(missing.result.status, 1);
    assert.match(missing.result.stderr, /resources\/ui\/package\.json of [0-9a-f]{12} does not exist: a package must declare its licence/u);

    for (const license of ["UNLICENSED", "SEE LICENSE IN LICENSE.md", "", "MIT OR", { type: "MIT" }])
    {
        const bad = receipt(packageWorkspace(source, RULES, { name: "@example/acme-ui", license }).workspace);
        assert.equal(bad.result.status, 1, `license ${JSON.stringify(license)} was accepted`);
        assert.match(bad.result.stderr, /is not an SPDX id, a LicenseRef-\.\.\. or an SPDX expression/u);
    }
});

test("the receipt records what the package asks the shared runtime for, and checks it against the release's runtime", () => {
    // A package carries no element layer of its own: its bundles ask the
    // page's runtime, which is the release's (2026-10-28).
    const source = "f".repeat(40);
    const contract = {
        schema: "simai.framework.shared-runtime",
        version: 1,
        abi: 1,
        core_hosted: ["aliases"],
        modules: {
            lit: { source: "lit", exports: null },
            aliases: { source: "core/js/aliases.js", exports: ["installAliases"] },
            "element-manifest": { source: "core/js/element-manifest.js", exports: ["elementFromManifest"] },
        },
    };
    const usage = { schema: "simai.framework.shared-runtime-usage", version: 1, abi: 1, modules: { "element-manifest": ["elementFromManifest"], lit: ["html"] } };
    const { ui } = freeRelease(source, REFERENCE, contract);
    const agreed = receipt(packageWorkspace(source, RULES, undefined, usage).workspace, ui);
    assert.equal(agreed.result.status, 0, agreed.result.stderr);
    assert.deepEqual(agreed.value.framework.runtime, { abi: 1, modules: usage.modules });
    assert.deepEqual(agreed.value.framework.runtime_check, { contract: "distr/core/contracts/shared-runtime.v1.json", status: "agrees" });

    const otherAbi = receipt(packageWorkspace(source, RULES, undefined, { ...usage, abi: 2 }).workspace, ui);
    assert.equal(otherAbi.result.status, 1);
    assert.match(otherAbi.result.stderr, /built for runtime ABI 2, ui-[0-9a-f]{12} runs ABI 1/u);

    const unknownName = receipt(packageWorkspace(source, RULES, undefined, { ...usage, modules: { "element-manifest": ["elementFromManifest", "gone"] } }).workspace, ui);
    assert.match(unknownName.result.stderr, /element-manifest: imports gone, which ui-[0-9a-f]{12} does not export/u);

    const unknownModule = receipt(packageWorkspace(source, RULES, undefined, { ...usage, modules: { "host-port": ["portOf"] } }).workspace, ui);
    assert.match(unknownModule.result.stderr, /asks for the shared module host-port, which ui-[0-9a-f]{12} does not hand out/u);

    const unreported = receipt(packageWorkspace(source, RULES).workspace, ui);
    assert.match(unreported.result.stderr, /reported no shared runtime usage/u);

    const older = freeRelease(source, REFERENCE);
    const beforeContract = receipt(packageWorkspace(source, RULES, undefined, usage).workspace, older.ui);
    assert.match(beforeContract.result.stderr, /built for runtime ABI 1; ui-[0-9a-f]{12} publishes no distr\/core\/contracts\/shared-runtime\.v1\.json/u);
});

// --- component tags ----------------------------------------------------------

/** A component-tags file (ui-source's format) for `rules`, every rule's tags under it. */
function componentTags(rules, name = "acme", drop = [])
{
    const entries = Object.entries(rules)
        .flatMap(([rule, value]) => value.tags.map(tag => ({ tag, package: name, version: "1.0.0", loaded_by: "loader", rule, id: `smart.${rule.slice(3)}` })))
        .filter(entry => !drop.includes(entry.tag))
        .sort((left, right) => left.tag < right.tag ? -1 : 1);

    return `${JSON.stringify({
        $schema: "https://simai.io/contracts/component-tags.v1.schema.json",
        schema: "simai.framework.component-tags",
        schema_version: 1,
        summary: "fixture",
        counts: { [name]: entries.length },
        elsewhere: [],
        entries,
    }, null, 2)}\n`;
}

/** Lay `bytes` as the build lays the component tags (an asset outside the output), and name it in the report. */
function withComponentTags(workspace, bytes, alias = undefined)
{
    const asset = "wave-1/output/assets/acme/component-tags.v1.json";
    writeFile(workspace, asset, bytes);
    const reportPath = path.join(workspace, "report.json");
    const value = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    value.component_tags = { source: COMPONENT_TAGS, path: asset, sha256: sha256(bytes), ...(alias ? { alias } : {}) };
    fs.writeFileSync(reportPath, `${JSON.stringify(value, null, 2)}\n`);
}

test("the build checks a package's component tags against its rule file, under its name or a dated alias of it", () => {
    assert.equal(COMPONENT_TAGS, "contracts/component-tags.v1.json");
    assert.equal(COMPONENT_TAGS_ASSET, "component-tags.v1.json");
    assert.equal(checkComponentTags(Buffer.from(componentTags(RULES)), "acme", RULES).entries.length, 2);
    assert.throws(() => checkComponentTags(Buffer.from(componentTags(RULES, "other")), "acme", RULES), /entries of package other, built as acme/u);
    assert.throws(() => checkComponentTags(Buffer.from(componentTags(RULES, "acme", ["sf-widget"])), "acme", RULES),
        /sf-widget: rule cl-widget lists it, no entry does/u);
    const extra = { ...RULES, "cl-extra": { js: true, mode: "smart", tags: ["sf-extra"], type: "smart" } };
    assert.throws(() => checkComponentTags(Buffer.from(componentTags(extra)), "acme", RULES), /sf-extra: the entry names rule cl-extra, no rule lists it/u);
    assert.throws(() => checkComponentTags(Buffer.from("{\"schema\":\"other\"}\n"), "acme", RULES), /not simai\.framework\.component-tags/u);
    assert.throws(() => checkComponentTags(Buffer.from("not json"), "acme", RULES), /contracts\/component-tags\.v1\.json is not JSON/u);

    // larena -> pro: a build under the dated alias takes the file of the name it aliases, until remove_after.
    const alias = { of: "pro", remove_after: "2027-01-01", reference: "packages/larena.package.json" };
    const pro = Buffer.from(componentTags(RULES, "pro"));
    assert.equal(checkComponentTags(pro, "larena", RULES, { alias, asOf: "2027-01-01" }).entries.length, 2);
    assert.throws(() => checkComponentTags(pro, "larena", RULES, { alias, asOf: "2027-01-02" }), /larena was a dated alias of pro until 2027-01-01; build as pro/u);
    assert.throws(() => checkComponentTags(Buffer.from(componentTags(RULES, "larena")), "larena", RULES, { alias, asOf: "2026-12-13" }),
        /entries of package larena, built as larena \(a dated alias of pro\)/u);
    assert.throws(() => checkComponentTags(pro, "larena", RULES), /entries of package pro, built as larena/u, "no alias, no pass");

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "package-alias-"));
    writeFile(root, "src/core/contracts/packages/larena.package.json", `${JSON.stringify({ package: "larena", alias_of: "pro", remove_after: "2027-01-01" })}\n`);
    writeFile(root, "src/core/contracts/packages/pro.package.json", `${JSON.stringify({ package: "pro", provides: [] })}\n`);
    assert.deepEqual(packageAliasOf(root, "larena"), alias);
    assert.equal(packageAliasOf(root, "pro"), null);
    assert.equal(packageAliasOf(root, "acme"), null);
});

test("a package's component tags are a receipt asset of their own; the archive stays smart/ only", () => {
    const source = "a".repeat(40);
    const plain = packageWorkspace(source, RULES);
    const before = receipt(plain.workspace);
    assert.equal(before.result.status, 0, before.result.stderr);
    assert.equal("component_tags" in before.value, false);

    const { workspace } = packageWorkspace(source, RULES);
    const bytes = componentTags(RULES);
    withComponentTags(workspace, bytes);
    const { result, value } = receipt(workspace);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(value.component_tags, {
        asset: "component-tags.v1.json", source: COMPONENT_TAGS, sha256: sha256(bytes), size: Buffer.byteLength(bytes), package: "acme", entries: 2,
    });
    assert.equal(fs.readFileSync(path.join(workspace, "component-tags.v1.json"), "utf8"), bytes, "written beside the archive");
    assert.ok(!value.files.some(item => !item.path.startsWith("smart/")), "not in the files");
    assert.equal(value.output.manifest_sha256, before.value.output.manifest_sha256);
    assert.equal(value.output.archive_sha256, before.value.output.archive_sha256, "the archive is the one without tags");
    const listing = spawnSync("tar", ["-tf", path.join(workspace, value.output.archive)], { encoding: "utf8" });
    assert.deepEqual(listing.stdout.split("\n").filter(line => line && !line.startsWith("smart/")), []);

    const elsewhere = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tags-asset-")), "tags.json");
    assert.equal(receipt(workspace, null, ["--component-tags", elsewhere]).result.status, 0);
    assert.equal(fs.readFileSync(elsewhere, "utf8"), bytes);

    const short = packageWorkspace(source, RULES);
    withComponentTags(short.workspace, componentTags(RULES, "acme", ["sf-gauge"]));
    assert.match(receipt(short.workspace).result.stderr, /sf-gauge: rule cl-gauge lists it, no entry does/u);

    const swapped = packageWorkspace(source, RULES);
    withComponentTags(swapped.workspace, bytes);
    const report = JSON.parse(fs.readFileSync(path.join(swapped.workspace, "report.json"), "utf8"));
    report.component_tags.sha256 = "0".repeat(64);
    fs.writeFileSync(path.join(swapped.workspace, "report.json"), JSON.stringify(report));
    assert.match(receipt(swapped.workspace).result.stderr, /is not the component tags the build copied/u);

    // Built as acme under a dated alias of "other": the file is other's.
    const alias = { of: "other", remove_after: "2027-01-01", reference: "packages/acme.package.json" };
    const aliased = packageWorkspace(source, RULES);
    withComponentTags(aliased.workspace, componentTags(RULES, "other"), alias);
    const taken = receipt(aliased.workspace, null, ["--as-of", "2027-01-01"]);
    assert.equal(taken.result.status, 0, taken.result.stderr);
    assert.equal(taken.value.component_tags.package, "other");
    assert.deepEqual(taken.value.component_tags.alias, alias);
    assert.match(receipt(aliased.workspace, null, ["--as-of", "2027-01-02"]).result.stderr, /acme was a dated alias of other until 2027-01-01/u);
});
