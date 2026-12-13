# Changelog

All notable changes to `ui-builder` are documented in this file.

## Unreleased

### Added

- A package's component tags (2026-12-13): a package folder's
  `contracts/component-tags.v1.json` (ui-source's format
  `simai.framework.component-tags` 1, from ui-source group build 32) is checked
  against the built rule file and shipped as a release asset of its own,
  `component-tags.v1.json`, beside `package-<name>.tar`; the archive and the
  output stay `smart/` only, byte for byte as without the file (Larena's
  runtime packer refuses any other entry). The report and the receipt carry a
  `component_tags` block (asset, sha256); `sf-build package` lays it at
  `<out>/component-tags.v1.json`; the release route uploads and checks it. A
  build under a dated alias of the package's name (ui-source
  `packages/<name>.package.json` `alias_of`: `larena` for `pro` until
  2027-01-01) takes the file of the name it aliases. A package without the
  file builds as before.
- A language file's script form ships (2026-11-17, ui-source owner decision
  C282: Russian is a language file). `materializeSourceAssets` copies
  `core/lang/<code>.js` (`LANGUAGE_SCRIPT` in `libs/generatedPackaging.js`)
  beside the JSON parts into `distr/core/lang/`, so a page can include
  `core/lang/ru.js` before core. No other core script under `src/` is shipped
  as a source asset.
- Set release assets (2026-11-08): the set release route lays
  `package-<set>.tar` beside `package-<set>-<12>.tar`, the same bytes (the
  name Larena fetches, as `package-pro.tar` on a Pro release), with
  `package-<set>.tar.sha256`, the receipt and the stamped passport
  (`scripts/package-release-assets.py prepare`, run by
  `publish-package-release.sh` into `<work>/assets`).
  `package-release-assets.py check` (a folder or a published release) refuses
  two archives whose sha256 differ and an archive that is not the receipt's or
  the lock's; `scripts/upload-package-release.sh` creates the release from the
  checked assets and checks them again after downloading them back.
- A package's shared core (2026-11-08, `libs/packageCore.js`): a package
  declares a helper folder as its core in `package.json`
  (`simai.core: {folder, abi}`); the package build builds it once as
  `smart/<folder>/js/<folder>.js`, which registers its modules with the
  page's runtime (`SF.runtimeModule.register`, ui-source core.runtime
  1.38.0), turns every component's import from the folder into
  `SF.runtimeModule("<package>/<module>", <abi>)`, writes the core's tagless
  rule `cl-<folder>` into `smart/rule.js` and refuses a component that takes
  the core without relating to that rule. The runner takes `--core
  <folder>:<abi>`; the report and the receipt carry a `core` block. A pinned
  ui-source without package modules is refused.
- The element layer joins the shared Smart runtime (2026-10-28, stand 25):
  `libs/sharedRuntime.js` `CORE_MODULES` adds `element-manifest`, `aliases`,
  `alias-table`, `host-port`, `deprecations`, `page-actions`, `layer-stack`,
  `open-surface-mark` and `instance-path`, so a Smart or package bundle asks
  the page's runtime for them instead of carrying a copy (26 KB minified per
  bundle; the 66 Smart bundles of pair ui-1349891b9c72 go from 1075 to 580 KB
  gzip). An id is made external only when the source's own
  `core/js/runtime.js` hands it out, so a package built over an older pinned
  release keeps its copy rather than ask that release for a module it lacks.
- Runtime ABI: a source with `core/contracts/shared-runtime.v1.json` builds
  bundles that ask `SF.runtimeModule(id, abi)`; the page's runtime refuses
  another ABI, loudly, and the refusal reaches a bundle that waited for the
  runtime script.
- A Smart or package bundle embeds only the keys of its `component.json` the
  runtime reads (`libs/componentManifestEmbed.js`): the source's
  `core/contracts/shared-runtime.v1.json` `component_manifest_keys` (`id`,
  `tag`, `version`, `kind`, `settings`, `values`, `events`, `actions`,
  `form`, `presentation`, `host-states`, `port`, `layer`, `implements`,
  `traits`, `words`, `css-variables`). x-registry, x-rule, x-decisions,
  relations, aliases and examples stay in the source. A source without the
  list embeds the whole file, as before.
