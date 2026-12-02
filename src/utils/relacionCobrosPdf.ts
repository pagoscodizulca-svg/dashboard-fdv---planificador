import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { parseSafeNumber, sumMoneyCents } from './safeNumber';

export const MAX_LINEAS_RELACION = 20;
export const SOPORTES_POR_HOJA = 10;

export interface PagoRelacionItem {
  id?: string;
  codigo_cliente?: string;
  nombre_cliente?: string;
  factura?: string;
  metodo_pago?: string;
  banco?: string;
  monto: number | string;
  referencia?: string;
  fecha_pago?: string;
  titular?: string;
  rif?: string;
  tasa?: number | string;
  image?: string;
  fileDataUrl?: string;
  fileMimeType?: string;
  comprobante_url?: string;
}

export interface BuildRelacionPdfOptions {
  vendedor: string;
  ruta?: string;
  fechaIso?: string;
  pagos: PagoRelacionItem[];
  esHistorial?: boolean;
  relacionId?: string;
}

export interface BuiltRelacionPdfResult {
  doc: jsPDF;
  pageCount: number;
  relationPages: number;
  supportPages: number;
  lineCount: number;
  embeddedSupportsCount: number;
  totalMontoBs: number;
  totalMontoUsd: number;
}

/**
 * Divide cualquier arreglo de cobros en lotes estrictos de máximo 20 líneas por relación,
 * garantizando que cada relación cumpla el formato oficial:
 * 1 hoja de relación (máx. 20 líneas) + hasta 2 hojas de soportes (10 soportes por hoja).
 */
export function chunkPagosIntoRelaciones20<T>(pagos: T[], maxPerRelation: number = MAX_LINEAS_RELACION): T[][] {
  if (!Array.isArray(pagos) || pagos.length === 0) return [];
  const size = Math.max(1, maxPerRelation);
  const chunks: T[][] = [];
  for (let i = 0; i < pagos.length; i += size) {
    chunks.push(pagos.slice(i, i + size));
  }
  return chunks;
}

function detectJsPdfImageFormat(dataUrl: string, fallbackMime?: string): 'PNG' | 'WEBP' | 'JPEG' {
  const head = String(dataUrl || '').slice(0, 48).toLowerCase();
  const mime = String(fallbackMime || '').toLowerCase();
  if (head.includes('image/png') || mime.includes('png')) return 'PNG';
  if (head.includes('image/webp') || mime.includes('webp')) return 'WEBP';
  return 'JPEG';
}

function resolveRenderableImageSource(p: PagoRelacionItem): string | null {
  const candidates = [p.image, p.fileDataUrl];
  for (const c of candidates) {
    if (!c || typeof c !== 'string') continue;
    const trimmed = c.trim();
    if (trimmed.startsWith('data:application/pdf')) continue;
    if (trimmed.startsWith('data:image/')) return trimmed;
  }
  return null;
}

/**
 * Construye el documento PDF oficial de Relación de Cobros (orientación horizontal A4: 297mm × 210mm):
 * - Hoja 1 (1 sola hoja garantizada): Tabla compacta de hasta 20 líneas de relación de pago + fila TOTAL.
 * - Hojas 2..3 (10 soportes por hoja en cuadrícula 5 columnas × 2 filas):
 *   Para 20 pagos genera exactamente 2 hojas de soportes + 1 hoja de relación = 3 hojas en total.
 */
