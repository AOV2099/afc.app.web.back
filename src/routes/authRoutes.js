import { Router } from "express";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import { CodeChallengeMethod, OAuth2Client } from "google-auth-library";

import { getRedisClient } from "../redisClient.js";
import { query, withTransaction } from "../postgresClient.js";
import {
  COOKIE_DOMAIN,
  COOKIE_SAMESITE,
  COOKIE_SECURE,
  DEFAULT_ORG_ID,
  GOOGLE_CALLBACK_URL,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_OAUTH_STATE_COOKIE_NAME,
  GOOGLE_OAUTH_STATE_TTL_SECONDS,
  GOOGLE_OAUTH_REDIRECT_URI,
  PUBLIC_URL,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  ROLES,
} from "../config/appConfig.js";
import { requireAuth } from "../middleware/auth.js";
import {
  canImportStudents,
  getAssignableUserRoles,
  isGlobalCareerAdmin,
  isSuaDivisionCareer,
  maxHoursPerUpload,
  PASSWORD_MANAGED_ROLES,
} from "../services/adminUserCareerScope.js";
import { createOAuthRateLimit } from "../middleware/oauthRateLimit.js";
import { safeUserPayload, sessionKey } from "../utils/session.js";
import {
  authenticateGoogleIdentity,
  GoogleIdentityError,
  normalizeGooglePictureUrl,
} from "../services/googleIdentityService.js";
import {
  createGoogleOAuthState,
  consumeGoogleOAuthState,
  statesMatch,
} from "../services/googleOAuthState.js";
import {
  PublicUrlConfigError,
  resolveOAuthPublicConfig,
  roleHomePath,
  validatePublicProxyRequest,
} from "../services/publicUrl.js";

const router = Router();
// En la FES muchos alumnos salen a internet con la misma IP: los límites por IP son amplios
// y la protección contra adivinar contraseñas se hace por cuenta.
const limitDirectGoogleLogin = createOAuthRateLimit({
  limit: 300,
  windowMs: 60_000,
  scope: "google-direct",
});
const limitGoogleStart = createOAuthRateLimit({
  limit: 300,
  windowMs: 60_000,
  scope: "google-start",
});
const LOGIN_RATE_LIMIT_MESSAGE =
  "Demasiados intentos de inicio de sesión. Espera un minuto e intenta nuevamente.";
const limitPasswordLoginPerIp = createOAuthRateLimit({
  limit: 300,
  windowMs: 60_000,
  scope: "password-login-ip",
  code: "login_rate_limited",
  message: LOGIN_RATE_LIMIT_MESSAGE,
});
const limitPasswordLoginPerAccount = createOAuthRateLimit({
  limit: 10,
  windowMs: 60_000,
  scope: "password-login-account",
  code: "login_rate_limited",
  message: LOGIN_RATE_LIMIT_MESSAGE,
  key: (req) => requestString(req.body?.email ?? req.body?.correo).trim().toLowerCase().slice(0, 254),
});
const limitRegister = createOAuthRateLimit({
  limit: 30,
  windowMs: 60_000,
  scope: "register",
  code: "register_rate_limited",
  message: "Demasiados registros desde esta conexión. Espera un minuto e intenta nuevamente.",
});

const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/u;
const MAX_PASSWORD_LENGTH = 72;
const MAX_NAME_LENGTH = 100;
const ADMIN_CAREER_ID = 1;
// Hash válido de una contraseña aleatoria: iguala el tiempo de respuesta cuando el usuario no existe.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomUUID(), 12);