- Inside the kept keys a bundle also drops what only the docs and the tools
  read (2026-10-28): the source's `component_manifest_drop` in the same
  contract (`$comment`, `description`, `examples`, `summary`, `x-detail`,
  `x-markup`, `x-note`, `x-outcomes`, `x-returns`, `x-shape`, `x-summary`
  at ui-source core.runtime 1.3.1). A key named there is dropped at least
  two levels under a kept key -- `settings.<name>.summary`,
  `events.<verb>.carries.<field>.summary` -- never as a name itself (the
  setting `settings.description` stays). Over the 59 Smart manifests of
  standard 1.4 phase A the embedded manifests go from 180.0 to 98.2 KB
  minified (60.7 to 28.6 KB gzip, each gzipped alone). A source without the
  list keeps the kept keys whole.
- The smart and package builds write `<diagnostics>.runtime.json`
  (`simai.framework.shared-runtime-usage` v1: the ABI and, per runtime
  module, the names the bundles import); `verify-package-reproducibility`
  carries it into the report as `runtime`, and the package receipt records it
  as `framework.runtime` and, with `--ui`, checks it against the release's
  shared-runtime contract (`framework.runtime_check`): another ABI, a missing
  module or name, or no reported usage against a release with the contract
  refuse the receipt.
- `SF_BUILD_MODULE_STATS=1` makes the core, smart and package builds write
  `<diagnostics>.modules.json`: which modules each bundle carries (diagnostic
  only).
- Usage records and reconcile (standard `simai.linkage` 1.0.0, requirements
  11-16): `schemas/simai.framework.unit-usage.v1.schema.json` (a consumer's
  sources, releases and places with unit id, version and content hash),
  `schemas/simai.framework.unit-reconcile-report.v1.schema.json`, and
  `scripts/reconcile.mjs` (bin `sf-reconcile`, Node.js only): `reconcile`
  compares a record with one or more inventories (path, URL, or a release id
  under `--releases`) and gives every unit of every place `current`,
  `update-available`, `former-name`, `action-needed` or `missing`, with the
  foundations it reaches through the inventory's dependencies (`via`), former
  ids and their dates and quoted instructions from the change journal; `record`
  starts a record from an inventory. `yarn test:linkage`.
- Every Framework release publishes its unit inventory and change report
  (`ui/contracts/releases/ui-<12>.inventory.json`, `.changes.json`).
- The npm package the builder packs names its author: `author` is
  `Rim Zabarov`, the author and sole rightholder of the products (owner
  decision, 2026-10-23). The package carried no author before.
- The product package receipt records the package's licence: `licence.ref`,
  the `license` of the package folder's `package.json` at the built revision
  (an SPDX id, a `LicenseRef-...` or an SPDX expression). A package that
  declares no licence gets no receipt. The archive is unchanged; the receipt
  stays `simai.framework.product-package-receipt` v1 (an additive field).
- Theme packages (`package.kind: "theme"`, `libs/themePackage.js`): a folder
  with `framework.lock.json` and `theme.json` (a colour, or a hue and a chroma)
  is built with ui-source's own theme calculation at the pinned revision, twice
  and compared, and laid as `theme/theme.css` (the 128 `--sf-<palette>-<tone>`
  primitives), `theme/theme.json` and `theme-receipt.json`.
- `sf-build` (`bin/sf-build.js`) and its Node API (`libs/api.js`): one entry
  point for building the Framework (`framework`) and component packages
  (`package`), the two-wave check alone (`verify package|framework`) and the
  package receipt (`receipt`); a configurable output path (`--out`, laid
  atomically and re-hashed against the report and the receipt), a committed
  configuration file (`sf-build.config.json`, schema
  `schemas/sf-build.config.v1.schema.json`, with a `package.kind` field of
  which `components` is built), a JSON result on stdout (`--json`,
  `simai.sf-build.result.v1`) and stable exit codes. It wraps the existing
  scripts unchanged; the Framework release route is not affected
  (`docs/developer/architecture-sf-build.md`).
