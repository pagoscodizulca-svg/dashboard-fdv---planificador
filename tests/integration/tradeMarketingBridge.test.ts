import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { spawn, ChildProcess } from 'child_process';
import { getNextAvailableBookingDate } from '../../src/services/degustacionesService';

/**
 * Validación de contrato end-to-end del puente FDV <-> Trade Marketing (https://trade-marketing-qi6j.onrender.com)
 * + Outbox de reintentos automáticos ante cold-start + deduplicación de surveys.
 */
describe('Integration: Trade Marketing Bridge (zi/Bi contract), Cold-Start Retry Outbox & Anti-Duplicate Surveys', () => {
  let mockWebhookServer: http.Server | null = null;
  let mockWebhookBaseUrl = '';
  let fdvServer: ChildProcess | null = null;
  let fdvBaseUrl = '';
  let adminToken = '';

  let webhookFailFirstN = 0;
  let webhookHitCount = 0;
  const webhookStore = new Map<string, any>();

  // Simula PostgREST /rest/v1/surveys para verificar anti-duplicados y ausencia de columna top-level `sucursal`
  const mockSurveys: Array<{ id: string; created_at: string; type: string; date: string; store: string; promoter: string; product: string; comments: string }> = [];
  let surveyTopLevelSucursalViolations = 0;
  let surveyDeletesCount = 0;

  const createdIds: string[] = [];

  beforeAll(async () => {
    mockWebhookServer = http.createServer((req, res) => {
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

      // Mock Gerencia / Trade Webhook (/api/degustaciones)
      if (urlObj.pathname === '/api/degustaciones' && req.method === 'GET') {
        res.statusCode = 200;
        res.end(JSON.stringify(Array.from(webhookStore.values())));
        return;
      }

      if (urlObj.pathname === '/api/degustaciones' && req.method === 'POST') {
        readBody().then((body) => {
          webhookHitCount++;
          if (webhookFailFirstN > 0) {
            webhookFailFirstN--;
            res.statusCode = 503;
            res.end(JSON.stringify({ error: 'Simulated Render cold start 503' }));
            return;
          }
          if (body?.id) webhookStore.set(String(body.id), body);
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, id: body?.id }));
        });
        return;
      }

      if (urlObj.pathname.startsWith('/api/degustaciones/') && req.method === 'DELETE') {
        const id = decodeURIComponent(urlObj.pathname.replace('/api/degustaciones/', ''));
        webhookStore.delete(id);
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true }));
        return;
      }

      // Mock PostgREST /rest/v1/surveys
      if (urlObj.pathname === '/rest/v1/surveys') {
        if (req.method === 'GET') {
          const commentsFilter = urlObj.searchParams.get('comments') || '';
          const m = commentsFilter.match(/like\.\*(.+)\*/);
          const needle = m ? decodeURIComponent(m[1]) : '';
          const matched = mockSurveys.filter((r) => !needle || r.comments.includes(needle));
          res.statusCode = 200;
          res.end(JSON.stringify(matched));
          return;
        }
        if (req.method === 'POST') {
          readBody().then((body) => {
            if ('sucursal' in body) {
              surveyTopLevelSucursalViolations++;
              res.statusCode = 400;
              res.end(JSON.stringify({ code: 'PGRST204', message: "Could not find the 'sucursal' column of 'surveys'" }));
              return;
            }
            const row = {
              id: `srv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              created_at: new Date().toISOString(),
              ...body
            };
            mockSurveys.push(row);
            res.statusCode = 201;
            res.end(JSON.stringify([row]));
          });
          return;
        }
        if (req.method === 'PATCH') {
          const idEq = (urlObj.searchParams.get('id') || '').replace(/^eq\./, '');
          readBody().then((body) => {
            if ('sucursal' in body) {
              surveyTopLevelSucursalViolations++;
              res.statusCode = 400;
              res.end(JSON.stringify({ code: 'PGRST204', message: "Could not find the 'sucursal' column of 'surveys'" }));
              return;
            }
            const idx = mockSurveys.findIndex((r) => r.id === idEq);
            if (idx >= 0) {
              mockSurveys[idx] = { ...mockSurveys[idx], ...body };
              res.statusCode = 200;
              res.end(JSON.stringify([mockSurveys[idx]]));
            } else {
              res.statusCode = 200;
              res.end(JSON.stringify([]));
            }
          });
          return;
        }
        if (req.method === 'DELETE') {
          const idEq = (urlObj.searchParams.get('id') || '').replace(/^eq\./, '');
          const commentsFilter = urlObj.searchParams.get('comments') || '';
          const m = commentsFilter.match(/like\.\*(.+)\*/);
          const needle = m ? decodeURIComponent(m[1]) : '';
          for (let i = mockSurveys.length - 1; i >= 0; i--) {
            if ((idEq && mockSurveys[i].id === idEq) || (needle && mockSurveys[i].comments.includes(needle))) {
              mockSurveys.splice(i, 1);
              surveyDeletesCount++;
            }
          }
          res.statusCode = 200;
          res.end(JSON.stringify([]));
          return;
        }
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    await new Promise<void>((resolve) => {
      mockWebhookServer!.listen(0, '127.0.0.1', () => {
        const addr = mockWebhookServer!.address() as any;
        mockWebhookBaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const fdvPort = 3049;
    fdvBaseUrl = `http://127.0.0.1:${fdvPort}`;
    fdvServer = spawn('node', ['dist/server.cjs'], {
      env: {
        ...process.env,
        PORT: String(fdvPort),
        // Aislar DB primaria a memoria en esta suite (sin tocar Supabase real)
        SUPABASE_URL: '',
        SUPABASE_SERVICE_ROLE_KEY: '',
        TRADE_SUPABASE_URL: '',
        TRADE_SUPABASE_ANON_KEY: '',
        TRADE_SUPABASE_SERVICE_ROLE_KEY: '',
        TRADE_MARKETING_API_URL: `${mockWebhookBaseUrl}/api/degustaciones`,
        GERENCIA_TRADE_API_URL: `${mockWebhookBaseUrl}/api/degustaciones`,
        GERENCIA_UTERIO_SURVEYS_URL: `${mockWebhookBaseUrl}/rest/v1/surveys`,
        GERENCIA_UTERIO_ANON_KEY: 'test-mock-uterio-key',
        GERENCIA_SUPABASE_SURVEYS_URL: '',
        GERENCIA_SUPABASE_ANON_KEY: '',
        GOOGLE_SCRIPT_WEBHOOK_URL: '',
        SYNC_SECRET_TOKEN: 'bridge-test-secret-token-2026',
        TRADE_SYNC_OUTBOX_BASE_DELAY_MS: '250',
        TRADE_SYNC_OUTBOX_INTERVAL_MS: '200'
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
    if (!healthy) throw new Error('FDV test server failed to start on port 3049');

    const loginRes = await fetch(`${fdvBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ADMIN', password: process.env.ADMIN_PASSWORD || '123' })
    });
    const loginJson = await loginRes.json();
    expect(loginRes.ok).toBe(true);
    adminToken = loginJson.token;
  }, 25000);

  afterAll(async () => {
    try {
      for (const id of createdIds) {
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
    if (mockWebhookServer) {
      await new Promise<void>((resolve) => mockWebhookServer!.close(() => resolve()));
      mockWebhookServer = null;
    }
  });

  it('blocks unauthenticated and untrusted origins with 401 while authorizing https://trade-marketing-qi6j.onrender.com (GET zi + PUT Bi)', async () => {
    const bookingDate = getNextAvailableBookingDate();
    const degId = `deg-bridge-${Date.now()}`;
    createdIds.push(degId);

    // 1. Crear degustación vía FDV autenticado
    const createRes = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
        'X-Active-Sucursal': 'OCCIDENTE'
      },
      body: JSON.stringify({
        id: degId,
        sucursal: 'OCCIDENTE',
        clienteCodigo: 'PDV-01',
        clienteNombre: 'SUPERMERCADO PUENTE TRADE QA',
        vendedorNombre: 'MARIA BRICEÑO',
        vendedorId: '1',
        ruta: 'MARACAIBO NORTE',
        fecha: bookingDate,
        turno: 'MAÑANA',
        hora: '09:00 AM - 01:00 PM',
        productos: ['MORTADELA', 'ESPALDA'],
        kilosEstimados: 6,
        personasEstimadas: 150,
        requierePromotora: true,
        materialPop: true,
        contactoPunto: 'Gerente Tienda',
        telefonoContacto: '04141112233',
        observaciones: 'Prueba contrato Trade Marketing'
      })
    });
    expect(createRes.status).toBe(200);
    const createJson = await createRes.json();
    expect(createJson.success).toBe(true);
    expect(createJson.sync.tradeMarketingWebhook.ok).toBe(true);
    expect(createJson.sync.uterioSurveys).toBe(true);
    expect(createJson.sync.allConfiguredOk).toBe(true);
    expect(surveyTopLevelSucursalViolations).toBe(0);

    // 2. Peticiones sin token ni origen autorizado -> 401
    const noAuthGet = await fetch(`${fdvBaseUrl}/api/degustaciones`);
    expect(noAuthGet.status).toBe(401);

    const evilOriginGet = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
      headers: { Origin: 'https://evil-attacker.example.com' }
    });
    expect(evilOriginGet.status).toBe(401);

    // 3. Pull exacto de trade-marketing-qi6j.onrender.com (función zi())
    const tmGet = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
      headers: {
        Origin: 'https://trade-marketing-qi6j.onrender.com',
        Accept: 'application/json'
      }
    });
    expect(tmGet.status).toBe(200);
    expect(tmGet.headers.get('access-control-allow-origin')).toBe('https://trade-marketing-qi6j.onrender.com');
    expect(tmGet.headers.get('x-trade-bridge')).toBe('active');
    const tmGetJson = await tmGet.json();
    expect(tmGetJson.success).toBe(true);
    expect(tmGetJson.bridge).toBe(true);
    const foundInPull = tmGetJson.data.find((d: any) => d.id === degId);
    expect(foundInPull).toBeDefined();
    expect(foundInPull.clienteNombre).toBe('SUPERMERCADO PUENTE TRADE QA');
    expect(foundInPull.sucursal).toBe('OCCIDENTE');

    // 4. Retorno de estado exacto desde trade-marketing-qi6j.onrender.com (función Bi())
    const tmPut = await fetch(`${fdvBaseUrl}/api/degustaciones/${encodeURIComponent(degId)}`, {
      method: 'PUT',
      headers: {
        Origin: 'https://trade-marketing-qi6j.onrender.com',
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        estado: 'APROBADA',
        promotoraAsignada: 'KARLA MENDEZ',
        notasTradeMarketing: 'Aprobada en Trade Marketing. Promotora asignada: KARLA MENDEZ.',
        clienteNombre: 'INTENTO DE CAMBIAR TIENDA DEBE IGNORARSE',
        updatedAt: new Date().toISOString()
      })
    });
    expect(tmPut.status).toBe(200);
    const tmPutJson = await tmPut.json();
    expect(tmPutJson.success).toBe(true);
    expect(tmPutJson.data.estado).toBe('APROBADA');
    expect(tmPutJson.data.promotoraAsignada).toBe('KARLA MENDEZ');
    // El puente JAMÁS puede alterar datos comerciales origen (clienteNombre intacto)
    expect(tmPutJson.data.clienteNombre).toBe('SUPERMERCADO PUENTE TRADE QA');

    // 5. Puente rechaza IDs inexistentes (404) y estados inválidos (400)
    const missingPut = await fetch(`${fdvBaseUrl}/api/degustaciones/deg-no-existe-999`, {
      method: 'PUT',
      headers: {
        Origin: 'https://trade-marketing-qi6j.onrender.com',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ estado: 'APROBADA' })
    });
    expect(missingPut.status).toBe(404);

    const badStatePut = await fetch(`${fdvBaseUrl}/api/degustaciones/${encodeURIComponent(degId)}`, {
      method: 'PUT',
      headers: {
        Origin: 'https://trade-marketing-qi6j.onrender.com',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ estado: 'ESTADO_INVALIDO_XYZ' })
    });
    expect(badStatePut.status).toBe(400);

    // 6. X-Sync-Token server-to-server también está autorizado
    const tokenGet = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
      headers: { 'X-Sync-Token': 'bridge-test-secret-token-2026' }
    });
    expect(tokenGet.status).toBe(200);

    // 7. Verificar que el puente jamás expone vendedorId='ADMIN' (que el filtro xa() de /promotoras descartaría)
    const adminDegId = `deg-admin-safe-${Date.now()}`;
    createdIds.push(adminDegId);
    const adminCreate = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
        'X-Active-Sucursal': 'OCCIDENTE'
      },
      body: JSON.stringify({
        id: adminDegId,
        sucursal: 'OCCIDENTE',
        clienteCodigo: 'PDV-ADM',
        clienteNombre: 'ABASTO PRUEBA ADMIN',
        vendedorNombre: 'ADMIN',
        vendedorId: 'ADMIN',
        ruta: 'RUTA OCCIDENTE 01',
        fecha: bookingDate,
        turno: 'MAÑANA',
        productos: ['MORTADELA'],
        kilosEstimados: 2,
        personasEstimadas: 150,
        requierePromotora: true,
        materialPop: true
      })
    });
    expect(adminCreate.status).toBe(200);
    const tmAfterAdmin = await (
      await fetch(`${fdvBaseUrl}/api/degustaciones`, {
        headers: { Origin: 'https://trade-marketing-qi6j.onrender.com', Accept: 'application/json' }
      })
    ).json();
    const adminRowInBridge = tmAfterAdmin.data.find((d: any) => d.id === adminDegId);
    expect(adminRowInBridge).toBeDefined();
    expect(String(adminRowInBridge.vendedorId).toLowerCase()).not.toBe('admin');
    expect(String(adminRowInBridge.vendedorNombre).toLowerCase()).not.toBe('admin');

    // 8. Verificar protección regional Va(): tienda de OCCIDENTE con palabra "VARGAS" o "CENTRO" recibe etiqueta (OCCIDENTE) en ruta para jamás ocultarse en /promotoras
    const vargasId = `deg-vargas-occ-${Date.now()}`;
    createdIds.push(vargasId);
    const vargasCreate = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
        'X-Active-Sucursal': 'OCCIDENTE'
      },
      body: JSON.stringify({
        id: vargasId,
        sucursal: 'OCCIDENTE',
        clienteCodigo: 'PDV-VRG',
        clienteNombre: 'INVERSIONES Y DISTRIBUIDORA TORRES VARGAS,C.A',
        vendedorNombre: 'OSWALDO CHURIÓN',
        vendedorId: 'ALL_MY_ROUTES',
        ruta: 'ALL_MY_ROUTES',
        fecha: bookingDate,
        turno: 'MAÑANA',
        productos: ['MORTADELA'],
        kilosEstimados: 5,
        personasEstimadas: 150,
        requierePromotora: true,
        materialPop: true
      })
    });
    expect(vargasCreate.status).toBe(200);
    const tmAfterVargas = await (
      await fetch(`${fdvBaseUrl}/api/degustaciones`, {
        headers: { Origin: 'https://trade-marketing-qi6j.onrender.com', Accept: 'application/json' }
      })
    ).json();
    const vargasRow = tmAfterVargas.data.find((d: any) => d.id === vargasId);
    expect(vargasRow).toBeDefined();
    expect(vargasRow.ruta).toMatch(/\b(OCCIDENTE|ZULIA|MARACAIBO)\b/i);
    expect(String(vargasRow.ruta).toUpperCase()).not.toContain('ALL_MY_ROUTES');
    expect(String(vargasRow.vendedorId).toUpperCase()).not.toBe('ALL_MY_ROUTES');
  });

  it('queues failed deliveries during simulated Render 503 cold start and automatically retries until 100% delivered', async () => {
    const bookingDate = getNextAvailableBookingDate();
    const coldId = `deg-coldstart-${Date.now()}`;
    createdIds.push(coldId);

    // Simular 2 respuestas 503 consecutivas (cold start en el envío inicial; el 3er intento en outbox responde 200)
    webhookFailFirstN = 2;
    webhookHitCount = 0;

    const res = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
        'X-Active-Sucursal': 'OCCIDENTE'
      },
      body: JSON.stringify({
        id: coldId,
        sucursal: 'OCCIDENTE',
        clienteCodigo: 'PDV-CS',
        clienteNombre: 'TIENDA COLD START RECOVERY',
        vendedorNombre: 'OSCAR ORTIZ',
        vendedorId: '2',
        ruta: 'OSCAR ORTIZ',
        fecha: bookingDate,
        turno: 'TARDE',
        hora: '02:00 PM - 07:00 PM',
        productos: ['PAVO'],
        kilosEstimados: 5,
        personasEstimadas: 120,
        requierePromotora: true,
        materialPop: true
      })
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.sync.tradeMarketingWebhook.ok).toBe(false);
    expect(json.sync.queuedForRetry).toBe(true);
    expect(json.sync.failedChannels).toContain('tradeMarketingWebhook');

    // Esperar a que el worker de outbox reintente automáticamente y entregue 100%
    let delivered = false;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (webhookStore.has(`DEG-${coldId}`)) {
        delivered = true;
        break;
      }
    }
    expect(delivered).toBe(true);
    expect(webhookHitCount).toBeGreaterThanOrEqual(3);

    const statusRes = await fetch(`${fdvBaseUrl}/api/degustaciones/sync-status`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    expect(statusRes.status).toBe(200);
    const statusJson = await statusRes.json();
    expect(statusJson.pendingOutboxCount).toBe(0);
    expect(statusJson.totalRetriesSucceeded).toBeGreaterThanOrEqual(1);
  }, 15000);

  it('deduplicates pre-existing duplicate survey rows automatically on upsert', async () => {
    const bookingDate = getNextAvailableBookingDate();
    const dupId = `deg-dedup-${Date.now()}`;
    createdIds.push(dupId);

    // Pre-sembrar 2 filas duplicadas históricas en mockSurveys para el mismo dupId
    mockSurveys.push(
      {
        id: 'srv-dup-1',
        created_at: '2026-11-01T10:00:00.000Z',
        type: 'Degustacion',
        date: bookingDate,
        store: 'TIENDA DUPLICADA',
        promoter: 'Vendedor',
        product: 'MORTADELA',
        comments: JSON.stringify({ degustacionId: dupId, id: dupId })
      },
      {
        id: 'srv-dup-2',
        created_at: '2026-11-01T10:00:01.000Z',
        type: 'Degustacion',
        date: bookingDate,
        store: 'TIENDA DUPLICADA',
        promoter: 'Vendedor',
        product: 'MORTADELA',
        comments: JSON.stringify({ degustacionId: dupId, id: dupId })
      }
    );

    const res = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
        'X-Active-Sucursal': 'OCCIDENTE'
      },
      body: JSON.stringify({
        id: dupId,
        sucursal: 'OCCIDENTE',
        clienteCodigo: 'PDV-DUP',
        clienteNombre: 'TIENDA DUPLICADA',
        vendedorNombre: 'MARIA BRICEÑO',
        vendedorId: '1',
        ruta: 'MARACAIBO',
        fecha: bookingDate,
        turno: 'MAÑANA',
        productos: ['MORTADELA'],
        kilosEstimados: 5,
        personasEstimadas: 150,
        requierePromotora: true,
        materialPop: true
      })
    });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 250));
    const remainingForDup = mockSurveys.filter((r) => r.comments.includes(dupId));
    expect(remainingForDup.length).toBe(1);
    expect(surveyDeletesCount).toBeGreaterThanOrEqual(1);
  });
});