function requestString(value) {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function parseStrictBoolean(value) {
  if (typeof value === "boolean") return value;
  return ["true", "1", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

function shouldUseSecureCookie(req) {
  return COOKIE_SECURE || Boolean(req.secure);
}

function setSessionCookie(req, res, sessionId) {
  res.cookie(SESSION_COOKIE_NAME, sessionId, {
    httpOnly: true,
    secure: shouldUseSecureCookie(req),
    sameSite: COOKIE_SAMESITE,
    domain: COOKIE_DOMAIN,
    maxAge: SESSION_TTL_SECONDS * 1000,
    path: "/",
  });
}

export function buildAuthenticatedSession(userRow) {
  const rawCareerId = userRow?.career_id;
  const careerId = rawCareerId === null || rawCareerId === undefined
    ? null
    : Number(rawCareerId);

  return {
    userId: userRow.id,
    role: userRow.role,
    careerId: Number.isInteger(careerId) ? careerId : null,
    picture: normalizeGooglePictureUrl(userRow?.picture),
    createdAt: Date.now(),
  };
}

function authenticatedUserPayload(userRow, picture = null) {
  return {
    ...safeUserPayload(userRow),
    picture: normalizeGooglePictureUrl(picture),
  };
}

export async function createAuthenticatedSession(redis, userRow) {
  const sessionId = crypto.randomUUID();
  const session = buildAuthenticatedSession(userRow);

  await redis.set(sessionKey(sessionId), JSON.stringify(session), {
    EX: SESSION_TTL_SECONDS,
  });

  return sessionId;
}

function clearOAuthStateCookie(res) {
  res.clearCookie(GOOGLE_OAUTH_STATE_COOKIE_NAME, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    domain: COOKIE_DOMAIN,
    path: "/",
  });
}

function redirectOAuthError(res, publicOrigin, errorCode) {
  const loginUrl = new URL("/login", publicOrigin);
  loginUrl.searchParams.set("oauth_error", errorCode);
  return res.redirect(302, loginUrl.toString());
}

export function safeOAuthErrorCode(error) {
  if (String(error?.response?.data?.error || "") === "redirect_uri_mismatch") {
    return "redirect_uri_mismatch";
  }
  if (error instanceof GoogleIdentityError) {
    if (error.code === "user_disabled") return "user_disabled";
    if (error.code === "google_email_domain_forbidden") return "domain_forbidden";
    if (error.code === "oauth_account_conflict") return "account_conflict";
    if (error.code === "google_user_not_provisioned") return "not_provisioned";
    if (error.code === "google_user_not_authorized") return "not_authorized";
  }
  return "google_error";
}

router.post("/api/login", limitPasswordLoginPerIp, limitPasswordLoginPerAccount, async (req, res) => {
  const emailRaw = req.body?.email ?? req.body?.correo;
  const passwordRaw =
    req.body?.password ?? req.body?.contrasena ?? req.body?.contraseña;

  const email = requestString(emailRaw).trim().toLowerCase();
  const password = requestString(passwordRaw).trim();

  if (!email || !password) {
    return res.status(400).json({
      ok: false,
      message: "Faltan datos requeridos: email/correo y password.",
    });
  }
  if (email.length > 254 || password.length > MAX_PASSWORD_LENGTH) {
    return res.status(401).json({ ok: false, message: "Credenciales inválidas." });
  }

  try {
    const redis = getRedisClient();
    if (!redis) {
      return res.status(503).json({ ok: false, message: "Redis no está listo." });
    }

    const result = await query(
      `SELECT
         u.id,
         u.email,
         u.password_hash,
         u.first_name,
         u.last_name,
         u.student_id,
         u.career_id,
         u.status,
         u.email_verified_at,
         c.name AS career_name,
         c.faculty AS career_faculty,
         m.role::text AS role
       FROM users u
       LEFT JOIN careers c ON c.id = u.career_id
       JOIN memberships m
         ON m.user_id = u.id
        AND m.org_id = $2
       WHERE u.email = $1
       LIMIT 1`,
      [email, DEFAULT_ORG_ID],
    );

    const userRow = result.rows?.[0];
    // Misma respuesta y mismo costo de bcrypt exista o no la cuenta (evita enumerar correos).
    const passwordOk = await bcrypt.compare(password, userRow?.password_hash || DUMMY_PASSWORD_HASH);
    if (!userRow || !passwordOk) {
      return res.status(401).json({ ok: false, message: "Credenciales inválidas." });
    }

    if (userRow.status !== "active") {
      return res.status(403).json({
        ok: false,
        message:
          "El usuario se encuentra deshabilitado. Por favor consulta a un administrador.",
      });
    }

    const sessionId = await createAuthenticatedSession(redis, userRow);
    setSessionCookie(req, res, sessionId);

    return res.status(200).json({
      ok: true,
      message: "Login correcto.",
      user: authenticatedUserPayload(userRow),
      role: userRow.role,
    });
  } catch (err) {
    console.error("Error en /api/login:", err.message);
    return res.status(500).json({ ok: false, message: "No se pudo iniciar sesión." });
  }
});

router.post("/api/auth/google", limitDirectGoogleLogin, async (req, res) => {
  const code = String(req.body?.code || "").trim();

  if (!code) {
    return res.status(400).json({
      ok: false,
      message: "Google no devolvió un código de autorización válido.",
    });
  }

  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_OAUTH_REDIRECT_URI) {
    return res.status(503).json({
      ok: false,
      message: "El inicio con Google aún no está configurado en el servidor.",
    });
  }

  try {
    const redis = getRedisClient();
    if (!redis) {
      return res.status(503).json({ ok: false, message: "Redis no está listo." });
    }

    const oauthClient = new OAuth2Client(
      GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET,
      GOOGLE_OAUTH_REDIRECT_URI,
    );
    const { tokens } = await oauthClient.getToken({
      code,
      redirect_uri: GOOGLE_OAUTH_REDIRECT_URI,
    });

    if (!tokens.id_token) {
      return res.status(401).json({
        ok: false,
        message: "Google no pudo verificar la identidad de la cuenta.",
      });
    }

    const ticket = await oauthClient.verifyIdToken({
      idToken: tokens.id_token,
      audience: GOOGLE_CLIENT_ID,
    });
    const user = await authenticateGoogleIdentity(ticket.getPayload());
    const sessionId = await createAuthenticatedSession(redis, user);
    setSessionCookie(req, res, sessionId);

    return res.status(200).json({
      ok: true,
      message: "Login con Google correcto.",
      user: authenticatedUserPayload(user, user.picture),
      role: user.role,
    });
  } catch (err) {
    if (err instanceof GoogleIdentityError) {
      return res.status(err.status).json({
        ok: false,
        code: err.code,
        message: err.message,
      });
    }

    console.error("Error en /api/auth/google:", err?.code || err?.name || "google_error");
    return res.status(401).json({
      ok: false,
      message: "No se pudo validar el acceso con Google. Intenta nuevamente.",
    });
  }
});

router.get("/auth/google", limitGoogleStart, async (req, res) => {
  try {
    const config = resolveOAuthPublicConfig({
      publicUrl: PUBLIC_URL,
      googleCallbackUrl: GOOGLE_CALLBACK_URL,
    });
    validatePublicProxyRequest(req, config);

    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
      return res.status(503).json({
        ok: false,
        code: "google_not_configured",
        message: "El inicio con Google aún no está configurado en el servidor.",
      });
    }

    const redis = getRedisClient();
    if (!redis) {
      return res.status(503).json({ ok: false, message: "Redis no está listo." });
    }

    const oauthClient = new OAuth2Client(
      GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET,
      config.callbackUrl,
    );
    const { state, codeChallenge } = await createGoogleOAuthState({
      redis,
      oauthClient,
      ttlSeconds: GOOGLE_OAUTH_STATE_TTL_SECONDS,
    });

    res.cookie(GOOGLE_OAUTH_STATE_COOKIE_NAME, state, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      domain: COOKIE_DOMAIN,
      maxAge: GOOGLE_OAUTH_STATE_TTL_SECONDS * 1000,
      path: "/",
    });
    res.set("Cache-Control", "no-store");

    const authorizationUrl = oauthClient.generateAuthUrl({
      access_type: "online",
      prompt: "select_account",
      scope: ["openid", "email", "profile"],
      include_granted_scopes: true,
      state,
      redirect_uri: config.callbackUrl,
      code_challenge: codeChallenge,
      code_challenge_method: CodeChallengeMethod.S256,
    });

    console.info("Google OAuth iniciado", { host: config.publicHostname });
    return res.redirect(302, authorizationUrl);
  } catch (err) {
    const status = err instanceof PublicUrlConfigError ? 503 : 500;
    console.error("Error en /auth/google:", err?.code || err?.name || "oauth_start_error");
    return res.status(status).json({
      ok: false,
      code: err?.code || "oauth_start_error",
      message:
        err instanceof PublicUrlConfigError
          ? err.message
          : "No se pudo iniciar el acceso con Google.",
    });
  }
});