- Product component packages (`docs/developer/product-packages.md`): a
  product keeps its own Smart components in a folder of its own repository
  (`framework.lock.json`, `src/smart/<folder>/`, `tests/`), possibly a
  subdirectory of a larger one; `verify-package-reproducibility.cjs --package
  <name>` builds it over the pinned ui-source revision in two byte-identical
  waves (`run-package-product-build.cjs`), with a package rule file
  `SF.RuleLoader.registerPackage('<name>', {rules})`;
  `write-package-receipt.py` writes `package-receipt.json`
  (`simai.framework.product-package-receipt` v1) and a deterministic tar of the
  output, resolves the free release built from the pinned revision and checks
  the rules against it and against the package reference for that name.

- SIMAI Framework Pro as a product: `run-pro-product-build.cjs` builds the four
  Pro Smart components from an overlay (ui-source at the revision
  ui-source-pro pins, with ui-source-pro laid over it) and writes the package
  rule file `smart/rule.js`; `verify-pro-reproducibility.cjs` requires two
  byte-identical waves; `publish-pro-release.sh` and `bind-pro-release.py`
  publish a release into `ui-pro` with its owner manifest and a release lock
  `pro-<12>` that requires the free release (`ui-<12>`) and the ui-source
  revision it was built against (`docs/developer/pro-release.md`).
- The Framework binder drops, from both Smart owner manifests, the components a
  package provides (`ui/contracts/packages`), in the release that stops shipping
  them.

- A deterministic HarfBuzz WASM icon-subset library and CLI with a
  content-addressed WOFF2, CSS and `sf.icon_subset.v1` manifest contract.
- A compatibility adapter that lets `icons.simai.io` retain its `/ms/css` API
  while using the same generator as production builds.
- GitHub repository baseline, Node.js and Yarn runtime contract, and GitHub
  Actions workflows.
- Repository, RTL/PostCSS, and two-wave product reproducibility checks.
- Developer documentation for setup, architecture, product runners, migration
  provenance, and dependency policy.
- Explicit modern `build:*` commands while preserving legacy aliases.
- An English-first contribution and documentation policy for international
  maintainers.

### Deprecated

- SIMAI Framework Pro is superseded by product component packages. Its scripts
  are unchanged and keep building `ui-source-pro` into `ui-pro` until the move;
  `libs/proProduct.js` is now the generic package build with the name `pro`.

### Changed

- Layered sheets carry no copies their browsers never apply (2026-11-19,
  sheet weight; Docara reported component sheets doubled between
  ui-141822273efe and ui-dc9fc39aeb26). Every component rule stands in
  `@layer`, which only Chrome 99, Safari 15.4 and Firefox 97 and later read.
  `libs/postcssPolicy.js` turns off preset-env's `is-pseudo-class`: it wrote
  one rule per member of each `:is()` list (the product of the lists in a
  compound, padded with `:not(.does-not-exist)`), and the direction copies
  then tripled each, so a source `:is()` of three members grew a rule by up to
  nine. `libs/postcssLateLogicalFallbacks.js` writes no IE copy
  (`_:-ms-input-placeholder, ...`) and no `@supports not (<logical>)` copy for
  a layered rule (float and clear `inline-*`, Chrome 118, keep theirs), and
  drops a layered declaration written again below with `var()` (that one
  always wins where custom properties exist). Unlayered rules keep every
  legacy copy. On ui-source integration/pair-next-16 0224027ea all built CSS
  went from 39.8 MB to 21.6 MB (`menu.min.css` 566530 -> 123983,
  `buttons.min.css` 535598 -> 114938, `core.css` 502285 -> 412272); every
  other file is byte-identical, and the computed style of every element of
  the Smart examples and smoke pages is unchanged (1440/390, light/dark).

- Migrated the independently accepted `sf5.webpack@d4d151c` builder to
  `simai/ui-builder` without rewriting the target repository history.
