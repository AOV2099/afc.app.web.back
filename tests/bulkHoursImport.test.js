import assert from "node:assert/strict";
import test from "node:test";

import {
  BulkHoursImportError,
  commitBulkHoursImport,
  parseAndValidateHoursCsv,
  previewBulkHoursImport,
} from "../src/services/bulkHoursImportService.js";

const CSV = [
  "numero_cuenta,horas,motivo",
  "123456789,2.50,Participación cultural validada",
  "12345678,1,Apoyo en actividad deportiva",
].join("\r\n");

class FakeRedis {
  constructor() { this.values = new Map(); }
  async set(key, value) { this.values.set(key, value); }
  async getDel(key) {
    const value = this.values.get(key) ?? null;
    this.values.delete(key);
    return value;
  }
}

test("parses exact hours headers and normalized rows", () => {
  const result = parseAndValidateHoursCsv(`\uFEFF${CSV}`);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.rows[0], {
    row: 2,
    accountNumber: "123456789",
    hours: 2.5,
    motive: "Participación cultural validada",
  });
});
test("normalizes quoted line breaks in motives before validation and duplicate detection", () => {
  const result = parseAndValidateHoursCsv([
    "numero_cuenta,horas,motivo",
    '123456789,2,"Interdependencias cruzadas: ¿Quién',
    '  es quién en las Relaciones Internacionales?"',
    "123456789,2,Interdependencias cruzadas: ¿Quién es quién en las Relaciones Internacionales?",
  ].join("\r\n"));

  assert.deepEqual(result.rows[0], {
    row: 2,
    accountNumber: "123456789",
    hours: 2,
    motive: "Interdependencias cruzadas: ¿Quién es quién en las Relaciones Internacionales?",
  });
  assert.deepEqual(result.errors, [{
    row: 3,
    field: "numero_cuenta",
    code: "duplicate_adjustment",
    message: "La misma cuenta, cantidad de horas y motivo están duplicados dentro del CSV.",
  }]);
});

test("rejects invalid headers and unsafe values but permits distinct adjustments per account", () => {
  assert.equal(
    parseAndValidateHoursCsv("cuenta,horas,motivo\n123456789,1,Motivo válido").errors[0].code,
    "invalid_headers",
  );
  const invalid = parseAndValidateHoursCsv([
    "numero_cuenta,horas,motivo",
    "=123,-1,no",
    "123456789,1,Primer motivo válido",
    "123456789,2,Segundo motivo válido",
  ].join("\n"));
  const codes = new Set(invalid.errors.map((error) => error.code));
  assert.equal(codes.has("formula_not_allowed"), true);
  assert.equal(codes.has("invalid_account_number"), true);
  assert.equal(codes.has("invalid_hours"), true);
  assert.equal(codes.has("invalid_motive"), true);
  assert.equal(codes.has("duplicate_adjustment"), false);
});

test("rejects only rows with the same account, hours, and motive", () => {
  const result = parseAndValidateHoursCsv([
    "numero_cuenta,horas,motivo",
    "123456789,2,Participación cultural",
    "123456789,3,Participación cultural",
    "123456789,2,Apoyo deportivo",
    "123456789,2.00, Participación cultural ",
  ].join("\n"));

  assert.deepEqual(result.errors.map(({ row, code }) => ({ row, code })), [
    { row: 5, code: "duplicate_adjustment" },
  ]);
});

test("applies the per-upload hours limit to each CSV row", () => {
  const csv = "numero_cuenta,horas,motivo\n123456789,250,Motivo válido largo";
  const capped = parseAndValidateHoursCsv(csv);
  assert.equal(capped.errors[0].code, "invalid_hours");
  assert.match(capped.errors[0].message, /no exceder 100 /u);
  assert.deepEqual(parseAndValidateHoursCsv(csv, { maxHours: null }).errors, []);
});