router.get("/auth/google/callback", async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");

  let config;
  try {
    config = resolveOAuthPublicConfig({
      publicUrl: PUBLIC_URL,
      googleCallbackUrl: GOOGLE_CALLBACK_URL,
    });
    validatePublicProxyRequest(req, config);
  } catch (err) {
    clearOAuthStateCookie(res);
    console.error(
      "Error de proxy/configuración OAuth callback:",
      err?.code || err?.name || "oauth_proxy_error",
    );
    return res.status(503).json({
      ok: false,
      code: err?.code || "oauth_proxy_error",
      message: "La URL pública o el gateway HTTPS no están configurados correctamente.",
    });
  }

  const queryState = String(req.query?.state || "").trim();
  const cookieState = String(req.cookies?.[GOOGLE_OAUTH_STATE_COOKIE_NAME] || "").trim();
  const googleError = String(req.query?.error || "").trim();
  const code = String(req.query?.code || "").trim();
  const redis = getRedisClient();

  if (!redis) {
    clearOAuthStateCookie(res);
    return redirectOAuthError(res, config.publicOrigin, "session_error");
  }
  if (!statesMatch(cookieState, queryState)) {
    clearOAuthStateCookie(res);
    console.warn("Google OAuth callback rechazado", { code: "invalid_state" });
    return redirectOAuthError(res, config.publicOrigin, "invalid_state");
  }

  const storedState = await consumeGoogleOAuthState({ redis, state: queryState });
  clearOAuthStateCookie(res);
  if (!storedState) {
    console.warn("Google OAuth callback rechazado", { code: "invalid_state" });
    return redirectOAuthError(res, config.publicOrigin, "invalid_state");
  }
  if (googleError) {
    const errorCode = googleError === "access_denied" ? "access_denied" : "google_error";
    console.warn("Google OAuth cancelado/rechazado", { code: errorCode });
    return redirectOAuthError(res, config.publicOrigin, errorCode);
  }
  if (!code) {
    return redirectOAuthError(res, config.publicOrigin, "invalid_callback");
  }

  try {
    const oauthClient = new OAuth2Client(
      GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET,
      config.callbackUrl,
    );
    const { tokens } = await oauthClient.getToken({
      code,
      codeVerifier: storedState.codeVerifier,
      redirect_uri: config.callbackUrl,
    });
    if (!tokens.id_token) {
      return redirectOAuthError(res, config.publicOrigin, "google_error");
    }

    const ticket = await oauthClient.verifyIdToken({
      idToken: tokens.id_token,
      audience: GOOGLE_CLIENT_ID,
    });
    const user = await authenticateGoogleIdentity(ticket.getPayload());
    const sessionId = await createAuthenticatedSession(redis, user);
    setSessionCookie(req, res, sessionId);

    console.info("Google OAuth completado", { role: user.role });
    return res.redirect(302, new URL(roleHomePath(user.role), config.publicOrigin).toString());
  } catch (err) {
    const errorCode = safeOAuthErrorCode(err);
    console.error(
      "Error en /auth/google/callback:",
      err?.code || err?.name || errorCode,
    );
    return redirectOAuthError(res, config.publicOrigin, errorCode);
  }
});

