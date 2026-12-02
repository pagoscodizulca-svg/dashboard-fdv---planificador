import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, ChildProcess } from 'child_process';
import jwt from 'jsonwebtoken';
import jsPDF from 'jspdf';
import {
  MAX_LINEAS_RELACION,
  SOPORTES_POR_HOJA,
  chunkPagosIntoRelaciones20,
  buildRelacionCobrosPdfDocument
} from '../../src/utils/relacionCobrosPdf';
import { parseVenezuelanReceiptText } from '../../src/services/venezuelanReceiptAuditor';

const TEST_PORT = 3027;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const JWT_SECRET = process.env.JWT_SECRET || 'codizulca-fdv-secret-key-2026';

// Valid 1x1 PNG Base64 for PDF image embedding & sync stress testing
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function makeDigitalReceiptPdfBase64(params: {
  banco: string;
  referencia: string;
  montoFormatted: string;
  fechaDisplay: string;
  cuenta: string;
}): string {
  const pdf = new jsPDF();
  pdf.setFontSize(12);
  pdf.text(`COMPROBANTE DE OPERACION - ${params.banco}`, 15, 20);
  pdf.text(`Fecha de Pago: ${params.fechaDisplay}`, 15, 30);
  pdf.text(`Numero de Referencia: ${params.referencia}`, 15, 40);
  pdf.text(`Cuenta Origen: ${params.cuenta}`, 15, 50);
  pdf.text(`Monto Pagado: Bs. ${params.montoFormatted}`, 15, 60);
  pdf.text(`Beneficiario: DISTRIBUIDORA CODIZULCA C.A. J-40987613-6`, 15, 70);
  const arrayBuf = pdf.output('arraybuffer');
  return Buffer.from(arrayBuf).toString('base64');
}

