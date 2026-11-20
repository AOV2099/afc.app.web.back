import PDFDocument from "pdfkit";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_AFC_HOURS_GOAL } from "./afcHoursGoal.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const LOGO_UNAM = path.join(__dirname, "../assets/logo-unam.png");
const LOGO_FES = path.join(__dirname, "../assets/logo-fes.png");

// Coordenadas en puntos tomadas de la plantilla Constancia_Formacion_Complementaria_8_Rubros_Editable (A4).
const PAGE = { width: 595.28, height: 841.89 };

const C = {
  navy: "#152B4D",
  blue: "#254F7C",
  gold: "#BA914D",
  slate: "#586C89",
  card: "#F4F6F9",
  border: "#D7E1ED",
  note: "#CDD6E5",
  white: "#FFFFFF",
};

const F = {
  bold: "Helvetica-Bold",
  regular: "Helvetica",
};

export const CONSTANCIA_CATEGORIES = [
  { key: "general", label: "General" },
  { key: "culturales", label: "Culturales" },
  { key: "deportivas", label: "Deportivas" },
  { key: "investigacion", label: "Investigación" },
  { key: "vinculacion", label: "Vinculación" },
  { key: "emprendimiento", label: "Emprendimiento" },
  { key: "responsabilidad_social", label: "Responsabilidad Social" },
  { key: "formacion_humana", label: "Formación Humana" },
];

