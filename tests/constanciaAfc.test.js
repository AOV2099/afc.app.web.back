import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

import {
  buildConstanciaData,
  constanciaBlockReason,
  constanciaFilename,
  generarConstanciaPDF,
  loadConstanciaData,
} from "../src/services/constanciaAfcPdf.js";
import {
  findConstanciaByCode,
  generateConstanciaCode,
  normalizeConstanciaCode,
  registerConstancia,
} from "../src/services/constanciaRegistry.js";

test("normalizeConstanciaCode acepta folios válidos y rechaza cualquier otro texto", () => {
  assert.equal(normalizeConstanciaCode(" afc-h049-e41g-4yvc "), "AFC-H049-E41G-4YVC");
  assert.equal(normalizeConstanciaCode(generateConstanciaCode()).startsWith("AFC-"), true);
  assert.equal(normalizeConstanciaCode("AFC-H049-E41G"), null);
  assert.equal(normalizeConstanciaCode("AFC-IIII-LLLL-OOOO"), null);
  assert.equal(normalizeConstanciaCode("TICKET-123"), null);
  assert.equal(normalizeConstanciaCode("'; DROP TABLE users; --"), null);
  assert.equal(normalizeConstanciaCode(null), null);
});

test("findConstanciaByCode busca por folio exacto y devuelve la carrera del alumno", async () => {
  const calls = [];
  const executor = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [{ user_id: 18, code: params[0], career_id: 21 }] };
    },
  };
  const row = await findConstanciaByCode(executor, "AFC-H049-E41G-4YVC");
  assert.deepEqual(calls[0].params, ["AFC-H049-E41G-4YVC"]);
  assert.match(calls[0].sql, /u\.career_id/);
  assert.equal(row.user_id, 18);
  assert.equal(await findConstanciaByCode({ query: async () => ({ rows: [] }) }, "AFC-0000-0000-0000"), null);
});

test("generateConstanciaCode produce folios AFC-XXXX-XXXX-XXXX sin caracteres ambiguos", () => {
  for (let i = 0; i < 50; i += 1) {
    assert.match(generateConstanciaCode(), /^AFC-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  }
  assert.equal(generateConstanciaCode(() => 0), "AFC-0000-0000-0000");
});

test("registerConstancia crea el folio una vez y reutiliza el existente en solicitudes posteriores", async () => {
  const calls = [];
  const executor = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [{ code: "AFC-AAAA-BBBB-CCCC", issued_at: "2026-11-01T18:00:00Z", last_requested_at: "2026-11-11T18:00:00Z" }] };
    },
  };

  const result = await registerConstancia(executor, 18, "420124929", () => "AFC-NUEV-OCOD-IGO0");
  assert.equal(result.code, "AFC-AAAA-BBBB-CCCC");
  assert.deepEqual(calls[0].params, [18, "420124929", "AFC-NUEV-OCOD-IGO0"]);
  assert.match(calls[0].sql, /ON CONFLICT \(user_id\) DO UPDATE/);
  assert.match(calls[0].sql, /last_requested_at = now\(\)/);
  assert.doesNotMatch(calls[0].sql, /SET[\s\S]*\bcode\s*=/);
});

test("registerConstancia reintenta con otro folio si el código ya existe", async () => {
  let attempts = 0;
  const executor = {
    query: async (_sql, params) => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error("duplicate"), { code: "23505", constraint: "afc_constancias_code_key" });
      }
      return { rows: [{ code: params[2], issued_at: new Date() }] };
    },
  };
  const codes = ["AFC-1111-1111-1111", "AFC-2222-2222-2222"];
  const result = await registerConstancia(executor, 1, "1", () => codes.shift());
  assert.equal(attempts, 2);
  assert.equal(result.code, "AFC-2222-2222-2222");
});

test("registerConstancia no oculta otros errores de base de datos", async () => {
  const executor = { query: async () => { throw Object.assign(new Error("fk"), { code: "23503" }); } };
  await assert.rejects(registerConstancia(executor, 1, "1"), /fk/);
});

