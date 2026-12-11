"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const pako = require("pako");
const crypto = require("node:crypto");
const { RULE_SCRIPT_TIME_LIMIT_MS } = require("./ruleScriptLimit");
const {
    materializeLegacyRuntimeCompatibility,
} = require("./legacyRuntimeCompatibility");

const SOURCE_ASSET_EXTENSIONS = Object.freeze(new Set([
    ".gif",
    ".html",
    ".jpeg",
    ".jpg",
    ".json",
    ".otf",
    ".png",
    ".svg",
    ".webp",
    ".woff",
    ".woff2",
]));
const GZIP_EXTENSIONS = Object.freeze(new Set([
    ".css",
    ".html",
    ".js",
    ".json",
    ".mjs",
    ".svg",
]));
// A language file in its script form (owner decision C282, ui-source
// scripts/build-language-packs.mjs): core/lang/<code>.js, a classic script a
// page includes before core.js so its words are there before the first paint,
// offline and in a one-file build too. Shipped as source, like the JSON parts
// beside it.
const LANGUAGE_SCRIPT = /^core\/lang\/[a-z]{2,3}(?:-[a-z0-9]{2,8})*\.js$/u;
const NORMALIZED_TEXT_EXTENSIONS = Object.freeze(new Set([
    ".js",
    ".mjs",
]));

function compareCodeUnits(left, right)
{
    return left < right ? -1 : left > right ? 1 : 0;
}

function isWithin(root, candidate)
{
    const relative = path.relative(root, candidate);

    return relative === ""
        || (!relative.startsWith(`..${path.sep}`)
            && relative !== ".."
            && !path.isAbsolute(relative));
}

function assertRegularTree(root, label)
{
    const canonicalRoot = fs.realpathSync(root);

    if (!fs.statSync(canonicalRoot).isDirectory())
    {
        throw new Error(`${label} must be a directory`);
    }

    return canonicalRoot;
}

function sortedEntries(directory)
{
    return fs.readdirSync(directory, { withFileTypes: true })
        .sort((left, right) => compareCodeUnits(left.name, right.name));
}

function walkRegularFiles(root, label)
{
    const files = [];

    function visit(directory)
    {
        for (const dirent of sortedEntries(directory))
        {
            const candidate = path.join(directory, dirent.name);
            const stat = fs.lstatSync(candidate);

            if (stat.isSymbolicLink())
            {
                throw new Error(`${label} contains a symlink: ${candidate}`);
            }

            if (stat.isDirectory())
            {
                visit(candidate);
            }
            else if (stat.isFile())
            {
                files.push(candidate);
            }
        }
    }

    visit(root);

    return files;
}

function safeDestination(outputRoot, relativePath, label)
{
    const destination = path.resolve(outputRoot, relativePath);

    if (!isWithin(outputRoot, destination) || destination === outputRoot)
    {
        throw new Error(`${label} escapes output root`);
    }

    return destination;
}

// A host port's conformance kit ships whole. Its digest (port.json
// conformance.sha256) is over every file of the kit directory: for each file,
// sorted, the line "<path relative to the kit> <sha256 of the bytes>\n", then
// the sha256 of that listing (ui-source tests/host-port-kits.contract.test.mjs).
// The extension rule copied the cases and the manifest but not kit/README.md,
// so no consumer could recompute a shipped digest (2026-10-28). Every file of
// a kit is copied whatever its extension, the source kit must match its pin,
// and the shipped kit, read without the .gz files the build adds beside them,
// must give the same digest.
const PORTS_ROOT = "core/contracts/ports";

function portKitDigest(kitRoot, { skipGzip = false } = {})
{
    const lines = [];

    for (const file of walkRegularFiles(kitRoot, "port kit"))
    {
        if (skipGzip && file.endsWith(".gz"))
        {
            continue;
        }

        const relative = path.relative(kitRoot, file).split(path.sep).join("/");
        lines.push(`${relative} ${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}\n`);
    }

    lines.sort(compareCodeUnits);

    return crypto.createHash("sha256").update(lines.join("")).digest("hex");
}

