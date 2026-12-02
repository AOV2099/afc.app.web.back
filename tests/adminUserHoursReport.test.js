import assert from "node:assert/strict";
import test from "node:test";

import { buildAdminUserHoursReportQuery } from "../src/services/adminUserHoursReport.js";

const globalAdmin = { role: "admin", careerId: 1 };
const careerAdmin = { role: "admin", careerId: 14 };

test("global report includes all student ledger rows and applies selected filters", () => {
  const { sql, params } = buildAdminUserHoursReportQuery(globalAdmin, {
    q: "Ana_%",
    role: "student",
    status: "active",
    study_system: "esc",
    career_id: "8",
  });

  assert.deepEqual(params, [1, 8, "esc", "student", "active", "%Ana\\_\\%%"]);
  assert.match(sql, /m\.role::text = 'student'/u);
  assert.match(sql, /u\.career_id = \$2/u);
  assert.match(sql, /m\.study_system = \$3/u);
  assert.match(sql, /m\.role::text = \$4/u);
  assert.match(sql, /u\.status = \$5/u);
  assert.match(sql, /u\.email ILIKE \$6/u);
  assert.match(sql, /LEFT JOIN hours_ledger hl ON hl\.user_id = u\.id/u);
  assert.match(sql, /ledger_category\.name, event_category\.name/u);
  assert.match(sql, /hl\.created_at AS added_at/u);
});

test("career admin report always uses own career, including SUA modality, and cannot widen scope", () => {
  const { sql, params } = buildAdminUserHoursReportQuery(careerAdmin, {
    career_id: "14",
    study_system: "sua",
  });

  assert.deepEqual(params, [1, 14, "sua"]);
  assert.match(sql, /u\.career_id = \$2/u);
  assert.match(sql, /m\.study_system = \$3/u);
  assert.doesNotMatch(sql, /m\.study_system IS DISTINCT FROM/u);
  assert.throws(
    () => buildAdminUserHoursReportQuery(careerAdmin, { career_id: "15" }),
    { statusCode: 403, code: "career_scope_mismatch" },
  );
});

test("global report supports the unassigned-career filter and validates filters", () => {
  const unassigned = buildAdminUserHoursReportQuery(globalAdmin, { career_id: "none" });
  assert.deepEqual(unassigned.params, [1]);
  assert.match(unassigned.sql, /u\.career_id IS NULL/u);

  assert.throws(
    () => buildAdminUserHoursReportQuery(globalAdmin, { study_system: "hybrid" }),
    { statusCode: 400, code: "invalid_study_system" },
  );
});
