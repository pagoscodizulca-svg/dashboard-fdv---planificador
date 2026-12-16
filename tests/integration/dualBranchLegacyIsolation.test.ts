import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import jwt from 'jsonwebtoken';
import { spawn, ChildProcess } from 'child_process';
import { getNextAvailableBookingDate } from '../../src/services/degustacionesService';

/**
 * ============================================================================
 * INTEGRACIÓN DUAL-BRANCH (OCCIDENTE + CENTRO/VALENCIA) EN ESQUEMA LEGACY + AISLAMIENTO ESTRICTO
 * ============================================================================
 * Simula la instancia actual de Supabase (`public.degustaciones` SIN columna `sucursal`)
 * y valida extremo a extremo:
 * 1. Envíos tanto de OCCIDENTE (Zulia) como de CENTRO (Valencia) persisten sin bloqueo (200)
 *    y llegan íntegros al puente exclusivo `https://trade-marketing-qi6j.onrender.com/promotoras`
 *    etiquetados con `(OCCIDENTE)` y `(CENTRO)`.
 * 2. Aislamiento bidireccional estricto:
 *    - Perfil CENTRO jamás ve datos de OCCIDENTE (degustaciones, activación, volumen, metas, cobros, relaciones)
 *      y recibe HTTP 403 ante cualquier intento de cruce (`?sucursal=OCCIDENTE`, `X-Active-Sucursal`, PUT/DELETE).
 *    - Perfil OCCIDENTE jamás ve datos de CENTRO y recibe HTTP 403 ante cualquier intento de cruce.
 * 3. Ráfaga concurrente dual-branch (12 OCCIDENTE + 12 CENTRO simultáneas): 24/24 persistidas,
 *    12 en pestaña OCCIDENTE, 12 en pestaña CENTRO y 24/24 en Trade Marketing Bridge.
 */