router.get("/api/me", requireAuth, async (req, res) => {
  const result = await query(
    `SELECT
       u.id,
       u.email,
       u.first_name,
       u.last_name,
       u.student_id,
       u.career_id,
       u.status,
       u.email_verified_at,
       c.name AS career_name,
       c.faculty AS career_faculty,
       m.role::text AS role
     FROM users u
     LEFT JOIN careers c ON c.id = u.career_id
     JOIN memberships m
       ON m.user_id = u.id
      AND m.org_id = $2
     WHERE u.id = $1
     LIMIT 1`,
    [req.auth.userId, DEFAULT_ORG_ID],
  );

  const userRow = result.rows?.[0];
  if (!userRow) {
    return res.status(401).json({ ok: false, message: "Usuario inválido." });
  }

  return res.status(200).json({
    ok: true,
    user: {
      ...authenticatedUserPayload(userRow, req.auth.picture),
      user_admin:
        req.auth.role === ROLES.ADMIN
          ? {
              creatable_roles: getAssignableUserRoles(req.auth, userRow.career_name),
              can_import_students: canImportStudents(req.auth, userRow.career_name),
              password_roles: [...PASSWORD_MANAGED_ROLES],
              views_sua_students: !isGlobalCareerAdmin(req.auth) && isSuaDivisionCareer(userRow.career_name),
              max_hours_per_upload: maxHoursPerUpload(req.auth),
            }
          : null,
      view_as: req.auth.viewAs
        ? {
            read_only: true,
            started_at: new Date(req.auth.viewAs.startedAt).toISOString(),
            expires_at: new Date(req.auth.viewAs.expiresAt).toISOString(),
          }
        : null,
    },
  });
});