function portKits(root)
{
    const portsRoot = path.join(root, PORTS_ROOT);
    const kits = [];

    if (!fs.existsSync(portsRoot) || !fs.lstatSync(portsRoot).isDirectory())
    {
        return kits;
    }

    for (const port of sortedEntries(portsRoot).filter((entry) => entry.isDirectory()))
    {
        for (const edition of sortedEntries(path.join(portsRoot, port.name)).filter((entry) => entry.isDirectory()))
        {
            const editionRoot = path.join(portsRoot, port.name, edition.name);
            const portPath = path.join(editionRoot, "port.json");

            if (!fs.existsSync(portPath))
            {
                continue;
            }

            const conformance = JSON.parse(fs.readFileSync(portPath, "utf8")).conformance;

            if (!conformance || !conformance.kit)
            {
                continue;
            }

            const kitRoot = path.resolve(editionRoot, conformance.kit);

            if (!isWithin(editionRoot, kitRoot) || kitRoot === editionRoot
                || !fs.existsSync(kitRoot) || !fs.lstatSync(kitRoot).isDirectory())
            {
                throw new Error(`port kit missing or unsafe: ${path.relative(root, editionRoot)}`);
            }

            kits.push({
                kitRoot,
                label: path.relative(root, editionRoot).split(path.sep).join("/"),
                sha256: conformance.sha256,
            });
        }
    }

    return kits;
}

function assertShippedPortKits(outputRoot)
{
    for (const kit of portKits(outputRoot))
    {
        if (portKitDigest(kit.kitRoot, { skipGzip: true }) !== kit.sha256)
        {
            throw new Error(`shipped port kit does not give its pinned digest: ${kit.label}`);
        }
    }
}

// Block author kits (ui-source src/core/kits/, 2026-11-04): the sample blocks
// a host loads -- type and editor manifests, words, a renderer module, its
// sheet, its cases -- ship whole under core/kits/, whatever the extension, as
// a port kit does. Before, kits/ stood outside the built tree and no host
// could load a sample from the release (simai/ui-editor visual parity).
const BLOCK_KITS_ROOT = "core/kits";

function blockKitFiles(root)
{
    const kitsRoot = path.join(root, BLOCK_KITS_ROOT);

    if (!fs.existsSync(kitsRoot) || !fs.lstatSync(kitsRoot).isDirectory())
    {
        return [];
    }

    return walkRegularFiles(kitsRoot, "block kit")
        .map((file) => path.relative(root, file).split(path.sep).join("/"))
        .sort(compareCodeUnits);
}

function assertShippedBlockKits(plan)
{
    if (!plan.entries.some((entry) => entry.target === "core"))
    {
        return;
    }

    for (const relative of blockKitFiles(plan.sourceRoot))
    {
        if (!fs.existsSync(path.join(plan.outputRoot, relative)))
        {
            throw new Error(`block kit file did not ship: ${relative}`);
        }
    }
}

