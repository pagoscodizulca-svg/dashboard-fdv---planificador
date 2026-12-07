import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, ChildProcess } from 'child_process';
import { getNextAvailableBookingDate } from '../../src/services/degustacionesService';

/**
 * Prueba de estrés extremo sobre el enlace exclusivo:
 *   App Vendedores (FDV)  <--->  https://trade-marketing-qi6j.onrender.com/promotoras
 *
 * Valida bajo ráfagas concurrentes:
 *  - Warmup (1) -> Medio (20) -> Pico (50) envíos simultáneos de degustaciones
 *  - 10 clics paralelos con la misma X-Idempotency-Key (idempotencia estricta: 1 solo registro)
 *  - 30 lecturas paralelas simulando https://trade-marketing-qi6j.onrender.com (función zi() + parser gi() + filtros xa()/Va())
 *  - 20 aprobaciones bidireccionales paralelas desde https://trade-marketing-qi6j.onrender.com (función Bi() -> PUT)
 *  - Cero tráfico a otros destinos externos (GERENCIA_TRADE_API_URL y UTERIO vacíos por defecto)
 *  - Teardown verificado (0 residuos)
 */
describe('Stress QA: Exclusive Trade Marketing (/promotoras) Sync Under High Concurrency', () => {
  let fdvServer: ChildProcess | null = null;
  let fdvBaseUrl = '';
  let adminToken = '';
  const createdIds: string[] = [];

  const TM_ORIGIN = 'https://trade-marketing-qi6j.onrender.com';

  // Réplica exacta de los filtros xa() y gi() del bundle en producción de /promotoras
  const EXCLUDED_NAMES = new Set(['test', 'prueba', 'demo']);
  function passesPromotorasPipeline(raw: any): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const id = String(raw.id || '').trim();
    const fecha = String(raw.fecha || '').trim();
    if (!id || !/^\d{4}-\d{2}-\d{2}/.test(fecha)) return false;
    const creatorId = String(raw.vendedorId || raw.vendedorNombre || '').trim().toLowerCase();
    if (!creatorId || creatorId === 'admin' || EXCLUDED_NAMES.has(creatorId)) return false;
    const store = String(raw.clienteNombre || '').trim().toLowerCase();
    if (!store || store === 'supermercado a' || store === 'abasto b') return false;
    return true;
  }

  function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(2));
  }

  beforeAll(async () => {
    const port = 3053;
    fdvBaseUrl = `http://127.0.0.1:${port}`;
    fdvServer = spawn('node', ['dist/server.cjs'], {
      env: {
        ...process.env,
        PORT: String(port),
        // Base de datos aislada en memoria (cero contaminación en Supabase de producción)
        // Sin variables de otros endpoints externos para validar enrutamiento exclusivo a /promotoras
        SUPABASE_URL: '',
        SUPABASE_SERVICE_ROLE_KEY: '',
        TRADE_SUPABASE_URL: '',
        TRADE_SUPABASE_ANON_KEY: '',
        TRADE_SUPABASE_SERVICE_ROLE_KEY: '',
        GERENCIA_UTERIO_ANON_KEY: '',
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
    if (!healthy) throw new Error('FDV server did not become healthy on port 3053');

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
      for (let i = 0; i < createdIds.length; i += 10) {
        await Promise.all(
          createdIds.slice(i, i + 10).map((id) =>
            fetch(`${fdvBaseUrl}/api/degustaciones/${encodeURIComponent(id)}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${adminToken}` }
            }).catch(() => {})
          )
        );
      }
    } catch {}
    if (fdvServer) {
      fdvServer.kill();
      fdvServer = null;
    }
  });

  it('handles 72 unique tasting creations (1 + 20 + 50 + 10x idempotent), 30 concurrent /promotoras pulls, and 20 concurrent status sync-backs with 100% integrity and zero external leakage', async () => {
    const bookingDate = getNextAvailableBookingDate();
    const runTag = `stress-${Date.now().toString(36)}`;

    // 0. Verificar en /api/health que NO hay destinos externos secundarios activos (solo puente Trade Marketing)
    const healthJson = await (await fetch(`${fdvBaseUrl}/api/health`)).json();
    expect(healthJson.tradeSync.configuredTargets.tradeMarketingBridgePull).toBe(true);
    expect(healthJson.tradeSync.configuredTargets.gerenciaWebhook).toBe(false);
    expect(healthJson.tradeSync.configuredTargets.uterioSurveys).toBe(false);
    expect(healthJson.tradeSync.bridgeOrigins).toContain(TM_ORIGIN);

    const vendors = [
      'MARIA BRICEÑO', 'SAIRU VALLES', 'OSCAR ORTIZ', 'CARLOS FUENMAYOR',
      'HERNAN PAZ', 'OSWALDO CHURION', 'SARAH REYES', 'MARIANA CHACIN',
      'JUAN HERNANDEZ', 'LUIS FERRER', 'JOSE LEON', 'ANDRES CHIRINOS'
    ];

    const submitOne = async (idx: number, fixedId?: string) => {
      const id = fixedId || `deg-${runTag}-${idx}`;
      const vendedor = vendors[idx % vendors.length];
      const t0 = performance.now();
      const res = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Idempotency-Key': id,
          Authorization: `Bearer ${adminToken}`,
          'X-Active-Sucursal': 'OCCIDENTE'
        },
        body: JSON.stringify({
          id,
          sucursal: 'OCCIDENTE',
          clienteCodigo: `PDV-${1000 + idx}`,
          clienteNombre: `ABASTO ESTRES ${idx} C.A.`,
          vendedorNombre: vendedor,
          vendedorId: vendedor,
          ruta: vendedor,
          fecha: bookingDate,
          turno: idx % 2 === 0 ? 'MAÑANA' : 'TARDE',
          hora: idx % 2 === 0 ? '09:00 AM - 01:00 PM' : '02:00 PM - 07:00 PM',
          productos: ['MORTADELA ESP D/POLLO CORRAL 1X12UNI'],
          kilosEstimados: 3 + (idx % 5),
          personasEstimadas: 150,
          requierePromotora: true,
          materialPop: true,
          contactoPunto: `Encargado ${idx}`,
          telefonoContacto: `0414000${String(idx).padStart(4, '0')}`,
          observaciones: `Stress burst ${runTag}`
        })
      });
      const ms = performance.now() - t0;
      const body = await res.json();
      return { id, ok: res.ok && body.success === true, status: res.status, replay: Boolean(body.idempotentReplay), ms };
    };

    const runBurst = async (name: string, count: number, offset: number) => {
      const tStart = performance.now();
      const results = await Promise.all(
        Array.from({ length: count }, (_, i) => submitOne(offset + i))
      );
      const durMs = performance.now() - tStart;
      const latencies = results.map((r) => r.ms).sort((a, b) => a - b);
      for (const r of results) createdIds.push(r.id);
      return {
        burst: name,
        total: count,
        succeeded: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok).length,
        p50Ms: percentile(latencies, 50),
        p95Ms: percentile(latencies, 95),
        maxMs: percentile(latencies, 100),
        durationMs: Number(durMs.toFixed(1))
      };
    };

    // 1. Ráfagas escalonadas: Warmup (1) -> Medio (20) -> Pico (50)
    const bWarmup = await runBurst('warmup_1', 1, 0);
    const bMedium = await runBurst('medium_20', 20, 1);
    const bPeak = await runBurst('peak_50', 50, 21);

    // 2. Ráfaga de idempotencia estricta: 10 clics simultáneos con la misma clave
    const idempId = `deg-${runTag}-idemp`;
    createdIds.push(idempId);
    const idempResults = await Promise.all(
      Array.from({ length: 10 }, () => submitOne(999, idempId))
    );
    const idempSummary = {
      parallelClicks: 10,
      allOk: idempResults.every((r) => r.ok),
      replaysDetected: idempResults.filter((r) => r.replay).length
    };

    // 3. 30 lecturas concurrentes simulando el portal https://trade-marketing-qi6j.onrender.com/promotoras (zi())
    const expectedTotal = 1 + 20 + 50 + 1; // 72 únicos
    const pullResults = await Promise.all(
      Array.from({ length: 30 }, async () => {
        const t0 = performance.now();
        const res = await fetch(`${fdvBaseUrl}/api/degustaciones`, {
          headers: { Origin: TM_ORIGIN, Accept: 'application/json' }
        });
        const json = await res.json();
        const ms = performance.now() - t0;
        const matchedRun = (json.data || []).filter((d: any) => String(d.id || '').includes(runTag));
        const validForPromotoras = matchedRun.filter(passesPromotorasPipeline);
        return {
          status: res.status,
          acao: res.headers.get('access-control-allow-origin'),
          matchedCount: matchedRun.length,
          validCount: validForPromotoras.length,
          ms
        };
      })
    );
    const pullLatencies = pullResults.map((r) => r.ms).sort((a, b) => a - b);

    // 4. 20 actualizaciones bidireccionales concurrentes simulando aprobaciones desde /promotoras (Bi())
    const idsToApprove = createdIds.slice(0, 20);
    const approveResults = await Promise.all(
      idsToApprove.map(async (id, idx) => {
        const t0 = performance.now();
        const res = await fetch(`${fdvBaseUrl}/api/degustaciones/${encodeURIComponent(id)}`, {
          method: 'PUT',
          headers: {
            Origin: TM_ORIGIN,
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          body: JSON.stringify({
            estado: idx % 4 === 0 ? 'COMPLETADA' : 'APROBADA',
            promotoraAsignada: `PROMOTORA CAMPO ${idx + 1}`,
            notasTradeMarketing: 'Aprobada en /promotoras bajo carga concurrente',
            updatedAt: new Date().toISOString()
          })
        });
        const body = await res.json();
        return { id, status: res.status, ok: res.ok && body.success === true, estado: body.data?.estado, ms: performance.now() - t0 };
      })
    );
    const approveLatencies = approveResults.map((r) => r.ms).sort((a, b) => a - b);

    // 5. Re-lectura desde /promotoras tras aprobaciones para validar invalidación inmediata de caché
    const postApprovePull = await (
      await fetch(`${fdvBaseUrl}/api/degustaciones`, {
        headers: { Origin: TM_ORIGIN, Accept: 'application/json' }
      })
    ).json();
    const postMap = new Map<string, any>((postApprovePull.data || []).map((d: any) => [d.id, d]));
    const verifiedApprovals = idsToApprove.filter((id, idx) => {
      const rec = postMap.get(id);
      const expectedEstado = idx % 4 === 0 ? 'REALIZADA' : 'APROBADA';
      return rec && rec.estado === expectedEstado && rec.promotoraAsignada === `PROMOTORA CAMPO ${idx + 1}`;
    }).length;

    // 6. Teardown y verificación de 0 residuos
    let deleteErrors = 0;
    for (let i = 0; i < createdIds.length; i += 10) {
      const chunk = createdIds.slice(i, i + 10);
      const delChunk = await Promise.all(
        chunk.map((id) =>
          fetch(`${fdvBaseUrl}/api/degustaciones/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${adminToken}` }
          }).then((r) => r.ok).catch(() => false)
        )
      );
      deleteErrors += delChunk.filter((ok) => !ok).length;
    }
    createdIds.length = 0;

    const afterTeardownPull = await (
      await fetch(`${fdvBaseUrl}/api/degustaciones`, {
        headers: { Origin: TM_ORIGIN, Accept: 'application/json' }
      })
    ).json();
    const remainingResidue = (afterTeardownPull.data || []).filter((d: any) => String(d.id || '').includes(runTag)).length;

    const report = {
      target: `${TM_ORIGIN}/promotoras`,
      bursts: [bWarmup, bMedium, bPeak],
      idempotency: idempSummary,
      promotorasConcurrentPulls: {
        parallelRequests: 30,
        allHttp200: pullResults.every((r) => r.status === 200 && r.acao === TM_ORIGIN),
        allReturnedExact72: pullResults.every((r) => r.matchedCount === expectedTotal && r.validCount === expectedTotal),
        p50Ms: percentile(pullLatencies, 50),
        p95Ms: percentile(pullLatencies, 95),
        maxMs: percentile(pullLatencies, 100)
      },
      promotorasBidirectionalPut: {
        parallelApprovals: 20,
        allOk: approveResults.every((r) => r.ok),
        verifiedAfterCacheInvalidation: verifiedApprovals,
        p50Ms: percentile(approveLatencies, 50),
        p95Ms: percentile(approveLatencies, 95)
      },
      teardown: { deleteErrors, remainingResidue }
    };

    console.log('\n=== [PROMOTORAS EXCLUSIVE BRIDGE STRESS REPORT] ===');
    console.log(JSON.stringify(report, null, 2));

    expect(bWarmup.failed).toBe(0);
    expect(bMedium.failed).toBe(0);
    expect(bPeak.failed).toBe(0);
    expect(idempSummary.allOk).toBe(true);
    expect(idempSummary.replaysDetected).toBe(9);
    expect(report.promotorasConcurrentPulls.allHttp200).toBe(true);
    expect(report.promotorasConcurrentPulls.allReturnedExact72).toBe(true);
    expect(report.promotorasConcurrentPulls.p95Ms).toBeLessThan(1500);
    expect(report.promotorasBidirectionalPut.allOk).toBe(true);
    expect(report.promotorasBidirectionalPut.verifiedAfterCacheInvalidation).toBe(20);
    expect(deleteErrors).toBe(0);
    expect(remainingResidue).toBe(0);
  }, 60000);
});