router.get("/api/careers", async (_req, res) => {
  try {
    const result = await query(
      `SELECT id, name, faculty, clave_carrera, afc_hours::float AS afc_hours
       FROM careers
       ORDER BY name ASC`,
    );

    return res.status(200).json({
      ok: true,
      careers: result.rows,
    });
  } catch (err) {
    console.error("Error en GET /api/careers:", err.message);
    return res.status(500).json({
      ok: false,
      message: "No se pudieron consultar las carreras.",
    });
  }
});

router.patch("/api/me/profile", requireAuth, async (req, res) => {
  const userId = req.auth?.userId;

  if (!userId) {
    return res.status(401).json({ ok: false, message: "Sesión inválida." });
  }

  const firstNameInput = req.body?.firstName ?? req.body?.nombre;
  const studentIdInput = req.body?.studentId ?? req.body?.matricula;
  const careerIdInput =
    req.body?.career_id ?? req.body?.careerId ?? req.body?.carrera_id ?? req.body?.carreraId;

  try {
    const userResult = await query(
      `SELECT
         u.id,
         u.email,
         u.password_hash,
         u.first_name,
         u.last_name,
         u.student_id,
         u.career_id,
         u.status,
         c.name AS career_name,
         c.faculty AS career_faculty,
         m.role::text AS role
       FROM users u
       LEFT JOIN careers c ON c.id = u.career_id
       JOIN memberships m
         ON m.user_id = u.id
        AND m.org_id = $2
       WHERE u.id = $1
       LIMIT 1`,
      [userId, DEFAULT_ORG_ID],
    );

    const userRow = userResult.rows?.[0];
    if (!userRow) {
      return res.status(404).json({ ok: false, message: "Usuario no encontrado." });
    }
    if (userRow.role === ROLES.STUDENT) {
      return res.status(403).json({
        ok: false,
        code: "student_profile_read_only",
        message: "Los datos de los alumnos no se pueden editar. Si algo es incorrecto, acude a tu jefatura de carrera.",
      });
    }

    const fields = [];
    const values = [];
    let idx = 1;

    if (
      req.body?.currentPassword !== undefined ||
      req.body?.passwordActual !== undefined ||
      req.body?.contrasenaActual !== undefined ||
      req.body?.contraseñaActual !== undefined ||
      req.body?.newPassword !== undefined ||
      req.body?.passwordNueva !== undefined ||
      req.body?.contrasenaNueva !== undefined ||
      req.body?.contraseñaNueva !== undefined ||
      req.body?.password !== undefined
    ) {
      return res.status(400).json({
        ok: false,
        message: "Para cambiar contraseña usa PATCH /api/me/password.",
      });
    }

    if (firstNameInput !== undefined) {
      const nextFirstName = String(firstNameInput || "").trim();
      if (!nextFirstName) {
        return res.status(400).json({ ok: false, message: "nombre/firstName no puede ir vacío." });
      }

      fields.push(`first_name = $${idx++}`);
      values.push(nextFirstName);
    }

    if (studentIdInput !== undefined || careerIdInput !== undefined) {
      if (userRow.role !== "student") {
        return res.status(400).json({
          ok: false,
          message: "matrícula y carrera solo se pueden editar si el usuario es student.",
        });
      }

      if (studentIdInput !== undefined) {
        const nextStudentId = String(studentIdInput ?? "").trim();
        if (!nextStudentId) {
          return res.status(400).json({
            ok: false,
            message: "matrícula/studentId no puede ir vacío.",
          });
        }

        fields.push(`student_id = $${idx++}`);
        values.push(nextStudentId);
      }

      if (careerIdInput !== undefined) {
        if (careerIdInput === null || String(careerIdInput).trim() === "") {
          return res.status(400).json({
            ok: false,
            message: "career_id/careerId no puede ir vacío.",
          });
        }

        const nextCareerId = Number(careerIdInput);
        if (!Number.isInteger(nextCareerId) || nextCareerId <= 0 || nextCareerId === ADMIN_CAREER_ID) {
          return res.status(400).json({
            ok: false,
            message: "career_id/careerId inválido.",
          });
        }

        const careerExistsResult = await query(
          `SELECT id
           FROM careers
           WHERE id = $1
           LIMIT 1`,
          [nextCareerId],
        );

        if (!careerExistsResult.rows?.[0]) {
          return res.status(400).json({
            ok: false,
            message: "La carrera indicada no existe.",
          });
        }

        fields.push(`career_id = $${idx++}`);
        values.push(nextCareerId);
      }
    }

    if (!fields.length) {
      return res.status(400).json({ ok: false, message: "No se enviaron cambios para actualizar." });
    }

    fields.push("updated_at = now()");

    values.push(userId);
    const userIdIdx = values.length;

    const updateResult = await query(
      `UPDATE users
       SET ${fields.join(", ")}
       WHERE id = $${userIdIdx}
       RETURNING id, email, first_name, last_name, student_id, career_id, status`,
      values,
    );

    const updatedUserBase = updateResult.rows?.[0] || null;

    // La sesión se revalida contra la carrera actual; se actualiza para no cerrar la sesión propia.
    if (careerIdInput !== undefined && updatedUserBase) {
      const redis = getRedisClient();
      const rawSession = redis ? await redis.get(sessionKey(req.auth.sessionId)) : null;
      if (rawSession) {
        await redis.set(
          sessionKey(req.auth.sessionId),
          JSON.stringify({ ...JSON.parse(rawSession), careerId: Number(updatedUserBase.career_id) }),
          { KEEPTTL: true },
        );
      }
    }

    const updatedCareerResult = await query(
      `SELECT name, faculty
       FROM careers
       WHERE id = $1
       LIMIT 1`,
      [updatedUserBase?.career_id ?? null],
    );

    const updatedCareer = updatedCareerResult.rows?.[0] ?? null;

    const updatedUser = {
      ...updatedUserBase,
      career_name: updatedCareer?.name ?? null,
      career_faculty: updatedCareer?.faculty ?? null,
    };

    return res.status(200).json({
      ok: true,
      message: "Perfil actualizado correctamente.",
      user: authenticatedUserPayload(
        {
          ...updatedUser,
          role: userRow.role,
        },
        req.auth.picture,
      ),
    });
  } catch (err) {
    if (err?.code === "23505") {
      return res.status(409).json({
        ok: false,
        message: "La matrícula/studentId ya está registrada.",
      });
    }

    console.error("Error en PATCH /api/me/profile:", err.message);
    return res.status(500).json({ ok: false, message: "No se pudo actualizar el perfil." });
  }
});