const IMPORT_SPECIFIER = /(?:^|[;\s])(?:import|export)\s+(?:[^'";]*?\sfrom\s+)?["'](\.{1,2}\/[^"']+)["']|import\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/gu;

function materializeSourceAssets(plan)
{
    const sourceRoot = assertRegularTree(plan.sourceRoot, "sourceRoot");
    const outputRoot = path.resolve(plan.outputRoot);
    const copied = [];
    const normativeAssets = new Set();
    const contractsRoot = path.join(sourceRoot, "core/contracts");
    const normativeLocks = [{
        contractRoot: path.join(contractsRoot, "composition-recipe-v1"),
        schema: "simai.composition.recipe-contract-lock.v1",
        label: "Recipe",
    }];

    if (fs.existsSync(contractsRoot) && fs.lstatSync(contractsRoot).isDirectory())
    {
        for (const directory of fs.readdirSync(contractsRoot).sort())
        {
            if (/^composition-[a-z0-9-]+-v[0-9]+$/u.test(directory) && directory !== "composition-recipe-v1")
            {
                normativeLocks.push({
                    contractRoot: path.join(contractsRoot, directory),
                    schema: "simai.composition.capability-contract-lock.v1",
                    label: `Composition capability ${directory}`,
                });
            }
        }

        // The SIMAI Framework Data Format (sf.data), one folder per line:
        // core/contracts/data/sf.data/<major>.<minor>/. Its SPEC, kit and
        // reference mock are Markdown and Python, which the extension rule
        // drops, so the folder ships through its normative-file lock like the
        // composition contracts (ui-source tools/data/sync-standard.mjs).
        const formatRoot = path.join(contractsRoot, "data", "sf.data");

        if (fs.existsSync(formatRoot) && fs.lstatSync(formatRoot).isDirectory())
        {
            for (const line of fs.readdirSync(formatRoot).sort())
            {
                if (/^[0-9]+\.[0-9]+$/u.test(line))
                {
                    normativeLocks.push({
                        contractRoot: path.join(formatRoot, line),
                        schema: "simai.sf-data.standard-contract-lock",
                        label: `sf.data ${line}`,
                        required: true,
                    });
                }
            }
        }
    }

    for (const { contractRoot, schema, label, required } of normativeLocks)
    {
        const lockPath = path.join(contractRoot, "contract.lock.json");

        if (!plan.entries.some((entry) => entry.target === "core"))
        {
            continue;
        }

        if (!fs.existsSync(lockPath))
        {
            // A line of sf.data without its lock would ship without its
            // Markdown and Python files, silently (desk return R2, G1 round 1).
            if (required)
            {
                throw new Error(`${label} has no normative-file lock (contract.lock.json): its SPEC, kit and mock would not ship`);
            }

            continue;
        }

        const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));

        if (lock.schema !== schema
            || !lock.normativeFiles || typeof lock.normativeFiles !== "object"
            || Array.isArray(lock.normativeFiles))
        {
            throw new Error(`invalid ${label} normative-file lock`);
        }

        for (const [relative, expected] of Object.entries(lock.normativeFiles))
        {
            if (!relative || relative.includes("\\") || path.isAbsolute(relative)
                || relative.split("/").some((part) => part === ".." || part === "."))
            {
                throw new Error(`invalid ${label} normative path: ${relative}`);
            }

            const asset = path.resolve(contractRoot, relative);

            if (!isWithin(contractRoot, asset) || !fs.existsSync(asset)
                || !fs.lstatSync(asset).isFile()
                || !isWithin(contractRoot, fs.realpathSync(asset)))
            {
                throw new Error(`missing or unsafe ${label} normative file: ${relative}`);
            }

            const actual = `sha256:${crypto.createHash("sha256")
                .update(fs.readFileSync(asset)).digest("hex")}`;

            if (actual !== expected)
            {
                throw new Error(`${label} normative digest mismatch: ${relative}`);
            }

            normativeAssets.add(fs.realpathSync(asset));
        }
    }

    const kitRoots = [];
    const blockKitsRoot = path.join(sourceRoot, BLOCK_KITS_ROOT);

    if (plan.entries.some((entry) => entry.target === "core")
        && fs.existsSync(blockKitsRoot) && fs.lstatSync(blockKitsRoot).isDirectory())
    {
        kitRoots.push(fs.realpathSync(blockKitsRoot));
    }

    for (const kit of portKits(sourceRoot))
    {
        if (portKitDigest(kit.kitRoot) !== kit.sha256)
        {
            throw new Error(`port kit does not give its pinned digest: ${kit.label}`);
        }

        kitRoots.push(fs.realpathSync(kit.kitRoot));
    }

    for (const entry of plan.entries)
    {
        const entryDirectory = path.dirname(entry.input);

        for (const source of walkRegularFiles(entryDirectory, "source asset tree"))
        {
            const canonicalSource = fs.realpathSync(source);

            if (!isWithin(sourceRoot, canonicalSource))
            {
                throw new Error(`source asset escapes source root: ${source}`);
            }

            const relativePath = path.relative(sourceRoot, canonicalSource);
            const extension = path.extname(canonicalSource).toLowerCase();
            const portableRelativePath = relativePath.split(path.sep).join("/");

            if (!SOURCE_ASSET_EXTENSIONS.has(extension) && !normativeAssets.has(canonicalSource)
                && !kitRoots.some((kitRoot) => isWithin(kitRoot, canonicalSource))
                && !(extension === ".mjs"
                    && /^core\/js\/(?:composition|assembly)\/[A-Za-z0-9._-]+\.mjs$/u.test(portableRelativePath))
                && !(extension === ".js" && LANGUAGE_SCRIPT.test(portableRelativePath)))
            {
                continue;
            }

            const destination = safeDestination(outputRoot, relativePath, "source asset");
            fs.mkdirSync(path.dirname(destination), { recursive: true });

            if (fs.existsSync(destination))
            {
                if (!fs.statSync(destination).isFile()
                    || !fs.readFileSync(destination).equals(fs.readFileSync(canonicalSource)))
                {
                    throw new Error(`source asset collides with generated output: ${destination}`);
                }
            }
            else
            {
                fs.copyFileSync(canonicalSource, destination);
            }

            copied.push(destination);
        }
    }

    // What a shipped module imports by a relative path ships with it, and what
    // that imports, so the source modules work where they are laid: the
    // composition modules import ../page-language.js and their own
    // schema-name.mjs (2026-10-18); the assembly modules (SF.Assembly,
    // 2026-10-27) import ../page-language.js too. Only scripts under the
    // source root.
    const queue = copied.filter((file) => path.extname(file).toLowerCase() === ".mjs");

    while (queue.length)
    {
        const file = queue.shift();

        for (const match of fs.readFileSync(file, "utf8").matchAll(IMPORT_SPECIFIER))
        {
            const specifier = match[1] || match[2];
            const destination = path.resolve(path.dirname(file), specifier);
            const relativePath = path.relative(outputRoot, destination);
            const source = path.join(sourceRoot, relativePath);

            if (!isWithin(outputRoot, destination) || fs.existsSync(destination)
                || !/\.m?js$/u.test(destination) || !fs.existsSync(source) || !fs.statSync(source).isFile())
            {
                continue;
            }

            fs.mkdirSync(path.dirname(destination), { recursive: true });
            fs.copyFileSync(fs.realpathSync(source), destination);
            copied.push(destination);
            queue.push(destination);
        }
    }

    return copied;
}

function entryLeaf(entry)
{
    return path.basename(entry.key);
}

function isStylesheetOnlyCompatibilityScript(source)
{
    return /^\s*import\s+["']\.\/scss\/index\.scss["'];?\s*$/u.test(source);
}

function materializeEmptyCompatibilityScripts(plan)
{
    const written = [];

    for (const entry of plan.entries)
    {
        if (path.extname(entry.input).toLowerCase() !== ".scss")
        {
            continue;
        }

        const compatibilitySource = path.join(path.dirname(entry.input), "index.js");
        let stat;

        try
        {
            stat = fs.lstatSync(compatibilitySource);
        }
        catch (error)
        {
            if (error && error.code === "ENOENT")
            {
                stat = null;
            }
            else
            {
                throw error;
            }
        }

        if (stat && (stat.isSymbolicLink() || !stat.isFile()))
        {
            throw new Error(`compatibility script source must be a regular file: ${compatibilitySource}`);
        }

        const source = stat
            ? fs.readFileSync(compatibilitySource, "utf8")
            : "";

        if (source.length > 0 && !isStylesheetOnlyCompatibilityScript(source))
        {
            throw new Error(`uncompiled compatibility script is not stylesheet-only: ${compatibilitySource}`);
        }

        const destination = safeDestination(
            plan.outputRoot,
            path.relative(
                plan.outputRoot,
                path.join(entry.outputDirectory, "js", `${entryLeaf(entry)}.js`),
            ),
            "compatibility script",
        );

        if (!fs.existsSync(destination))
        {
            fs.mkdirSync(path.dirname(destination), { recursive: true });
            fs.writeFileSync(destination, Buffer.alloc(0));
            written.push(destination);
        }
    }

    return written;
}

function materializeUtilityAggregateCompatibility(plan)
{
    if (!plan.entries.some(entry => entry.target === "utility"))
    {
        return [];
    }

    const destination = safeDestination(
        plan.outputRoot,
        "utility/js/utility.js",
        "utility aggregate compatibility script",
    );

    if (fs.existsSync(destination))
    {
        if (!fs.statSync(destination).isFile()
            || fs.statSync(destination).size !== 0)
        {
            throw new Error(`utility aggregate compatibility script collides with generated output: ${destination}`);
        }

        return [];
    }

    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, Buffer.alloc(0));

    return [destination];
}

function normalizeRuleValue(value, label)
{
    if (value === null
        || typeof value === "boolean"
        || typeof value === "string")
    {
        return value;
    }

    if (typeof value === "number" && Number.isFinite(value))
    {
        return value;
    }

    if (Object.prototype.toString.call(value) === "[object RegExp]")
    {
        return String(value);
    }

    if (Array.isArray(value))
    {
        return value.map((entry, index) => normalizeRuleValue(
            entry,
            `${label}[${index}]`,
        ));
    }

    if (Object.prototype.toString.call(value) !== "[object Object]")
    {
        throw new Error(`${label} contains a non-serializable value`);
    }

    const normalized = {};

    for (const key of Object.keys(value).sort(compareCodeUnits))
    {
        if (["__proto__", "constructor", "prototype"].includes(key))
        {
            throw new Error(`${label} contains a dangerous key`);
        }

        normalized[key] = normalizeRuleValue(value[key], `${label}.${key}`);
    }

    return normalized;
}

function collectRuleManifest(sourceRoot)
{
    const rules = new Map();

    for (const scope of ["utility", "component", "smart"])
    {
        const scopeRoot = path.join(sourceRoot, scope);

        if (!fs.existsSync(scopeRoot))
        {
            continue;
        }

        for (const source of walkRegularFiles(scopeRoot, `${scope} rule tree`))
        {
            if (path.basename(source) !== "rule.js")
            {
                continue;
            }

            const sandbox = Object.create(null);
            sandbox.SF = { RuleLoader: Object.create(null) };
            const context = vm.createContext(sandbox, {
                codeGeneration: { strings: false, wasm: false },
            });
            vm.runInContext(fs.readFileSync(source, "utf8"), context, {
                displayErrors: true,
                filename: source,
                timeout: RULE_SCRIPT_TIME_LIMIT_MS,
            });

            for (const [name, value] of Object.entries(sandbox.SF.RuleLoader))
            {
                const rule = normalizeRuleValue(value, `rule ${name}`);
                const record = typeof rule === "string"
                    ? { name, regex: rule }
                    : { name, ...rule };
                const serialized = JSON.stringify(record);

                if (rules.has(name) && JSON.stringify(rules.get(name)) !== serialized)
                {
                    throw new Error(`conflicting rule definition: ${name}`);
                }

                rules.set(name, record);
            }
        }
    }

    return [...rules.values()].sort((left, right) => compareCodeUnits(
        left.name,
        right.name,
    ));
}

function materializeRuleManifest(plan)
{
    if (!plan.entries.some(entry => entry.target === "core"))
    {
        return [];
    }

    const destination = safeDestination(
        plan.outputRoot,
        "rule/rule.json",
        "rule manifest",
    );
    const payload = `${JSON.stringify(
        collectRuleManifest(assertRegularTree(plan.sourceRoot, "sourceRoot")),
        null,
        2,
    )}\n`;
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, payload);

    return [destination];
}