describe('Stress, OCR Reading & Permanent History Persistence: Cobros Module (20 Lines + 2x10 Supports)', () => {
  let serverProc: ChildProcess | null = null;
  const createdTestRelIds: string[] = [];
  const vendorToken = jwt.sign(
    { username: 'MARIA BRICEÑO', role: 'VENDEDOR', vendorId: '1', sucursal: 'OCCIDENTE' },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  const adminToken = jwt.sign(
    { username: 'ADMIN', role: 'ADMIN', vendorId: 'ADMIN', sucursal: 'OCCIDENTE' },
    JWT_SECRET,
    { expiresIn: '1h' }
  );

  beforeAll(async () => {
    serverProc = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
      env: {
        ...process.env,
        PORT: String(TEST_PORT),
        NODE_ENV: 'test',
        JWT_SECRET
      },
      stdio: 'pipe'
    });

    const deadline = Date.now() + 25_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${BASE_URL}/api/health`);
        if (r.ok) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((res) => setTimeout(res, 350));
    }
    expect(ready).toBe(true);
  }, 35_000);

  afterAll(async () => {
    // Clean teardown of all synthetic QA stress records in parallel batches
    const uniqueIds = Array.from(new Set(createdTestRelIds));
    for (let i = 0; i < uniqueIds.length; i += 15) {
      const batch = uniqueIds.slice(i, i + 15);
      await Promise.all(
        batch.map((relId) =>
          fetch(`${BASE_URL}/api/cobros/relaciones/${encodeURIComponent(relId)}?vendedor=${encodeURIComponent('QA STRESS RUNNER')}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${adminToken}` }
          }).catch(() => {})
        )
      );
    }
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
    }
  }, 30_000);

  it('enforces exact 3-sheet PDF geometry: 1 sheet for 20 payment lines + 2 sheets of 10 supports per sheet', () => {
    expect(MAX_LINEAS_RELACION).toBe(20);
    expect(SOPORTES_POR_HOJA).toBe(10);

    // 45 payments chunk into [20, 20, 5]
    const dummy45 = Array.from({ length: 45 }, (_, i) => ({ id: `p-${i + 1}`, monto: 100 }));
    const chunks = chunkPagosIntoRelaciones20(dummy45);
    expect(chunks.map((c) => c.length)).toEqual([20, 20, 5]);

    // Full 20-line relation with 20 image supports MUST produce:
    // - relationPages === 1 (zero overflow onto a 2nd table page)
    // - supportPages === 2 (10 supports on page 2 + 10 supports on page 3)
    // - pageCount === 3 total sheets
    const pagos20 = Array.from({ length: 20 }, (_, idx) => ({
      id: `pago-fmt-${idx + 1}`,
      codigo_cliente: `0010${String(idx + 1).padStart(2, '0')}`,
      nombre_cliente: `SUPERMERCADO CLIENTE DE PRUEBA NUMERO ${idx + 1} C.A.`,
      factura: `FAC-000${idx + 1}`,
      banco: idx % 2 === 0 ? 'BBVA Provincial' : 'Banco de Venezuela',
      monto: 48742.49 + idx * 100,
      referencia: `0000191${String(idx + 1).padStart(2, '0')}`,
      fecha_pago: '2026-12-01',
      titular: `INVERSIONES COMERCIALES ${idx + 1}`,
      rif: `J-301234${String(idx + 1).padStart(2, '0')}-1`,
      tasa: 48.5,
      image: TINY_PNG_DATA_URL,
      fileMimeType: 'image/png'
    }));

    const built20 = buildRelacionCobrosPdfDocument({
      vendedor: 'MARIA BRICEÑO',
      ruta: 'Ruta María Briceño',
      fechaIso: '2026-12-01T14:00:00.000Z',
      pagos: pagos20,
      esHistorial: false
    });

    expect(built20.lineCount).toBe(20);
    expect(built20.relationPages).toBe(1);
    expect(built20.supportPages).toBe(2);
    expect(built20.pageCount).toBe(3);
    expect(built20.embeddedSupportsCount).toBe(20);

    // 10-line relation produces 1 relation sheet + 1 support sheet = 2 sheets
    const built10 = buildRelacionCobrosPdfDocument({
      vendedor: 'MARIA BRICEÑO',
      ruta: 'Ruta María Briceño',
      pagos: pagos20.slice(0, 10),
      esHistorial: true,
      relacionId: 'rel-hist-sample'
    });
    expect(built10.relationPages).toBe(1);
    expect(built10.supportPages).toBe(1);
    expect(built10.pageCount).toBe(2);
  });

  it('validates OCR receipt extraction accuracy under concurrent 12-receipt burst without confusing invoice FACT numbers with bank references', async () => {
    // Verify deterministic guard against WhatsApp caption "CANC. FACT. 487654"
    const captionSample = parseVenezuelanReceiptText(
      'CANC. FACT. 487654 CODIZULCA\nBanco Mercantil\nFecha: 01/12/2026\nMonto: Bs. 223.354,00\nNro. de Referencia: 0047900041061'
    );
    expect(captionSample.referencia).toBe('0047900041061');
    expect(captionSample.monto_bs).toBe(223354);
    expect(captionSample.banco).toContain('Mercantil');

    // Fire 12 concurrent /api/ocr requests on digital Venezuelan bank receipt PDFs across multiple banks
    const banks = [
      { banco: 'BBVA Provincial', cuenta: '0108*****40*****7396', ref: '000012723', monto: '48.742,49', num: 48742.49 },
      { banco: 'Banesco', cuenta: '0134*****12*****8821', ref: '3636287516', monto: '125.400,50', num: 125400.5 },
      { banco: 'Banco de Venezuela', cuenta: '0102*****99*****4410', ref: '059130934837', monto: '55.712,72', num: 55712.72 },
      { banco: 'BNC (Banco Nacional de Crédito)', cuenta: '0191*****33*****1102', ref: '102128182', monto: '356.471,70', num: 356471.7 }
    ];

    const ocrBurst = Array.from({ length: 12 }, (_, idx) => {
      const b = banks[idx % banks.length];
      const pdfB64 = makeDigitalReceiptPdfBase64({
        banco: b.banco,
        referencia: b.ref,
        montoFormatted: b.monto,
        fechaDisplay: '01/12/2026',
        cuenta: b.cuenta
      });
      return fetch(`${BASE_URL}/api/ocr`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${vendorToken}`
        },
        body: JSON.stringify({
          imageBase64: pdfB64,
          mimeType: 'application/pdf',
          fileName: `comprobante_${idx + 1}.pdf`
        })
      }).then(async (r) => ({ status: r.status, body: await r.json(), expected: b }));
    });

    const results = await Promise.all(ocrBurst);
    for (const res of results) {
      expect(res.status).toBe(200);
      expect(res.body.legible).toBe(true);
      expect(res.body.referencia).toBe(res.expected.ref);
      expect(Number(res.body.monto_bs)).toBeCloseTo(res.expected.num, 2);
      expect(res.body.fecha_iso).toBe('2026-12-01');
    }
  }, 25_000);

  it('survives stepped stress bursts (40 concurrent cobros + 10 concurrent 20-line relations = 200 lines), blocks deletion by vendors, and preserves 100% of history after browser storage wipe', async () => {
    const runTag = `${Date.now()}`;
    const qaVendorToken = jwt.sign(
      { username: 'QA STRESS RUNNER', role: 'VENDEDOR', vendorId: '999', sucursal: 'OCCIDENTE' },
      JWT_SECRET,
      { expiresIn: '1h' }
    );

    // 1. Reject relation with > 20 lines (strict format enforcement)
    const over20Res = await fetch(`${BASE_URL}/api/cobros/relaciones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${qaVendorToken}`
      },
      body: JSON.stringify({
        id: `rel-qa-stress-over20-${runTag}`,
        vendedor: 'QA STRESS RUNNER',
        pagos: Array.from({ length: 21 }, (_, i) => ({ id: `p-${i}`, monto: 100, referencia: `10000${i}` }))
      })
    });
    expect(over20Res.status).toBe(400);

    // 2. Burst 1: 40 concurrent individual cobros synced simultaneously
    const cobroBurst = Array.from({ length: 40 }, (_, i) => {
      const pid = `pago-qa-stress-${runTag}-${i + 1}`;
      return fetch(`${BASE_URL}/api/cobros/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${qaVendorToken}`
        },
        body: JSON.stringify({
          id: pid,
          vendedor: 'QA STRESS RUNNER',
          ruta: 'Ruta QA Stress',
          metodo_pago: 'Pago Móvil',
          banco: 'Banco de Venezuela',
          monto: 10000 + i * 25.5,
          referencia: `998877${String(i + 1).padStart(3, '0')}`,
          fecha_pago: '2026-12-01',
          titular: `CLIENTE STRESS ${i + 1}`,
          rif: 'J-40000001-1',
          tasa: 48.5,
          codigo_cliente: `10${i + 1}`,
          nombre_cliente: `COMERCIAL STRESS ${i + 1}`,
          factura: `F-${i + 1}`,
          fileDataUrl: TINY_PNG_DATA_URL,
          fileMimeType: 'image/png'
        })
      }).then(async (r) => ({ status: r.status, json: await r.json() }));
    });

    const cobroResponses = await Promise.all(cobroBurst);
    expect(cobroResponses.every((r) => r.status === 200)).toBe(true);
    const sampleSyncedUrl = cobroResponses[0]?.json?.comprobante_url || 'https://codizulca.local/soporte-qa.png';

    // 3. Burst 2: 10 concurrent 20-line relations archived simultaneously (200 total payment lines)
    const relationIdsBatch: string[] = [];
    const relBurst = Array.from({ length: 10 }, (_, rIdx) => {
      const relId = `rel-qa-stress-${runTag}-b${rIdx + 1}`;
      relationIdsBatch.push(relId);
      createdTestRelIds.push(relId);

      const pagos20 = Array.from({ length: 20 }, (__, pIdx) => ({
        id: rIdx < 2 ? `pago-qa-stress-${runTag}-${rIdx * 20 + pIdx + 1}` : `pago-qa-stress-rel-${runTag}-${rIdx + 1}-${pIdx + 1}`,
        vendedor: 'QA STRESS RUNNER',
        ruta: 'Ruta QA Stress',
        metodo_pago: 'Transferencia',
        banco: pIdx % 2 === 0 ? 'BBVA Provincial' : 'Banesco',
        monto: 25000 + rIdx * 100 + pIdx,
        referencia: `7766${String(rIdx + 1).padStart(2, '0')}${String(pIdx + 1).padStart(2, '0')}`,
        fecha_pago: '2026-12-01',
        titular: `EMPRESA LOTE ${rIdx + 1}-${pIdx + 1}`,
        rif: 'J-31234567-8',
        tasa: 48.5,
        codigo_cliente: `20${pIdx + 1}`,
        nombre_cliente: `CLIENTE HISTORIAL ${rIdx + 1}-${pIdx + 1}`,
        factura: `FAC-${rIdx + 1}-${pIdx + 1}`,
        comprobante_url: sampleSyncedUrl,
        fileMimeType: 'image/png'
      }));

      return fetch(`${BASE_URL}/api/cobros/relaciones`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${qaVendorToken}`
        },
        body: JSON.stringify({
          id: relId,
          fecha: new Date(Date.now() + rIdx * 1000).toISOString(),
          vendedor: 'QA STRESS RUNNER',
          ruta: 'Ruta QA Stress',
          pagos: pagos20
        })
      });
    });

    const relResponses = await Promise.all(relBurst);
    expect(relResponses.every((r) => r.status === 200)).toBe(true);

    // 4. Simulate complete browser localStorage/IndexedDB wipe -> fetch fresh from GET /api/cobros/relaciones
    const historyRes = await fetch(`${BASE_URL}/api/cobros/relaciones?vendedor=${encodeURIComponent('QA STRESS RUNNER')}&includeQaStress=true`, {
      headers: { Authorization: `Bearer ${qaVendorToken}` }
    });
    expect(historyRes.status).toBe(200);
    const historyJson: any = await historyRes.json();
    expect(historyJson.success).toBe(true);

    const recoveredIds = new Set((historyJson.relaciones || []).map((r: any) => r.id));
    for (const expectedId of relationIdsBatch) {
      expect(recoveredIds.has(expectedId)).toBe(true);
      const foundRel = historyJson.relaciones.find((r: any) => r.id === expectedId);
      expect(foundRel.pagos.length).toBe(20);
      expect(foundRel.cantidadPagos).toBe(20);

      // Re-building PDF from recovered historical relation produces exact 3 sheets (1 relation + 2x10 supports)
      const reExportedPdf = buildRelacionCobrosPdfDocument({
        vendedor: foundRel.vendedor,
        ruta: foundRel.ruta,
        fechaIso: foundRel.fecha,
        pagos: foundRel.pagos,
        esHistorial: true,
        relacionId: foundRel.id
      });
      expect(reExportedPdf.pageCount).toBe(3);
      expect(reExportedPdf.relationPages).toBe(1);
      expect(reExportedPdf.supportPages).toBe(2);
    }

    // 5. Verify non-test real relation IDs CANNOT be deleted by a VENDEDOR (403 Forbidden)
    const deleteRealAttempt = await fetch(`${BASE_URL}/api/cobros/relaciones/rel-real-immutable-record`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${qaVendorToken}` }
    });
    expect(deleteRealAttempt.status).toBe(403);

    // 6. Verify real cloud historical recovery works for accented vendors (e.g. Ángel Navarro -> _ngel_Navarro)
    const angelToken = jwt.sign(
      { username: 'ANGEL NAVARRO', role: 'VENDEDOR', vendorId: '48', sucursal: 'OCCIDENTE' },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    const angelHistRes = await fetch(`${BASE_URL}/api/cobros/relaciones`, {
      headers: { Authorization: `Bearer ${angelToken}` }
    });
    expect(angelHistRes.status).toBe(200);
    const angelHistJson: any = await angelHistRes.json();
    expect(angelHistJson.success).toBe(true);
    for (const rel of angelHistJson.relaciones || []) {
      expect(rel.pagos.length).toBeLessThanOrEqual(20);
    }
  }, 55_000);
});
