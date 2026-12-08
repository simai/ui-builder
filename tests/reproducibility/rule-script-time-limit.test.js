"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { RULE_SCRIPT_TIME_LIMIT_MS } = require("../../libs/ruleScriptLimit");

const libs = path.join(__dirname, "..", "..", "libs");

test("a rule file has seconds, not 100 ms, before packaging gives it up", () => {
    assert.ok(RULE_SCRIPT_TIME_LIMIT_MS >= 5000, "a loaded machine must not trip the guard");
    assert.ok(RULE_SCRIPT_TIME_LIMIT_MS <= 30000, "a rule file that never returns must still stop the build");
});

test("both packagers run rule files under the shared limit", () => {
    for (const name of ["packageProduct.js", "generatedPackaging.js"]) {
        const source = fs.readFileSync(path.join(libs, name), "utf8");
        const limits = source.match(/timeout:\s*[^,\n]+/gu) || [];

        assert.deepEqual(limits, ["timeout: RULE_SCRIPT_TIME_LIMIT_MS"], name);
    }
});