function materializeCoreUtilityAggregate(plan)
{
    if (!plan.entries.some(entry => entry.target === "core"))
    {
        return [];
    }

    const stagingRoot = safeDestination(
        plan.outputRoot,
        ".compat/utility-full",
        "Core utility aggregate staging root",
    );
    const stagedCss = path.join(stagingRoot, "css/utility.full.css");
    const stagingStat = fs.existsSync(stagingRoot)
        ? fs.lstatSync(stagingRoot)
        : null;
    const stagedCssStat = fs.existsSync(stagedCss)
        ? fs.lstatSync(stagedCss)
        : null;

    if (!stagingStat
        || stagingStat.isSymbolicLink()
        || !stagingStat.isDirectory()
        || !stagedCssStat
        || stagedCssStat.isSymbolicLink()
        || !stagedCssStat.isFile())
    {
        throw new Error("Core utility aggregate CSS was not compiled");
    }

    const destination = safeDestination(
        plan.outputRoot,
        "core/css/utility.full.css",
        "Core utility aggregate",
    );
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(stagedCss, destination);
    fs.rmSync(stagingRoot, { recursive: true });

    const compatibilityRoot = path.dirname(stagingRoot);

    if (fs.existsSync(compatibilityRoot)
        && fs.readdirSync(compatibilityRoot).length === 0)
    {
        fs.rmdirSync(compatibilityRoot);
    }

    return [destination];
}

