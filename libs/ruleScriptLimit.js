"use strict";

/**
 * How long one rule.js may run in its sandbox while a product is packaged.
 * The limit is a guard against a rule file that never returns, not a budget:
 * a rule file writes one plain object and takes well under a millisecond of
 * its own. It is wall-clock time, so on a loaded machine the old 100 ms was
 * tripped by the scheduler alone ("Script execution timed out after 100ms" in
 * the packaging phase, four Core builds on 2026-12-08 at load 60 to 145).
 */
const RULE_SCRIPT_TIME_LIMIT_MS = 5000;

module.exports = { RULE_SCRIPT_TIME_LIMIT_MS };