router.patch("/api/me/password", requireAuth, async (req, res) => {
  const userId = req.auth?.userId;

  if (!userId) {
    return res.status(401).json({ ok: false, message: "Sesión inválida." });
  }

  const currentPasswordRaw =
    req.body?.currentPassword ??
    req.body?.passwordActual ??
    req.body?.contrasenaActual ??
    req.body?.contraseñaActual;
  const newPasswordRaw =
    req.body?.newPassword ??
    req.body?.passwordNueva ??
    req.body?.contrasenaNueva ??
    req.body?.contraseñaNueva ??
    req.body?.password;

  const currentPassword = String(currentPasswordRaw || "").trim();
  const newPassword = String(newPasswordRaw || "").trim();

  if (!currentPassword || !newPassword) {
    return res.status(400).json({
      ok: false,
      message: "Debes enviar currentPassword y newPassword.",
    });
  }

  if (newPassword.length < 8) {
    return res.status(400).json({
      ok: false,
      message: "La nueva contraseña debe tener al menos 8 caracteres.",
    });
  }

  if (newPassword === currentPassword) {
    return res.status(400).json({
      ok: false,
      message: "La nueva contraseña debe ser diferente a la actual.",
    });
  }

  try {
    const userResult = await query(
      `SELECT
         u.id,
         u.password_hash
       FROM users u
       JOIN memberships m
         ON m.user_id = u.id
        AND m.org_id = $2
       WHERE u.id = $1
       LIMIT 1`,
      [userId, DEFAULT_ORG_ID],
    );

    const userRow = userResult.rows?.[0];
    if (!userRow) {
      return res.status(404).json({ ok: false, message: "Usuario no encontrado." });
    }

    const passwordOk = await bcrypt.compare(currentPassword, userRow.password_hash);
    if (!passwordOk) {
      return res.status(401).json({ ok: false, message: "La contraseña actual es incorrecta." });
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);

    await query(
      `UPDATE users
       SET password_hash = $1,
           updated_at = now()
       WHERE id = $2`,
      [passwordHash, userId],
    );

    return res.status(200).json({
      ok: true,
      message: "Contraseña actualizada correctamente.",
    });
  } catch (err) {
    console.error("Error en PATCH /api/me/password:", err.message);
    return res.status(500).json({
      ok: false,
      message: "No se pudo actualizar la contraseña.",
    });
  }
});