// The same bytes on every platform. Node's zlib wrote a gzip whose header
// names the operating system (macOS 0x13, Linux 0x03) and whose deflate stream
// differs between builds of zlib (arm64 macOS and x64 Linux): every file it
// compressed was equal once decompressed and different as bytes, so a package
// built on a Mac could not be reproduced in Linux CI (DEV, ui-doc CI,
// 2026-10-16). pako deflates in JavaScript, the same everywhere; the header is
// fixed -- no time, no file name, operating system unknown (255).
function deterministicGzip(bytes)
{
    return Buffer.from(pako.gzip(bytes, { level: 9, header: { os: 255, time: 0 } }));
}

function materializeDeterministicGzip(outputRoot)
{
    if (!fs.existsSync(outputRoot))
    {
        return [];
    }

    const canonicalRoot = assertRegularTree(outputRoot, "outputRoot");
    const written = [];

    for (const source of walkRegularFiles(canonicalRoot, "generated output tree"))
    {
        if (!GZIP_EXTENSIONS.has(path.extname(source).toLowerCase()))
        {
            continue;
        }

        const destination = `${source}.gz`;
        fs.writeFileSync(destination, deterministicGzip(fs.readFileSync(source)));
        written.push(destination);
    }

    return written;
}

// Every sheet declares the cascade layer order before its first rule. The
// order of cascade layers is the order a page first meets their names, so a
// component sheet that came before core.css -- a page printing a first
// paint's sheets in the listed order, where core/css/core.css stands after
// the component/ sheets -- named sf.components first and put it under
// sf.base: core's resets then beat the components (an <ol> took its margin,
// an icon button lost its padding), and sf-pagination's page row measured 88
// px instead of 73 (2026-10-28). The statement is the source's own
// (core/scss/_sf_layer_order.scss); repeated, it changes nothing, so the
// first sheet a page loads sets the order whatever it is.
const LAYER_ORDER_SOURCE = "core/scss/_sf_layer_order.scss";
const LAYER_ORDER_STATEMENT = /@layer\s+sf\.[a-z-]+(?:\s*,\s*sf\.[a-z-]+)+\s*;/u;
const CHARSET = /^@charset\s+"[^"]*";\s*/u;