test("preview validates database targets and stores an opaque one-use token", async () => {
  const redis = new FakeRedis();
  const statements = [];
  const result = await previewBulkHoursImport({
    csvText: CSV,
    category: "culturales",
    importer: { userId: "7", role: "admin", careerId: 3 },
    dependencies: {
      getRedisClientFn: () => redis,
      randomBytesFn: () => Buffer.alloc(32, 1),
      randomUuidFn: () => "123e4567-e89b-42d3-a456-426614174000",
      async queryFn(sql) {
        statements.push(sql);
        if (sql.includes("FROM users")) {
          return { rows: [
            { id: "21", student_id: "123456789", career_id: 3, status: "active" },
            { id: "22", student_id: "12345678", career_id: 3, status: "active" },
          ] };
        }
        if (sql.includes("event_categories")) {
          return { rows: [{ key: "culturales" }] };
        }
        if (sql.includes("unnest(")) return { rows: [] };
        throw new Error("Consulta inesperada");
      },
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.summary, { rows: 2, users: 2, total_hours: 3.5, credited_hours: 3.5, capped_rows: 0 });
  assert.equal(statements.every((sql) => /^\s*SELECT/iu.test(sql)), true);
  const storedKey = [...redis.values.keys()][0];
  assert.equal(storedKey.includes(result.import_id), false);
  assert.equal(JSON.parse(redis.values.get(storedKey)).category, "culturales");
});

test("preview requires one selected catalog category", async () => {
  await assert.rejects(
    previewBulkHoursImport({
      csvText: CSV,
      category: "",
      importer: { userId: "7", role: "admin", careerId: 3 },
    }),
    (error) => error instanceof BulkHoursImportError && error.code === "invalid_category",
  );
});

test("preview rejects missing accounts and accepts students from other careers", async () => {
  const redis = new FakeRedis();
  await assert.rejects(
    previewBulkHoursImport({
      csvText: CSV,
      category: "culturales",
      importer: { userId: "7", role: "admin", careerId: 3 },
      dependencies: {
        getRedisClientFn: () => redis,
        async queryFn(sql) {
          if (sql.includes("FROM users")) {
            return { rows: [{ id: "21", student_id: "123456789", career_id: 4, status: "active" }] };
          }
          if (sql.includes("event_categories")) return { rows: [{ key: "culturales" }] };
          throw new Error("Consulta inesperada");
        },
      },
    }),
    (error) =>
      error instanceof BulkHoursImportError &&
      error.code === "database_validation_failed" &&
      error.errors.length === 1 &&
      error.errors[0].code === "account_not_found",
  );
  assert.equal(redis.values.size, 0);
});

test("commit consumes the token and inserts all adjustments atomically", async () => {
  const redis = new FakeRedis();
  const preview = await previewBulkHoursImport({
    csvText: CSV,
    category: "culturales",
    importer: { userId: "7", role: "admin", careerId: 3 },
    dependencies: {
      getRedisClientFn: () => redis,
      randomBytesFn: () => Buffer.alloc(32, 2),
      randomUuidFn: () => crypto.randomUUID(),
      async queryFn(sql) {
        if (sql.includes("FROM users")) return { rows: [
          { id: "21", student_id: "123456789", career_id: 3, status: "active" },
          { id: "22", student_id: "12345678", career_id: 3, status: "active" },
        ] };
        if (sql.includes("event_categories")) return { rows: [{ key: "culturales" }] };
        if (sql.includes("unnest(")) return { rows: [] };
        throw new Error("Consulta inesperada");
      },
    },
  });
  const inserts = [];
  const tx = {
    async query(sql, params) {
      if (sql.includes("WHERE u.id")) return { rows: [{ id: "7", career_id: 3, status: "active", role: "admin" }] };
      if (sql.includes("FROM users u") && sql.includes("student_id")) return { rows: [
        { id: "21", student_id: "123456789", email: "ana@aragon.unam.mx", career_id: 3, status: "active" },
        { id: "22", student_id: "12345678", email: "luis@aragon.unam.mx", career_id: 3, status: "active" },
      ] };
      if (sql.includes("event_categories")) return { rows: [{ key: "culturales" }] };
      if (sql.includes("unnest(")) {
        return { rows: [{ user_id: "21", goal: "240.00", total: "239.00" }, { user_id: "22", goal: "480.00", total: "0" }] };
      }
      if (sql.includes("INSERT INTO hours_ledger")) {
        inserts.push(params);
        return { rows: [{ id: String(inserts.length) }] };
      }
      throw new Error("Consulta inesperada");
    },
  };
  const result = await commitBulkHoursImport({
    importId: preview.import_id,
    importer: { userId: "7", role: "admin", careerId: 3 },
    dependencies: { getRedisClientFn: () => redis, withTransactionFn: async (work) => work(tx) },
  });
  assert.deepEqual(result, {
    ok: true,
    adjusted: 2,
    users: 2,
    total_hours: 2,
    capped_rows: 1,
    report: [
      { numero_cuenta: "123456789", correo: "ana@aragon.unam.mx", horas_agregadas: 1 },
      { numero_cuenta: "12345678", correo: "luis@aragon.unam.mx", horas_agregadas: 1 },
    ],
  });
  assert.equal(inserts.length, 2);
  assert.deepEqual(inserts.map((params) => params[1]), [1, 1], "la cuenta 21 solo puede sumar 1 h hasta su meta de 240");
  assert.doesNotMatch(inserts[0][3], /Se han agregado/u, "las horas parciales no llevan leyenda");
  assert.equal(inserts.every((params) => params[4] === "culturales"), true);
  await assert.rejects(
    commitBulkHoursImport({
      importId: preview.import_id,
      importer: { userId: "7", role: "admin", careerId: 3 },
      dependencies: { getRedisClientFn: () => redis },
    }),
    (error) => error.code === "import_expired",
  );
});