describe('Integration: Dual-Branch (OCCIDENTE + CENTRO/Valencia) Legacy Schema + Strict Bidirectional Isolation', () => {
  const TEST_JWT_SECRET = 'dual-branch-isolation-test-jwt-secret-2026-32chars!';
  let mockLegacySupabase: http.Server | null = null;
  let mockLegacySupabaseUrl = '';
  let fdvServer: ChildProcess | null = null;
  let fdvBaseUrl = '';

  const legacyDegustacionesDb = new Map<string, any>();
  const createdDegIds: string[] = [];

  let adminToken = '';
  let centroVendorToken = '';
  let occidenteVendorToken = '';

  beforeAll(async () => {
    // 1. Mock PostgREST que simula exactamente el esquema actual sin columna `sucursal` en `degustaciones`
    mockLegacySupabase = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');

      const readBody = (): Promise<any> =>
        new Promise((resolve) => {
          let raw = '';
          req.on('data', (c) => (raw += c));
          req.on('end', () => {
            try {
              resolve(raw ? JSON.parse(raw) : {});
            } catch {
              resolve({});
            }
          });
        });

      if (urlObj.pathname === '/rest/v1/degustaciones') {
        // Si la query filtra por sucursal -> PGRST204 exacto como en producción actual
        if (urlObj.searchParams.has('sucursal')) {
          res.statusCode = 400;
          res.end(
            JSON.stringify({
              code: '42703',
              message: 'column degustaciones.sucursal does not exist'
            })
          );
          return;
        }

        if (req.method === 'GET') {
          const idParam = urlObj.searchParams.get('id');
          let rows = Array.from(legacyDegustacionesDb.values());
          if (idParam && idParam.startsWith('eq.')) {
            const targetId = idParam.slice(3);
            rows = rows.filter((r) => String(r.id) === targetId);
          }
          const accept = String(req.headers.accept || '');
          if (accept.includes('vnd.pgrst.object+json')) {
            if (rows.length === 0) {
              res.statusCode = 200;
              res.end('null');
            } else {
              res.statusCode = 200;
              res.end(JSON.stringify(rows[0]));
            }
            return;
          }
          res.statusCode = 200;
          res.end(JSON.stringify(rows));
          return;
        }

        if (req.method === 'POST') {
          readBody().then((body) => {
            const items = Array.isArray(body) ? body : [body];
            for (const row of items) {
              if ('sucursal' in row) {
                res.statusCode = 400;
                res.end(
                  JSON.stringify({
                    code: 'PGRST204',
                    message: "Could not find the 'sucursal' column of 'degustaciones' in the schema cache"
                  })
                );
                return;
              }
            }
            for (const row of items) {
              if (row?.id) legacyDegustacionesDb.set(String(row.id), { ...row });
            }
            res.statusCode = 201;
            res.end(JSON.stringify(items));
          });
          return;
        }

        if (req.method === 'PATCH') {
          readBody().then((body) => {
            if ('sucursal' in body) {
              res.statusCode = 400;
              res.end(
                JSON.stringify({
                  code: 'PGRST204',
                  message: "Could not find the 'sucursal' column of 'degustaciones' in the schema cache"
                })
              );
              return;
            }
            const idParam = urlObj.searchParams.get('id') || '';
            const targetId = idParam.startsWith('eq.') ? idParam.slice(3) : '';
            const existing = legacyDegustacionesDb.get(targetId);
            if (existing) {
              const updated = { ...existing, ...body };
              legacyDegustacionesDb.set(targetId, updated);
              res.statusCode = 200;
              res.end(JSON.stringify([updated]));
            } else {
              res.statusCode = 200;
              res.end(JSON.stringify([]));
            }
          });
          return;
        }

        if (req.method === 'DELETE') {
          const idParam = urlObj.searchParams.get('id') || '';
          const targetId = idParam.startsWith('eq.') ? idParam.slice(3) : '';
          legacyDegustacionesDb.delete(targetId);
          res.statusCode = 200;
          res.end(JSON.stringify([]));
          return;
        }
      }

      // Simular tablas maestras aún inexistentes (PGRST205) como en producción actual
      if (urlObj.pathname.startsWith('/rest/v1/')) {
        res.statusCode = 404;
        res.end(JSON.stringify({ code: 'PGRST205', message: 'Could not find the table in the schema cache' }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not Found' }));
    });

    await new Promise<void>((resolve) => {
      mockLegacySupabase!.listen(0, '127.0.0.1', () => {
        const addr = mockLegacySupabase!.address() as any;
        mockLegacySupabaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const fdvPort = 3054;
    fdvBaseUrl = `http://127.0.0.1:${fdvPort}`;
    fdvServer = spawn('node', ['dist/server.cjs'], {
      env: {
        ...process.env,
        PORT: String(fdvPort),
        JWT_SECRET: TEST_JWT_SECRET,
        SUPABASE_URL: mockLegacySupabaseUrl,
        SUPABASE_SERVICE_ROLE_KEY: 'mock-legacy-service-key',
        TRADE_SUPABASE_URL: '',
        TRADE_SUPABASE_ANON_KEY: '',
        TRADE_SUPABASE_SERVICE_ROLE_KEY: '',
        TRADE_STRICT_SUCURSAL: 'false',
        TRADE_MARKETING_API_URL: '',
        GERENCIA_TRADE_API_URL: '',
        GERENCIA_UTERIO_SURVEYS_URL: '',
        GERENCIA_UTERIO_ANON_KEY: '',
        GERENCIA_SUPABASE_SURVEYS_URL: '',
        GERENCIA_SUPABASE_ANON_KEY: '',
        GOOGLE_SCRIPT_WEBHOOK_URL: ''
      },
      stdio: 'ignore'
    });

    let healthy = false;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const h = await fetch(`${fdvBaseUrl}/api/health`);
        if (h.ok) {
          healthy = true;
          break;
        }
      } catch {}
    }
    if (!healthy) throw new Error('FDV dual-branch test server failed to start on port 3054');

    // Emitir JWTs firmados para ADMIN, Vendedor CENTRO (Valencia) y Vendedor OCCIDENTE (Zulia)
    adminToken = jwt.sign(
      { username: 'ADMIN', role: 'ADMIN', vendorId: 'ADMIN', sucursal: 'OCCIDENTE' },
      TEST_JWT_SECRET,
      { expiresIn: '1h' }
    );
    centroVendorToken = jwt.sign(
      {
        username: 'VENDEDOR VALENCIA 01',
        role: 'VENDEDOR',
        vendorId: 'VAL-01',
        ruta: 'VALENCIA NORTE',
        sucursal: 'CENTRO'
      },
      TEST_JWT_SECRET,
      { expiresIn: '1h' }
    );
    occidenteVendorToken = jwt.sign(
      {
        username: 'OSCAR ORTIZ',
        role: 'VENDEDOR',
        vendorId: 'OCC-01',
        ruta: 'OSCAR ORTIZ',
        sucursal: 'OCCIDENTE'
      },
      TEST_JWT_SECRET,
      { expiresIn: '1h' }
    );
  }, 25000);

  afterAll(async () => {
    try {
      for (const id of createdDegIds) {
        await fetch(`${fdvBaseUrl}/api/degustaciones/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${adminToken}` }
        }).catch(() => {});
      }
    } catch {}
    if (fdvServer) {
      fdvServer.kill();
      fdvServer = null;
    }
    if (mockLegacySupabase) {
      await new Promise<void>((resolve) => mockLegacySupabase!.close(() => resolve()));
      mockLegacySupabase = null;
    }
  });

  it('persists BOTH OCCIDENTE and CENTRO (Valencia) tastings on legacy schema, routes both to Trade Marketing Bridge with region tags, and enforces strict bidirectional isolation', async () => {
    const bookingDate = getNextAvailableBookingDate();
    const occId = `deg-dual-occ-${Date.now()}`;
    const cenId = `deg-dual-cen-${Date.now()}`;
    createdDegIds.push(occId, cenId);

    // 1. Vendedor OCCIDENTE agenda degustación en Zulia
    const occCreate = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${occidenteVendorToken}`,
        'X-Active-Sucursal': 'OCCIDENTE'
      },
      body: JSON.stringify({
        id: occId,
        sucursal: 'OCCIDENTE',
        clienteCodigo: 'ZUL-101',
        clienteNombre: 'SUPERMERCADO ZULIA MARACAIBO',
        vendedorNombre: 'OSCAR ORTIZ',
        vendedorId: 'OCC-01',
        ruta: 'OSCAR ORTIZ',
        fecha: bookingDate,
        turno: 'MAÑANA',
        productos: ['MORTADELA', 'ESPALDA'],
        kilosEstimados: 5,
        personasEstimadas: 150
      })
    });
    expect(occCreate.status).toBe(200);
    const occJson = await occCreate.json();
    expect(occJson.success).toBe(true);
    expect(occJson.data.sucursal).toBe('OCCIDENTE');
    expect(occJson.sync.supabaseDegustaciones).toBe(true);

    // 2. Vendedor CENTRO (Valencia) agenda degustación en Valencia SIN columna `sucursal` en BD
    const cenCreate = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${centroVendorToken}`,
        'X-Active-Sucursal': 'CENTRO'
      },
      body: JSON.stringify({
        id: cenId,
        sucursal: 'CENTRO',
        clienteCodigo: 'VAL-202',
        clienteNombre: 'HIPERMERCADO VALENCIA CARABOBO',
        vendedorNombre: 'VENDEDOR VALENCIA 01',
        vendedorId: 'VAL-01',
        ruta: 'VALENCIA NORTE',
        fecha: bookingDate,
        turno: 'TARDE',
        productos: ['PAVO', 'MORTADELA'],
        kilosEstimados: 6,
        personasEstimadas: 180
      })
    });
    expect(cenCreate.status).toBe(200);
    const cenJson = await cenCreate.json();
    expect(cenJson.success).toBe(true);
    expect(cenJson.data.sucursal).toBe('CENTRO');
    expect(cenJson.sync.supabaseDegustaciones).toBe(true);
    expect(legacyDegustacionesDb.has(occId)).toBe(true);
    expect(legacyDegustacionesDb.has(cenId)).toBe(true);

    // 3. AISLAMIENTO ESTRICTO: Perfil CENTRO solo ve CENTRO (0 de OCCIDENTE) y bloquea 403 cualquier cruce
    const cenListRes = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
      headers: { Authorization: `Bearer ${centroVendorToken}` }
    });
    expect(cenListRes.status).toBe(200);
    const cenListJson = await cenListRes.json();
    expect(cenListJson.sucursal).toBe('CENTRO');
    expect(cenListJson.data.some((d: any) => d.id === cenId)).toBe(true);
    expect(cenListJson.data.some((d: any) => d.id === occId)).toBe(false);
    expect(cenListJson.data.every((d: any) => d.sucursal === 'CENTRO')).toBe(true);

    // Bloqueos 403 para CENTRO intentando acceder o mutar OCCIDENTE
    const cenTamperGet = await fetch(`${fdvBaseUrl}/api/degustaciones?sucursal=OCCIDENTE`, {
      headers: { Authorization: `Bearer ${centroVendorToken}` }
    });
    expect(cenTamperGet.status).toBe(403);

    const cenTamperPut = await fetch(`${fdvBaseUrl}/api/degustaciones/${encodeURIComponent(occId)}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${centroVendorToken}`
      },
      body: JSON.stringify({ observaciones: 'Intento de cruce' })
    });
    expect(cenTamperPut.status).toBe(403);

    const cenTamperDel = await fetch(`${fdvBaseUrl}/api/degustaciones/${encodeURIComponent(occId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${centroVendorToken}` }
    });
    expect(cenTamperDel.status).toBe(403);

    // 4. AISLAMIENTO ESTRICTO: Perfil OCCIDENTE solo ve OCCIDENTE (0 de CENTRO) y bloquea 403 cualquier cruce
    const occListRes = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
      headers: { Authorization: `Bearer ${occidenteVendorToken}` }
    });
    expect(occListRes.status).toBe(200);
    const occListJson = await occListRes.json();
    expect(occListJson.sucursal).toBe('OCCIDENTE');
    expect(occListJson.data.some((d: any) => d.id === occId)).toBe(true);
    expect(occListJson.data.some((d: any) => d.id === cenId)).toBe(false);
    expect(occListJson.data.every((d: any) => d.sucursal === 'OCCIDENTE')).toBe(true);

    const occTamperGet = await fetch(`${fdvBaseUrl}/api/degustaciones?sucursal=CENTRO`, {
      headers: { Authorization: `Bearer ${occidenteVendorToken}` }
    });
    expect(occTamperGet.status).toBe(403);

    const occTamperDel = await fetch(`${fdvBaseUrl}/api/degustaciones/${encodeURIComponent(cenId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${occidenteVendorToken}` }
    });
    expect(occTamperDel.status).toBe(403);

    // 5. PUENTE EXCLUSIVO TRADE MARKETING (`/promotoras`): recibe AMBAS sedes etiquetadas con precisión
    const bridgeRes = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
      headers: { Origin: 'https://trade-marketing-qi6j.onrender.com', Accept: 'application/json' }
    });
    expect(bridgeRes.status).toBe(200);
    const bridgeJson = await bridgeRes.json();
    const occInBridge = bridgeJson.data.find((d: any) => d.id === occId);
    const cenInBridge = bridgeJson.data.find((d: any) => d.id === cenId);
    expect(occInBridge).toBeDefined();
    expect(cenInBridge).toBeDefined();
    expect(occInBridge.sucursal).toBe('OCCIDENTE');
    expect(occInBridge.ruta).toMatch(/\(OCCIDENTE\)/i);
    expect(cenInBridge.sucursal).toBe('CENTRO');
    expect(cenInBridge.ruta).toMatch(/\(CENTRO\)/i);

    // 6. Retorno bidireccional PUT desde Trade Marketing actualiza CENTRO sin perder su sucursal ni exponer [SEDE:CENTRO]
    const bridgePutCen = await fetch(`${fdvBaseUrl}/api/degustaciones/${encodeURIComponent(cenId)}`, {
      method: 'PUT',
      headers: {
        Origin: 'https://trade-marketing-qi6j.onrender.com',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        estado: 'APROBADA',
        promotoraAsignada: 'VALERIA VALENCIA',
        notasTradeMarketing: 'Aprobada para Valencia'
      })
    });
    expect(bridgePutCen.status).toBe(200);
    const bridgePutJson = await bridgePutCen.json();
    expect(bridgePutJson.sucursal).toBe('CENTRO');
    expect(bridgePutJson.data.estado).toBe('APROBADA');
    expect(bridgePutJson.data.notasTradeMarketing).toBe('Aprobada para Valencia');

    // Confirmar que tras la actualización desde Trade Marketing sigue visible SOLO en CENTRO y jamás en OCCIDENTE
    const cenAfterPut = await (
      await fetch(`${fdvBaseUrl}/api/degustaciones`, { headers: { Authorization: `Bearer ${centroVendorToken}` } })
    ).json();
    const occAfterPut = await (
      await fetch(`${fdvBaseUrl}/api/degustaciones`, { headers: { Authorization: `Bearer ${occidenteVendorToken}` } })
    ).json();
    const updatedCen = cenAfterPut.data.find((d: any) => d.id === cenId);
    expect(updatedCen).toBeDefined();
    expect(updatedCen.estado).toBe('APROBADA');
    expect(updatedCen.notasTradeMarketing).toBe('Aprobada para Valencia');
    expect(occAfterPut.data.some((d: any) => d.id === cenId)).toBe(false);
  });

  it('enforces strict CENTRO vs OCCIDENTE isolation on Cobros, Relaciones and Activacion/Volumen/Metas endpoints', async () => {
    // 1. Registrar 1 cobro en OCCIDENTE y 1 cobro en CENTRO
    const occCobroRes = await fetch(`${fdvBaseUrl}/api/cobros/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${occidenteVendorToken}`,
        'X-Active-Sucursal': 'OCCIDENTE'
      },
      body: JSON.stringify({
        id: `pago-occ-${Date.now()}`,
        vendedor: 'OSCAR ORTIZ',
        monto: 1200,
        referencia: '99887766',
        nombre_cliente: 'TIENDA ZULIA'
      })
    });
    expect(occCobroRes.status).toBe(200);

    const cenCobroRes = await fetch(`${fdvBaseUrl}/api/cobros/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${centroVendorToken}`,
        'X-Active-Sucursal': 'CENTRO'
      },
      body: JSON.stringify({
        id: `pago-cen-${Date.now()}`,
        vendedor: 'VENDEDOR VALENCIA 01',
        monto: 2400,
        referencia: '11223344',
        nombre_cliente: 'TIENDA VALENCIA'
      })
    });
    expect(cenCobroRes.status).toBe(200);

    // 2. Perfil CENTRO solo ve sus cobros (0 cobros de OCCIDENTE) y bloquea 403 si solicita sucursal=OCCIDENTE
    const cenCobrosGet = await fetch(`${fdvBaseUrl}/api/cobros`, {
      headers: { Authorization: `Bearer ${centroVendorToken}` }
    });
    expect(cenCobrosGet.status).toBe(200);
    const cenCobrosJson = await cenCobrosGet.json();
    expect(cenCobrosJson.cobros.every((c: any) => c.sucursal === 'CENTRO')).toBe(true);
    expect(cenCobrosJson.cobros.some((c: any) => c.referencia === '99887766')).toBe(false);

    const cenCobrosTamper = await fetch(`${fdvBaseUrl}/api/cobros?sucursal=OCCIDENTE`, {
      headers: { Authorization: `Bearer ${centroVendorToken}` }
    });
    expect(cenCobrosTamper.status).toBe(403);

    // 3. Perfil OCCIDENTE solo ve sus cobros (0 cobros de CENTRO)
    const occCobrosGet = await fetch(`${fdvBaseUrl}/api/cobros`, {
      headers: { Authorization: `Bearer ${occidenteVendorToken}` }
    });
    expect(occCobrosGet.status).toBe(200);
    const occCobrosJson = await occCobrosGet.json();
    expect(occCobrosJson.cobros.every((c: any) => c.sucursal === 'OCCIDENTE')).toBe(true);
    expect(occCobrosJson.cobros.some((c: any) => c.referencia === '11223344')).toBe(false);

    // 4. Datos comerciales de Occidente (activación, volumen, metas) jamás se filtran a perfiles CENTRO
    const [actCen, volCen, metasCen, actTamper] = await Promise.all([
      fetch(`${fdvBaseUrl}/api/data/activacion`, { headers: { Authorization: `Bearer ${centroVendorToken}` } }),
      fetch(`${fdvBaseUrl}/api/data/volumen`, { headers: { Authorization: `Bearer ${centroVendorToken}` } }),
      fetch(`${fdvBaseUrl}/api/data/metas-activacion`, { headers: { Authorization: `Bearer ${centroVendorToken}` } }),
      fetch(`${fdvBaseUrl}/api/data/activacion?sucursal=OCCIDENTE`, { headers: { Authorization: `Bearer ${centroVendorToken}` } })
    ]);
    expect(actCen.status).toBe(200);
    expect(await actCen.json()).toEqual([]);
    expect(volCen.status).toBe(200);
    expect(await volCen.json()).toEqual([]);
    expect(metasCen.status).toBe(200);
    expect(await metasCen.json()).toEqual([]);
    expect(actTamper.status).toBe(403);
  });

  it('handles concurrent dual-branch stress burst (12 OCCIDENTE + 12 CENTRO) with 100% delivery and 0 cross-leak', async () => {
    const bookingDate = getNextAvailableBookingDate();
    const runTag = Date.now().toString(36);
    const batchOccIds = Array.from({ length: 12 }, (_, i) => `deg-stress-occ-${runTag}-${i}`);
    const batchCenIds = Array.from({ length: 12 }, (_, i) => `deg-stress-cen-${runTag}-${i}`);
    createdDegIds.push(...batchOccIds, ...batchCenIds);

    const requests = [
      ...batchOccIds.map((id, idx) =>
        fetch(`${fdvBaseUrl}/api/degustaciones`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${occidenteVendorToken}`,
            'X-Active-Sucursal': 'OCCIDENTE'
          },
          body: JSON.stringify({
            id,
            sucursal: 'OCCIDENTE',
            clienteCodigo: `OCC-S-${idx}`,
            clienteNombre: `TIENDA ESTRES ZULIA ${idx}`,
            vendedorNombre: 'OSCAR ORTIZ',
            vendedorId: 'OCC-01',
            ruta: 'OSCAR ORTIZ',
            fecha: bookingDate,
            turno: idx % 2 === 0 ? 'MAÑANA' : 'TARDE',
            productos: ['MORTADELA'],
            kilosEstimados: 5,
            personasEstimadas: 150
          })
        })
      ),
      ...batchCenIds.map((id, idx) =>
        fetch(`${fdvBaseUrl}/api/degustaciones`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${centroVendorToken}`,
            'X-Active-Sucursal': 'CENTRO'
          },
          body: JSON.stringify({
            id,
            sucursal: 'CENTRO',
            clienteCodigo: `CEN-S-${idx}`,
            clienteNombre: `TIENDA ESTRES VALENCIA ${idx}`,
            vendedorNombre: 'VENDEDOR VALENCIA 01',
            vendedorId: 'VAL-01',
            ruta: 'VALENCIA SUR',
            fecha: bookingDate,
            turno: idx % 2 === 0 ? 'MAÑANA' : 'TARDE',
            productos: ['ESPALDA'],
            kilosEstimados: 5,
            personasEstimadas: 150
          })
        })
      )
    ];

    const responses = await Promise.all(requests);
    expect(responses.every((r) => r.status === 200)).toBe(true);

    // ADMIN pestaña OCCIDENTE ve los 12 de OCCIDENTE y 0 de CENTRO
    const adminOcc = await (
      await fetch(`${fdvBaseUrl}/api/degustaciones?sucursal=OCCIDENTE`, {
        headers: { Authorization: `Bearer ${adminToken}`, 'X-Active-Sucursal': 'OCCIDENTE' }
      })
    ).json();
    const foundOccInOccTab = adminOcc.data.filter((d: any) => batchOccIds.includes(d.id));
    const foundCenInOccTab = adminOcc.data.filter((d: any) => batchCenIds.includes(d.id));
    expect(foundOccInOccTab.length).toBe(12);
    expect(foundCenInOccTab.length).toBe(0);

    // ADMIN pestaña CENTRO ve los 12 de CENTRO y 0 de OCCIDENTE
    const adminCen = await (
      await fetch(`${fdvBaseUrl}/api/degustaciones?sucursal=CENTRO`, {
        headers: { Authorization: `Bearer ${adminToken}`, 'X-Active-Sucursal': 'CENTRO' }
      })
    ).json();
    const foundCenInCenTab = adminCen.data.filter((d: any) => batchCenIds.includes(d.id));
    const foundOccInCenTab = adminCen.data.filter((d: any) => batchOccIds.includes(d.id));
    expect(foundCenInCenTab.length).toBe(12);
    expect(foundOccInCenTab.length).toBe(0);

    // Puente Trade Marketing recibe los 24/24 con etiqueta regional exacta
    const bridgeAll = await (
      await fetch(`${fdvBaseUrl}/api/degustaciones`, {
        headers: { Origin: 'https://trade-marketing-qi6j.onrender.com', Accept: 'application/json' }
      })
    ).json();
    const bridgeOcc = bridgeAll.data.filter((d: any) => batchOccIds.includes(d.id));
    const bridgeCen = bridgeAll.data.filter((d: any) => batchCenIds.includes(d.id));
    expect(bridgeOcc.length).toBe(12);
    expect(bridgeCen.length).toBe(12);
    expect(bridgeOcc.every((d: any) => /\(OCCIDENTE\)/i.test(d.ruta))).toBe(true);
    expect(bridgeCen.every((d: any) => /\(CENTRO\)/i.test(d.ruta))).toBe(true);
  }, 20000);
});