function roundHours(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

export function buildConstanciaData(user, categoryRows = []) {
  const horas = Object.fromEntries(CONSTANCIA_CATEGORIES.map(({ key }) => [key, 0]));
  let total = 0;
  for (const row of categoryRows) {
    const hours = Number(row?.hours || 0);
    total += hours;
    const key = Object.hasOwn(horas, row?.category) ? row.category : "general";
    horas[key] += hours;
  }
  for (const key of Object.keys(horas)) horas[key] = roundHours(horas[key]);

  return {
    student_id: String(user?.student_id || "").trim(),
    full_name: [user?.first_name, user?.last_name]
      .map((part) => String(part || "").trim())
      .filter(Boolean)
      .join(" "),
    career: String(user?.career || "").trim(),
    hours_goal: Number(user?.hours_goal ?? DEFAULT_AFC_HOURS_GOAL),
    horas,
    total_horas: roundHours(total),
  };
}

/** Motivo por el que no se puede expedir la constancia, o null si procede. */
export function constanciaBlockReason(data) {
  if (!data?.student_id) return "El usuario no tiene número de cuenta registrado.";
  const goal = Number(data.hours_goal);
  if (!(goal > 0)) return "La carrera del alumno no requiere horas de Formación Complementaria.";
  if (Number(data.total_horas) < goal) {
    return `El alumno aún no completa sus horas de Formación Complementaria (${data.total_horas} de ${goal}).`;
  }
  return null;
}

export async function loadConstanciaData(executor, userId) {
  const userResult = await executor.query(
    `SELECT u.student_id, u.first_name, u.last_name, c.name AS career,
            COALESCE(c.afc_hours, $2)::numeric(10,2) AS hours_goal
     FROM users u
     LEFT JOIN careers c ON c.id = u.career_id
     WHERE u.id = $1`,
    [userId, DEFAULT_AFC_HOURS_GOAL],
  );
  const user = userResult.rows[0];
  if (!user) return null;

  const hoursResult = await executor.query(
    `SELECT COALESCE(hl.category, e.category, 'general') AS category,
            SUM(hl.hours_delta)::numeric(10,2) AS hours
     FROM hours_ledger hl
     LEFT JOIN events e ON e.id = hl.event_id
     WHERE hl.user_id = $1
     GROUP BY 1`,
    [userId],
  );
  return buildConstanciaData(user, hoursResult.rows);
}

export function constanciaFilename(studentId) {
  const safeId = String(studentId || "").replace(/[^0-9A-Za-z_-]/g, "") || "alumno";
  return `constancia-afc-${safeId}.pdf`;
}

// Texto centrado verticalmente en su caja (como los cuadros de la plantilla); se reduce si no cabe.
function boxText(doc, text, x, y, w, h, { font = F.bold, size, minSize = size, color = C.navy, align = "left", spacing = 0 }) {
  const value = String(text ?? "");
  const measure = { characterSpacing: spacing };
  let fontSize = size;
  doc.font(font).fontSize(fontSize);
  while (fontSize > minSize && doc.widthOfString(value, measure) > w) {
    fontSize = Math.max(minSize, fontSize - 0.25);
    doc.fontSize(fontSize);
  }
  doc.fillColor(color).text(value, x, y + h / 2 - fontSize * 0.36, { width: w, align, lineBreak: false, characterSpacing: spacing });
}

function field(doc, x, y, w, h, { fill = C.white, stroke = C.border, lineWidth = 0.6 } = {}) {
  doc.rect(x, y, w, h).lineWidth(lineWidth).fillAndStroke(fill, stroke);
}

function drawLogo(doc, logoPath, x, y, w, h, fallbackText) {
  if (logoPath && fs.existsSync(logoPath)) {
    try {
      doc.image(logoPath, x, y, { fit: [w, h], align: "center", valign: "center" });
      return;
    } catch {
      // Logo ilegible: se usa el recuadro de reemplazo.
    }
  }
  doc.rect(x, y, w, h).lineWidth(0.6).strokeColor(C.border).stroke();
  boxText(doc, fallbackText, x, y, w, h, { size: 7, color: C.slate, align: "center" });
}

function formatHours(value) {
  return String(Number(value ?? 0));
}

export function dibujarPaginaConstancia(doc, data) {
  const cuenta = data?.student_id || "SIN CUENTA";
  const nombre = data?.full_name || "SIN NOMBRE REGISTRADO";
  const carrera = data?.career || "";
  const h = data?.horas || {};

  doc.rect(0, 0, PAGE.width, 13.3).fill(C.navy);
  doc.rect(0, 13.3, PAGE.width, 2.7).fill(C.gold);

  // Encabezado institucional
  drawLogo(doc, data?.logoIzq || LOGO_UNAM, 51.8, 44.6, 54.7, 57.6, "UNAM");
  drawLogo(doc, data?.logoDer || LOGO_FES, 495.4, 43.9, 55.4, 54, "FES ARAGÓN");
  boxText(doc, "UNIVERSIDAD NACIONAL AUTÓNOMA DE MÉXICO", 115.2, 52, 367.2, 18, { size: 11, align: "center", spacing: 0.3 });
  boxText(doc, "FACULTAD DE ESTUDIOS SUPERIORES ARAGÓN", 115.2, 70, 367.2, 16.6, { size: 9.5, color: C.blue, align: "center", spacing: 0.3 });
  boxText(doc, carrera.toUpperCase(), 115.2, 89, 367.2, 15.8, { size: 9, minSize: 7, align: "center", spacing: 0.4 });
  doc.rect(56.2, 127.2, 483.1, 1.2).fill(C.gold);

  // Título
  boxText(doc, "CONSTANCIA DE TÉRMINO", 49, 141, 497.5, 28, { size: 17, align: "center", spacing: 1 });
  boxText(doc, "DE ACTIVIDAD DE FORMACIÓN COMPLEMENTARIA", 46.8, 170.1, 501.8, 18, { size: 9, color: C.blue, align: "center", spacing: 0.8 });

  // Datos del estudiante
  doc.roundedRect(49, 200, 497.5, 70, 9).fill(C.card);
  boxText(doc, "DATOS DEL ESTUDIANTE", 63, 207, 400, 14, { size: 8.5, color: C.blue, spacing: 0.8 });
  // El número de cuenta tiene a lo más 10 dígitos; el resto del ancho es para nombres largos.
  boxText(doc, "NÚMERO DE CUENTA", 63, 223, 84, 10, { size: 6.5, color: C.slate, spacing: 0.5 });
  boxText(doc, "NOMBRE REGISTRADO", 159, 223, 373.5, 10, { size: 6.5, color: C.slate, spacing: 0.5 });
  field(doc, 63, 235, 84, 24);
  field(doc, 159, 235, 373.5, 24);
  boxText(doc, cuenta, 63, 235, 84, 24, { size: 10.5, minSize: 8, spacing: 0.5, align: "center" });
  boxText(doc, nombre.toUpperCase(), 166, 235, 359.5, 24, { size: 10.5, minSize: 7, spacing: 0.2 });

  // Desglose de horas por rubro
  boxText(doc, "DESGLOSE DE HORAS POR RUBRO", 49, 284, 497.5, 16, { size: 8.5, spacing: 0.8 });
  doc.rect(49, 302, 93.6, 1.2).fill(C.gold);

  CONSTANCIA_CATEGORIES.forEach(({ key, label }, idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    const x = 49 + col * 253.4;
    const y = 316 + row * 48;
    doc.roundedRect(x, y, 244.1, 42, 7).fill(C.card);
    doc.roundedRect(x + 12.2, y + 10, 3, 22, 1.5).fill((row + col) % 2 === 0 ? C.gold : C.blue);
    boxText(doc, label, x + 25.2, y + 5, 122, 17, { size: 9.5, minSize: 8 });
    boxText(doc, "HORAS", x + 25.2, y + 22, 87.8, 12, { font: F.regular, size: 6.5, color: C.slate, spacing: 0.8 });
    field(doc, x + 153.3, y + 7, 78.5, 28);
    boxText(doc, formatHours(h[key]), x + 156.2, y + 7, 72.7, 28, { size: 12.5, minSize: 9, align: "center" });
  });

  // Total de horas
  doc.roundedRect(49, 514, 497.5, 42, 7).fill(C.navy);
  boxText(doc, "TOTAL DE HORAS REALIZADAS", 66, 520, 313.2, 15, { size: 9.5, color: C.white, spacing: 0.8 });
  boxText(doc, "Suma de las actividades acreditadas", 66, 535, 313.2, 11, { font: F.regular, size: 7, color: C.note });
  doc.rect(416.5, 520, 116, 30).fill(C.white);
  boxText(doc, formatHours(data?.total_horas), 416.5, 520, 116, 30, { size: 14, minSize: 10, align: "center" });

  // Lugar y fecha / QR de firma digital / lema
  doc.rect(49, 568, 497.5, 0.9).fill(C.border);

  const fechaHoy = (data?.fecha || new Date()).toLocaleDateString("es-MX", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "America/Mexico_City",
  });
  const lugarFecha = data?.lugarFecha || `Nezahualcóyotl, Estado de México, a ${fechaHoy}`;
  boxText(doc, "LUGAR Y FECHA DE EXPEDICIÓN", 49, 578, 331, 10, { size: 6.5, color: C.slate, spacing: 0.5 });
  field(doc, 49, 590, 331, 24, { fill: C.card, lineWidth: 0.7 });
  boxText(doc, lugarFecha, 56, 590, 317, 24, { font: F.regular, size: 9.5, minSize: 8 });
  boxText(doc, "FOLIO", 392, 578, 154.5, 10, { size: 6.5, color: C.slate, spacing: 0.5 });
  field(doc, 392, 590, 154.5, 24, { fill: C.card, lineWidth: 0.7 });
  boxText(doc, data?.code || "—", 392, 590, 154.5, 24, { size: 9, minSize: 7, spacing: 0.8, align: "center" });

  const qrSize = 130;
  const qrX = PAGE.width / 2 - qrSize / 2;
  const qrY = 628;
  field(doc, qrX, qrY, qrSize, qrSize, { stroke: C.gold, lineWidth: 1.6 });
  if (data?.qrBuffer) {
    try {
      doc.image(data.qrBuffer, qrX + 7, qrY + 7, { fit: [qrSize - 14, qrSize - 14], align: "center", valign: "center" });
    } catch {
      // QR ilegible: queda solo el marco.
    }
  } else {
    const inset = 9;
    const len = 14;
    const t = 1.2;
    const left = qrX + inset;
    const right = qrX + qrSize - inset;
    const top = qrY + inset;
    const bottom = qrY + qrSize - inset;
    for (const [x, y, w, hh] of [
      [left, top, len, t], [left, top, t, len],
      [right - len, top, len, t], [right - t, top, t, len],
      [left, bottom - t, len, t], [left, bottom - len, t, len],
      [right - len, bottom - t, len, t], [right - t, bottom - len, t, len],
    ]) {
      doc.rect(x, y, w, hh).fill(C.gold);
    }
    boxText(doc, "QR", qrX, qrY, qrSize, qrSize, { size: 16, color: C.slate, align: "center", spacing: 1 });
  }
  boxText(doc, "FIRMA DIGITAL", qrX - 40, qrY + qrSize + 4, qrSize + 80, 12, { size: 8.5, align: "center", spacing: 1.5 });

  boxText(doc, "“POR MI RAZA HABLARÁ EL ESPÍRITU”", 49, 784, 497.5, 14, { size: 9, align: "center", spacing: 0.6 });
  doc.rect(PAGE.width / 2 - 50, 800, 100, 1).fill(C.gold);
  boxText(doc, "FES ARAGÓN · FORMACIÓN COMPLEMENTARIA", 49, 805, 497.5, 11, { font: F.regular, size: 6.5, color: C.slate, align: "center", spacing: 0.8 });

  // Franjas inferiores en espejo de las superiores.
  doc.rect(0, PAGE.height - 16, PAGE.width, 2.7).fill(C.gold);
  doc.rect(0, PAGE.height - 13.3, PAGE.width, 13.3).fill(C.navy);
}

export function generarConstanciaPDF(data, stream) {
  const doc = new PDFDocument({ size: "A4", margin: 0, info: { Title: "Constancia de Formación Complementaria" } });
  doc.pipe(stream);
  dibujarPaginaConstancia(doc, data);
  doc.end();
  return doc;
}