function layerOrderStatement(sourceRoot)
{
    const source = path.join(sourceRoot, LAYER_ORDER_SOURCE);

    if (!fs.existsSync(source))
    {
        return null;
    }

    const match = fs.readFileSync(source, "utf8").match(LAYER_ORDER_STATEMENT);

    if (!match)
    {
        throw new Error(`${LAYER_ORDER_SOURCE} declares no sf layer order`);
    }

    return normalizeLayerStatement(match[0]);
}

function normalizeLayerStatement(text)
{
    return text.replace(/\s+/gu, " ").replace(/\s*,\s*/gu, ", ").replace(/\s*;$/u, ";");
}

function materializeLayerOrder(plan)
{
    if (!fs.existsSync(plan.outputRoot))
    {
        return [];
    }

    const statement = layerOrderStatement(plan.sourceRoot);

    if (!statement)
    {
        return [];
    }

    const canonicalRoot = assertRegularTree(plan.outputRoot, "outputRoot");
    const written = [];

    for (const file of walkRegularFiles(canonicalRoot, "generated output tree"))
    {
        if (path.extname(file).toLowerCase() !== ".css")
        {
            continue;
        }

        const original = fs.readFileSync(file, "utf8");
        const first = original.search(/@layer\s+sf\./u);

        if (first < 0)
        {
            continue;
        }

        // A sheet that already opens with the order (core.css, minified or
        // not) keeps its bytes.
        const opening = original.slice(first).match(/^@layer[^;{]*[;{]/u)[0];

        if (normalizeLayerStatement(opening) === statement)
        {
            continue;
        }

        const charset = original.match(CHARSET);
        const head = charset ? charset[0] : "";
        fs.writeFileSync(file, `${head}${statement}\n${original.slice(head.length)}`);
        written.push(file);
    }

    return written;
}

function normalizeGeneratedTextWhitespace(outputRoot)
{
    if (!fs.existsSync(outputRoot))
    {
        return [];
    }

    const canonicalRoot = assertRegularTree(outputRoot, "outputRoot");
    const normalized = [];

    for (const source of walkRegularFiles(canonicalRoot, "generated output tree"))
    {
        if (!NORMALIZED_TEXT_EXTENSIONS.has(path.extname(source).toLowerCase()))
        {
            continue;
        }

        const original = fs.readFileSync(source, "utf8");
        const canonical = original.replace(/[ \t]+$/gmu, "");

        if (canonical !== original)
        {
            fs.writeFileSync(source, canonical);
            normalized.push(source);
        }
    }

    return normalized;
}

// Every relative import of a module the distribution ships as source (the
// composition modules under core/js/composition and the assembly modules
// under core/js/assembly) resolves to a file the
// distribution holds. ui-1cb0739a8423 shipped composition modules importing
// ../schema-name.mjs, a file the copy rule did not ship, and every consumer
// that imported them failed with ERR_MODULE_NOT_FOUND (DEV, 2026-10-18).

function assertShippedModuleImports(outputRoot, files)
{
    const unresolved = [];

    for (const file of files)
    {
        if (path.extname(file).toLowerCase() !== ".mjs")
        {
            continue;
        }

        const source = fs.readFileSync(file, "utf8");

        for (const match of source.matchAll(IMPORT_SPECIFIER))
        {
            const specifier = match[1] || match[2];
            const target = path.resolve(path.dirname(file), specifier);

            if (!isWithin(outputRoot, target) || !fs.existsSync(target) || !fs.statSync(target).isFile())
            {
                unresolved.push(`${path.relative(outputRoot, file)} imports ${specifier}`);
            }
        }
    }

    if (unresolved.length)
    {
        throw new Error(`a shipped module imports a file the distribution does not hold: ${unresolved.join("; ")}`);
    }
}

function materializeGeneratedPackaging(plan)
{
    if (!fs.existsSync(plan.outputRoot))
    {
        return {
            compatibilityScripts: [],
            aggregateAssets: [],
            gzip: [],
            layerOrder: [],
            legacyRuntimeCompatibility: [],
            normalizedText: [],
            ruleManifests: [],
            sourceAssets: [],
        };
    }

    const sourceAssets = materializeSourceAssets(plan);
    assertShippedModuleImports(plan.outputRoot, sourceAssets);
    const aggregateAssets = materializeCoreUtilityAggregate(plan);
    const compatibilityScripts = [
        ...materializeEmptyCompatibilityScripts(plan),
        ...materializeUtilityAggregateCompatibility(plan),
    ];
    // Before the legacy compatibility copies, whose bytes are bound by digest.
    const layerOrder = materializeLayerOrder(plan);
    const ruleManifests = materializeRuleManifest(plan);
    const legacyRuntimeCompatibility = materializeLegacyRuntimeCompatibility(plan);
    const normalizedText = normalizeGeneratedTextWhitespace(plan.outputRoot);
    const gzip = materializeDeterministicGzip(plan.outputRoot);
    assertShippedPortKits(plan.outputRoot);
    assertShippedBlockKits(plan);

    return {
        aggregateAssets,
        compatibilityScripts,
        gzip,
        layerOrder,
        legacyRuntimeCompatibility,
        normalizedText,
        ruleManifests,
        sourceAssets,
    };
}

module.exports = {
    assertShippedBlockKits,
    assertShippedModuleImports,
    assertShippedPortKits,
    deterministicGzip,
    materializeDeterministicGzip,
    materializeEmptyCompatibilityScripts,
    materializeGeneratedPackaging,
    materializeLayerOrder,
    normalizeGeneratedTextWhitespace,
    materializeSourceAssets,
    portKitDigest,
};
