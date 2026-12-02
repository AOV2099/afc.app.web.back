import { ALLOWED_MEMBERSHIP_ROLES, DEFAULT_ORG_ID } from "../config/appConfig.js";
import { escapeLikePattern } from "../utils/requestParams.js";
import {
  AdminUserCareerScopeError,
  buildAdminCareerFilter,
  isGlobalCareerAdmin,
  normalizeCareerId,
  normalizeStudySystem,
  resolveAdminUserListCareerFilter,
} from "./adminUserCareerScope.js";

const INVALID_STUDY_SYSTEM_MESSAGE = "Sistema inválido. Usa esc (escolarizado) o sua (abierta y a distancia).";

function reportError(statusCode, code, message) {
  throw new AdminUserCareerScopeError(statusCode, code, message);
}

export function buildAdminUserHoursReportQuery(auth, rawFilters = {}) {
  const params = [DEFAULT_ORG_ID];
  const filters = ["m.role::text = 'student'"];

  if (isGlobalCareerAdmin(auth)) {
    const careerFilter = resolveAdminUserListCareerFilter(
      auth,
      rawFilters.career_id,
      params.length + 1,
      "u.career_id",
    );
    if (careerFilter.clause) filters.push(careerFilter.clause);
    params.push(...careerFilter.params);
  } else {
    const careerId = normalizeCareerId(auth?.careerId);
    if (auth?.role !== "admin" || careerId === null) {
      reportError(403, "career_required", "El administrador debe tener una carrera válida asignada.");
    }

    const requestedText = String(rawFilters.career_id ?? "").trim().toLowerCase();
    if (requestedText && requestedText !== "all") {
      if (requestedText === "none") {
        reportError(403, "career_scope_mismatch", "Solo puedes descargar estudiantes de tu propia carrera.");
      }
      const requestedCareerId = normalizeCareerId(requestedText);
      if (requestedCareerId === null) {
        reportError(400, "invalid_career_id", "career_id inválido.");
      }
      if (requestedCareerId !== careerId) {
        reportError(403, "career_scope_mismatch", "Solo puedes descargar estudiantes de tu propia carrera.");
      }
    }

    const careerFilter = buildAdminCareerFilter(auth, params.length + 1, "u.career_id");
    if (careerFilter.clause) filters.push(careerFilter.clause);
    params.push(...careerFilter.params);
  }

  const studySystem = normalizeStudySystem(rawFilters.study_system);
  if (studySystem === undefined) {
    reportError(400, "invalid_study_system", INVALID_STUDY_SYSTEM_MESSAGE);
  }
  if (studySystem) {
    params.push(studySystem);
    filters.push(`m.study_system = $${params.length}`);
  }

  const role = rawFilters.role ? String(rawFilters.role).trim() : "";
  if (role && !ALLOWED_MEMBERSHIP_ROLES.has(role)) {
    reportError(400, "invalid_role", "Rol inválido.");
  }
  if (role) {
    params.push(role);
    filters.push(`m.role::text = $${params.length}`);
  }

  const status = rawFilters.status ? String(rawFilters.status).trim() : "";
  if (status) {
    params.push(status);
    filters.push(`u.status = $${params.length}`);
  }

  const search = String(rawFilters.q || "").trim().slice(0, 200);
  if (search) {
    params.push(`%${escapeLikePattern(search)}%`);
    const index = params.length;
    filters.push(
      `(u.email ILIKE $${index} OR u.first_name ILIKE $${index} OR u.last_name ILIKE $${index} OR COALESCE(u.student_id, '') ILIKE $${index} OR COALESCE(c.name, '') ILIKE $${index})`,
    );
  }

  return {
    params,
    sql: `SELECT
       u.student_id AS account,
       CONCAT_WS(' ', u.first_name, u.last_name) AS name,
       u.email,
       COALESCE(c.name, '') AS career,
       m.study_system,
       hl.hours_delta::numeric(10,2) AS hours,
       COALESCE(ledger_category.name, event_category.name, '') AS category,
       CASE
         WHEN NULLIF(BTRIM(hl.note), '') IS NOT NULL THEN hl.note
         WHEN hl.reason = 'checkin' THEN COALESCE(e.title, 'Asistencia a evento')
         WHEN hl.reason = 'adjustment' THEN 'Ajuste manual de horas'
         WHEN hl.reason = 'override' THEN 'Ajuste administrativo de horas'
         ELSE COALESCE(hl.reason::text, '')
       END AS hours_reason,
       hl.created_at AS added_at
     FROM users u
     JOIN memberships m
       ON m.user_id = u.id
      AND m.org_id = $1
     LEFT JOIN careers c ON c.id = u.career_id
     LEFT JOIN hours_ledger hl ON hl.user_id = u.id
     LEFT JOIN events e ON e.id = hl.event_id
     LEFT JOIN event_categories ledger_category ON ledger_category.key = hl.category
     LEFT JOIN event_categories event_category ON event_category.key = e.category
     WHERE ${filters.join(" AND ")}
     ORDER BY u.student_id ASC, hl.created_at DESC NULLS LAST, hl.id DESC`,
  };
}