- Repaired `full.build.js` to use the existing Core, Component, and Utility
  configurations instead of missing legacy configuration modules.
- Removed direct dependencies that duplicated Node.js built-ins or were unused
  by the builder source; accepted output-producing versions remain frozen by
  the original lockfile.
- Reworked all public repository documentation in English and added clear
  onboarding paths for maintainers and build integrators.

### Fixed

- `sf-build package` (and `sf-build receipt --out`) lays a component set
  (2026-11-26): the output now carries the set's passport `set.json` beside
  `smart/`, as the build and the receipt do. It laid `smart/` alone and then
  compared it with the receipt's manifest, which lists `set.json`, so every
  set failed with `OUTPUT_MISMATCH`. The check is unchanged and also refuses
  anything laid beyond the product, its receipt and its archive; a package
  without a passport lays exactly as before.
- A set's receipt accepts a relation to a rule of a set its passport requires
  (2026-11-08, `scripts/write-package-receipt.py`). With `--registry`, the
  rules of each `requires_sets` entry are `cl-` and the element without `sf-`
  for every name the shared registry gives that set's owner; the page declares
  the required set itself (`data-sf-sets`). Before, chat's `cl-chat-message`
  relation to view's `cl-view-properties` was refused as neither a package
  rule nor a rule of the free release. A relation to a set the passport does
  not require, or one checked without a registry, is still refused.
- Every host port's conformance kit ships whole. The source asset rule copied
  the kit's cases and manifest (`.json`) but not `kit/README.md`, so no
  consumer could recompute a shipped kit digest (`conformance.sha256`, the
  sha256 over the sorted `<path> <sha256>` lines of every kit file). Every file
  of a kit directory now ships whatever its extension; the build fails when a
  source kit does not give its pinned digest or the shipped kit, read without
  the `.gz` files the build adds, does not
  (`docs/developer/architecture.md`; test in
  `tests/reproducibility/generated-packaging.test.js`).
- Every built sheet declares the `sf.*` cascade layer order before its first
  rule. Layer order is the order a page first meets the names, and only
  `core.css` declared it: a page that loaded a component sheet first (a first
  paint's `static/sheets.json` printed in its listed order, where
  `core/css/core.css` stands after the `component/` sheets) put
  `sf.components` under `sf.base`, so core's resets beat the components --
  sf-pagination's page row measured 88 px instead of 73 at size 1 and 80
  instead of 65 at 1/2. The statement is read from the source
  (`core/scss/_sf_layer_order.scss`); a sheet that already opens with it is
  left as built (`docs/developer/architecture.md`; tests in
  `tests/reproducibility/generated-packaging.test.js`).

- `sf-icons build` no longer emits a variable font whose axes do nothing
  (#1). A large instanced Material Symbols subset lost its `gvar` table while
  `fvar` still declared the axes, and the ligature check passed. The emitted
  font is now refused when `fvar` has no `gvar`, when a declared axis changes
  no icon outline, or when it draws more icons than were requested.
- Icon subsets keep only the requested icons. Subsetting by the letters of the
  names kept every ligature they spell (78 names drew 3,465 icons in a
  297,916-byte font); the source is now subset by the requested glyph ids, and
  the same 78 names give a 70,140-byte font that draws 78 icons and keeps
  `gvar`. The generator id is now `@simai/ui-builder/hb-subset@0.10.3`, and the
  CLI reports `drawn_icons`.
- Standardized the brand spelling as `SIMAI` across documentation, package
  metadata, automated checks, and GitHub repository metadata.
- Stable module and chunk identifiers now normalize both lexical and real
  filesystem roots, including the macOS `/tmp` to `/private/tmp` alias.
- Digest-bound compatibility materialization now retains removed Component and
  Smart URL surfaces in addition to legacy Core runtime chunks.
- Compatibility retention now covers the complete generated Core, Component,
  and Smart namespaces while preserving path, digest, and collision gates.
- Stable module collision errors now include the colliding canonical module
  identifier.
- Legacy `plugin` and missing `modal` commands now have explicit compatibility
  behavior instead of failing through missing configuration files.