router.post("/api/logout", requireAuth, async (req, res) => {
  const redis = getRedisClient();
  if (redis) {
    await redis.del(sessionKey(req.auth.sessionId));
  }

  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    secure: shouldUseSecureCookie(req),
    sameSite: COOKIE_SAMESITE,
    domain: COOKIE_DOMAIN,
    path: "/",
  });

  return res.status(200).json({ ok: true, message: "Sesión cerrada." });
});

router.post("/api/register", limitRegister, async (req, res) => {
  const emailRaw = req.body?.email ?? req.body?.correo;
  const firstNameRaw = req.body?.firstName ?? req.body?.nombre;
  const lastNameRaw = req.body?.lastName ?? req.body?.apellido;
  const studentIdRaw = req.body?.studentId ?? req.body?.matricula;
  const careerIdRaw =
    req.body?.career_id ?? req.body?.careerId ?? req.body?.carrera_id ?? req.body?.carreraId;
  const isStudentRaw = req.body?.is_student ?? req.body?.isStudent ?? false;
  const passwordRaw =
    req.body?.password ?? req.body?.contrasena ?? req.body?.contraseña;

  const email = requestString(emailRaw).trim().toLowerCase();
  const firstName = requestString(firstNameRaw).trim();
  const lastName = requestString(lastNameRaw).trim();
  const studentId = studentIdRaw === undefined ? null : requestString(studentIdRaw).trim() || null;
  const careerId =
    careerIdRaw === undefined || careerIdRaw === null || String(careerIdRaw).trim() === ""
      ? null
      : Number(careerIdRaw);
  const isStudent = parseStrictBoolean(isStudentRaw);
  const password = requestString(passwordRaw).trim();

  if (!email || !firstName || !lastName || !password) {
    return res.status(400).json({
      ok: false,
      message:
        "Faltan datos requeridos: email/correo, nombre, apellido y password.",
    });
  }

  if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
    return res.status(400).json({ ok: false, message: "El correo electrónico no es válido." });
  }
  if (firstName.length > MAX_NAME_LENGTH || lastName.length > MAX_NAME_LENGTH) {
    return res.status(400).json({
      ok: false,
      message: `El nombre y el apellido admiten como máximo ${MAX_NAME_LENGTH} caracteres.`,
    });
  }
  if (studentId !== null && !/^\d{8,10}$/u.test(studentId)) {
    return res.status(400).json({ ok: false, message: "La matrícula debe contener entre 8 y 10 dígitos." });
  }
  if (careerId === ADMIN_CAREER_ID) {
    return res.status(400).json({ ok: false, message: "La carrera indicada no es válida." });
  }

  if (password.length < 8 || password.length > MAX_PASSWORD_LENGTH) {
    return res.status(400).json({
      ok: false,
      message: `La contraseña debe tener entre 8 y ${MAX_PASSWORD_LENGTH} caracteres.`,
    });
  }

  try {
    if (isStudent) {
      if (!studentId) {
        return res.status(400).json({
          ok: false,
          message: "matrícula/studentId es requerido cuando is_student=true.",
        });
      }
      if (careerId === null || !Number.isInteger(careerId) || careerId <= 0) {
        return res.status(400).json({
          ok: false,
          message: "career_id/careerId es requerido y válido cuando is_student=true.",
        });
      }

      const careerExists = await query(
        `SELECT id FROM careers WHERE id = $1 LIMIT 1`,
        [careerId],
      );
      if (!careerExists.rows?.[0]) {
        return res.status(400).json({
          ok: false,
          message: "La carrera indicada no existe.",
        });
      }
    } else if (careerId !== null) {
      if (!Number.isInteger(careerId) || careerId <= 0) {
        return res.status(400).json({
          ok: false,
          message: "career_id/careerId inválido.",
        });
      }
      const careerExists = await query(`SELECT id FROM careers WHERE id = $1 LIMIT 1`, [careerId]);
      if (!careerExists.rows?.[0]) {
        return res.status(400).json({ ok: false, message: "La carrera indicada no existe." });
      }
    }

    const role = isStudent ? ROLES.STUDENT : ROLES.VISITOR;
    // Se calcula fuera de la transacción para no retener una conexión mientras corre bcrypt.
    const passwordHash = await bcrypt.hash(password, 12);

    const createdUser = await withTransaction(async (tx) => {
      const userResult = await tx.query(
        `INSERT INTO users (email, password_hash, first_name, last_name, student_id, career_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, email, first_name, last_name, student_id, career_id, status, created_at`,
        [email, passwordHash, firstName, lastName, studentId, careerId],
      );

      const user = userResult.rows[0];

      await tx.query(
        `INSERT INTO memberships (org_id, user_id, role)
         VALUES ($1, $2, $3::membership_role)
         ON CONFLICT (org_id, user_id)
         DO UPDATE SET role = EXCLUDED.role`,
        [DEFAULT_ORG_ID, user.id, role],
      );

      return user;
    });

    return res.status(201).json({
      ok: true,
      message: "Usuario registrado correctamente.",
      user: { ...createdUser, role },
    });
  } catch (err) {
    if (err?.code === "23505") {
      return res.status(409).json({ ok: false, message: "El email ya está registrado." });
    }

    console.error("Error en /api/register:", err.message);
    return res.status(500).json({
      ok: false,
      message: "No se pudo registrar el usuario.",
    });
  }
});

export default router;
