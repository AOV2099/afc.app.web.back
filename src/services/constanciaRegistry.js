import crypto from "node:crypto";

// Base32 de Crockford: sin I, L, O ni U para evitar confusiones al teclear el folio.
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_GROUPS = 3;
const CODE_GROUP_LENGTH = 4;
const MAX_CODE_ATTEMPTS = 5;

export const CONSTANCIA_CODE_PATTERN = /^AFC-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

export function normalizeConstanciaCode(value) {
  const code = String(value ?? "").trim().toUpperCase();
  return CONSTANCIA_CODE_PATTERN.test(code) ? code : null;
}

export async function findConstanciaByCode(executor, code) {
  const { rows } = await executor.query(
    `SELECT ac.user_id, ac.code, ac.issued_at, ac.last_requested_at, u.career_id
     FROM afc_constancias ac
     JOIN users u ON u.id = ac.user_id
     WHERE ac.code = $1`,
    [code],
  );
  return rows[0] || null;
}

export function generateConstanciaCode(randomInt = crypto.randomInt) {
  const groups = [];
  for (let g = 0; g < CODE_GROUPS; g += 1) {
    let group = "";
    for (let i = 0; i < CODE_GROUP_LENGTH; i += 1) {
      group += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    }
    groups.push(group);
  }
  return `AFC-${groups.join("-")}`;
}

/**
 * Devuelve el folio del alumno; lo crea en la primera solicitud y en las siguientes
 * solo actualiza last_requested_at.
 */
export async function registerConstancia(executor, userId, studentId, generateCode = generateConstanciaCode) {
  for (let attempt = 1; attempt <= MAX_CODE_ATTEMPTS; attempt += 1) {
    try {
      const { rows } = await executor.query(
        `INSERT INTO afc_constancias (user_id, student_id, code)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id) DO UPDATE
           SET last_requested_at = now(),
               student_id = EXCLUDED.student_id
         RETURNING code, issued_at, last_requested_at`,
        [userId, studentId, generateCode()],
      );
      return rows[0];
    } catch (err) {
      const codeCollision = err?.code === "23505" && String(err?.constraint || "").includes("code");
      if (!codeCollision || attempt === MAX_CODE_ATTEMPTS) throw err;
    }
  }
  return null;
}