export function buildRelacionCobrosPdfDocument(options: BuildRelacionPdfOptions): BuiltRelacionPdfResult {
  const {
    vendedor,
    ruta = 'Ruta Comercial',
    fechaIso,
    esHistorial = false,
    relacionId
  } = options;

  // Garantizar máximo 20 líneas por hoja de relación
  const pagos = (Array.isArray(options.pagos) ? options.pagos : []).slice(0, MAX_LINEAS_RELACION);
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });

  const totalMontoBs = sumMoneyCents(pagos.map((curr) => parseSafeNumber(curr.monto, 0)));
  const totalMontoUsd = sumMoneyCents(
    pagos.map((curr) => {
      const t = parseSafeNumber(curr.tasa, { fallback: 0, allowThreeDecimals: true });
      const m = parseSafeNumber(curr.monto, 0);
      return t > 0 ? m / t : 0;
    })
  );

  const parsedDate = fechaIso ? new Date(fechaIso) : new Date();
  const validDate = isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
  const fechaDisplay = validDate.toLocaleDateString('es-VE');
  const horaDisplay = validDate.toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit' });

  // =========================================================================
  // HOJA 1: RELACIÓN DE COBROS (HASTA 20 LÍNEAS EN 1 SOLA HOJA)
  // =========================================================================
  doc.setFontSize(13);
  doc.setTextColor(211, 47, 47);
  doc.text(
    esHistorial
      ? 'DISTRIBUIDORA CODIZULCA - RELACIÓN DE COBROS (HISTORIAL)'
      : 'DISTRIBUIDORA CODIZULCA - RELACIÓN DE COBROS',
    10,
    12
  );

  doc.setFontSize(8.5);
  doc.setTextColor(55, 55, 55);
  const headerLine1 = `Vendedor: ${vendedor || 'VENDEDOR'}   |   Ruta: ${ruta}   |   Fecha: ${fechaDisplay} ${horaDisplay}${relacionId ? `   |   ID: ${relacionId}` : ''}`;
  const headerLine2 = `Líneas en Relación: ${pagos.length} / ${MAX_LINEAS_RELACION}   |   Total Bs: ${new Intl.NumberFormat('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(totalMontoBs)}   |   Total Ref. USD: $${totalMontoUsd.toFixed(2)}`;
  doc.text(headerLine1, 10, 17);
  doc.text(headerLine2, 10, 21.5);

  const tableBody = pagos.map((p, idx) => {
    const m = parseSafeNumber(p.monto, 0);
    const t = parseSafeNumber(p.tasa, { fallback: 0, allowThreeDecimals: true });
    const usd = t > 0 ? (m / t).toFixed(2) : '0.00';
    return [
      String(idx + 1),
      String(p.codigo_cliente || 'N/A').slice(0, 12),
      String(p.nombre_cliente || 'Sin nombre').slice(0, 34),
      String(p.factura || 'N/A').slice(0, 14),
      String(p.banco || 'N/A').slice(0, 22),
      new Intl.NumberFormat('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(m),
      String(p.referencia || 'N/A').slice(0, 16),
      String(p.fecha_pago || 'N/A').slice(0, 10),
      String(p.titular || 'N/A').slice(0, 22),
      String(p.rif || '').slice(0, 14),
      t > 0 ? t.toFixed(2) : 'N/A',
      `$${usd}`
    ];
  });

  if (pagos.length > 0) {
    tableBody.push([
      '',
      'TOTAL',
      `${pagos.length} ${pagos.length === 1 ? 'línea' : 'líneas'} de pago`,
      '',
      '',
      new Intl.NumberFormat('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(totalMontoBs),
      '',
      '',
      '',
      '',
      '',
      `$${totalMontoUsd.toFixed(2)}`
    ]);
  }

  autoTable(doc, {
    startY: 24,
    margin: { top: 10, bottom: 8, left: 10, right: 10 },
    head: [['#', 'C.C', 'Cliente', 'Factura', 'Banco', 'Monto (Bs.)', 'Referencia', 'Fecha', 'Titular', 'RIF/CI', 'Tasa', 'USD ($)']],
    body: tableBody,
    headStyles: {
      fillColor: [211, 47, 47],
      textColor: [255, 255, 255],
      fontSize: 7.2,
      cellPadding: 1.5,
      halign: 'center'
    },
    styles: {
      fontSize: 7,
      cellPadding: 1.25,
      overflow: 'ellipsize',
      valign: 'middle'
    },
    columnStyles: {
      0: { cellWidth: 7, halign: 'center' },
      1: { cellWidth: 16 },
      2: { cellWidth: 52 },
      3: { cellWidth: 20 },
      4: { cellWidth: 34 },
      5: { cellWidth: 27, halign: 'right' },
      6: { cellWidth: 25, halign: 'center' },
      7: { cellWidth: 19, halign: 'center' },
      8: { cellWidth: 34 },
      9: { cellWidth: 18 },
      10: { cellWidth: 12, halign: 'right' },
      11: { cellWidth: 13, halign: 'right' }
    },
    didParseCell: (data) => {
      if (data.section === 'body' && pagos.length > 0 && data.row.index === tableBody.length - 1) {
        data.cell.styles.fillColor = [240, 240, 240];
        data.cell.styles.fontStyle = 'bold';
      }
    },
    theme: 'grid'
  });

  const relationPages = doc.getNumberOfPages();

  // =========================================================================
  // HOJAS 2..3: SOPORTES DE PAGO ADJUNTOS (10 SOPORTES POR HOJA: 5 COL × 2 FILAS)
  // =========================================================================
  let embeddedSupportsCount = 0;
  const totalSupportPages = pagos.length > 0 ? Math.ceil(pagos.length / SOPORTES_POR_HOJA) : 0;

  pagos.forEach((p, index) => {
    if (index % SOPORTES_POR_HOJA === 0) {
      const currentSupportSheet = Math.floor(index / SOPORTES_POR_HOJA) + 1;
      doc.addPage('a4', 'landscape');
      doc.setFontSize(10.5);
      doc.setTextColor(211, 47, 47);
      doc.text(
        `SOPORTES DE PAGO ADJUNTOS — HOJA ${currentSupportSheet} DE ${totalSupportPages} (MÁX. ${SOPORTES_POR_HOJA} SOPORTES POR HOJA)`,
        10,
        11
      );
      doc.setFontSize(8);
      doc.setTextColor(80, 80, 80);
      doc.text(`Vendedor: ${vendedor || 'VENDEDOR'}  |  Fecha Relación: ${fechaDisplay}`, 10, 15.5);
    }

    const localIndex = index % SOPORTES_POR_HOJA;
    const col = localIndex % 5;
    const row = Math.floor(localIndex / 5);
    const x = 10 + col * 56;
    const y = 19 + row * 92;
    const boxW = 52;
    const boxH = 78;

    doc.setFontSize(7.2);
    doc.setTextColor(20, 20, 20);
    doc.text(`#${index + 1} Ref: ${String(p.referencia || 'N/A').slice(0, 16)}`, x, y + 3);
    doc.setFontSize(6.8);
    doc.setTextColor(70, 70, 70);
    doc.text(`${String(p.nombre_cliente || 'Cliente').slice(0, 24)}`, x, y + 6.5);

    const imgSrc = resolveRenderableImageSource(p);
    let imageRendered = false;
    if (imgSrc) {
      try {
        const fmt = detectJsPdfImageFormat(imgSrc, p.fileMimeType);
        doc.setDrawColor(210, 210, 210);
        doc.rect(x, y + 8, boxW, boxH);
        doc.addImage(imgSrc, fmt, x + 0.8, y + 8.8, boxW - 1.6, boxH - 1.6, undefined, 'FAST');
        embeddedSupportsCount++;
        imageRendered = true;
      } catch {
        imageRendered = false;
      }
    }

    if (!imageRendered) {
      // Recuadro estructurado de respaldo (ej. soporte en PDF digital o pendiente de descarga)
      doc.setDrawColor(190, 190, 190);
      doc.setFillColor(249, 249, 249);
      doc.rect(x, y + 8, boxW, boxH, 'FD');
      doc.setFontSize(7.5);
      doc.setTextColor(211, 47, 47);
      const isPdf =
        p.fileMimeType === 'application/pdf' ||
        String(p.fileDataUrl || '').startsWith('data:application/pdf') ||
        String(p.comprobante_url || '').toLowerCase().endsWith('.pdf');
      doc.text(isPdf ? 'SOPORTE PDF REGISTRADO' : 'COMPROBANTE REGISTRADO', x + 3, y + 20);
      doc.setFontSize(7);
      doc.setTextColor(40, 40, 40);
      const m = parseSafeNumber(p.monto, 0);
      doc.text(`Banco: ${String(p.banco || 'N/A').slice(0, 22)}`, x + 3, y + 30);
      doc.text(`Ref: ${String(p.referencia || 'N/A').slice(0, 20)}`, x + 3, y + 37);
      doc.text(
        `Monto: Bs. ${new Intl.NumberFormat('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(m)}`,
        x + 3,
        y + 44
      );
      doc.text(`Fecha: ${String(p.fecha_pago || 'N/A').slice(0, 12)}`, x + 3, y + 51);
      doc.text(`Fact: ${String(p.factura || 'N/A').slice(0, 18)}`, x + 3, y + 58);
      if (p.comprobante_url) {
        doc.setFontSize(6.2);
        doc.setTextColor(16, 120, 80);
        doc.text('Respaldado en Nube Codizulca', x + 3, y + 68);
      }
    }
  });

  const totalPages = doc.getNumberOfPages();
  return {
    doc,
    pageCount: totalPages,
    relationPages,
    supportPages: totalPages - relationPages,
    lineCount: pagos.length,
    embeddedSupportsCount,
    totalMontoBs,
    totalMontoUsd
  };
}