test("buildConstanciaData agrupa las horas por rubro y suma el total", () => {
  const data = buildConstanciaData(
    { student_id: " 420124928 ", first_name: "Moises Arturo", last_name: "Oseguera Valencia", career: "Ingeniería Civil" },
    [
      { category: "general", hours: "1.00" },
      { category: "investigacion", hours: "3.50" },
    ],
  );

  assert.equal(data.student_id, "420124928");
  assert.equal(data.full_name, "Moises Arturo Oseguera Valencia");
  assert.equal(data.career, "Ingeniería Civil");
  assert.equal(data.horas.general, 1);
  assert.equal(data.horas.investigacion, 3.5);
  assert.equal(data.horas.culturales, 0);
  assert.equal(data.horas.formacion_humana, 0);
  assert.equal(data.total_horas, 4.5);
});

test("buildConstanciaData suma rubros desconocidos en general y descuenta ajustes negativos", () => {
  const data = buildConstanciaData({ student_id: "1" }, [
    { category: "general", hours: "10" },
    { category: "otro", hours: "2" },
    { category: "deportivas", hours: "-0.5" },
    { category: "deportivas", hours: "3" },
  ]);

  assert.equal(data.horas.general, 12);
  assert.equal(data.horas.deportivas, 2.5);
  assert.equal(data.total_horas, 14.5);
});

test("loadConstanciaData devuelve null si el usuario no existe", async () => {
  const executor = { query: async () => ({ rows: [] }) };
  assert.equal(await loadConstanciaData(executor, 99), null);
});

test("constanciaBlockReason solo permite la constancia al completar la meta de la carrera", () => {
  const data = (total, goal, studentId = "420124929") =>
    buildConstanciaData({ student_id: studentId, hours_goal: goal }, [{ category: "general", hours: String(total) }]);

  assert.equal(constanciaBlockReason(data(480, "480.00")), null);
  assert.equal(constanciaBlockReason(data(524, "480.00")), null);
  assert.equal(constanciaBlockReason(data(240, "240.00")), null);
  assert.match(constanciaBlockReason(data(479.5, "480.00")), /aún no completa .*479\.5 de 480/);
  assert.match(constanciaBlockReason(data(10, "0.00")), /no requiere horas/);
  assert.match(constanciaBlockReason(data(480, "480.00", "")), /número de cuenta/);
  assert.equal(buildConstanciaData({ student_id: "1" }, []).hours_goal, 480);
});

test("loadConstanciaData consulta usuario y horas por rubro", async () => {
  const calls = [];
  const executor = {
    query: async (sql, params) => {
      calls.push(params);
      return calls.length === 1
        ? { rows: [{ student_id: "420124928", first_name: "Ana", last_name: "López", career: "Derecho" }] }
        : { rows: [{ category: "culturales", hours: "60.00" }] };
    },
  };

  const data = await loadConstanciaData(executor, 7);
  assert.deepEqual(calls, [[7, 480], [7]]);
  assert.equal(data.horas.culturales, 60);
  assert.equal(data.total_horas, 60);
});

test("constanciaFilename limpia caracteres no seguros", () => {
  assert.equal(constanciaFilename("420124928"), "constancia-afc-420124928.pdf");
  assert.equal(constanciaFilename('42"; x'), "constancia-afc-42x.pdf");
  assert.equal(constanciaFilename(""), "constancia-afc-alumno.pdf");
});

test("generarConstanciaPDF produce un PDF de una página", async () => {
  const stream = new PassThrough();
  const chunks = [];
  stream.on("data", (chunk) => chunks.push(chunk));
  const done = new Promise((resolve) => stream.on("end", resolve));

  generarConstanciaPDF(
    buildConstanciaData({ student_id: "420124928", first_name: "Ana", last_name: "López", career: "Derecho" }, [
      { category: "general", hours: "480" },
    ]),
    stream,
  );
  await done;

  const pdf = Buffer.concat(chunks);
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.equal((pdf.toString("latin1").match(/\/Type \/Page\b/g) || []).length, 1);
});
