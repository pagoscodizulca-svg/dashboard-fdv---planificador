import { createClient, SupabaseClient } from '@supabase/supabase-js';
import {
  RutaCatalogoItem,
  TiendaCatalogoItem,
  VendedorCatalogoItem,
  Role
} from '../types';
import { normalizeSucursal } from '../utils/sucursalScope';
import { normalizeVendorName } from '../utils/vendorRoutes';

/**
 * ============================================================================
 * CONECTOR ESTRICTAMENTE DE SOLO LECTURA (READ-ONLY) PARA CATÁLOGO CENTRO
 * ============================================================================
 * - Jamás ejecuta INSERT, UPDATE, UPSERT ni DELETE sobre la base externa prestada.
 * - Soporta nombres de tabla en PascalCase (`Clientes`, `Vendedores`, `Rutas`)
 *   y snake_case (`clientes`, `vendedores`, `rutas`).
 * - Soporta autenticación opcional vía Supabase Auth (`CENTRO_READONLY_SUPABASE_EMAIL`
 *   + `CENTRO_READONLY_SUPABASE_PASSWORD`) cuando el rol `anon` tiene `42501 permission denied`.
 * - Aísla estrictamente a sede `CENTRO` (jamás mezcla tiendas ni vendedores de Occidente/Zulia).
 */

export interface CentroReadOnlyCatalogSnapshot {
  configured: boolean;
  accessible: boolean;
  errorCode?: string;
  errorMessage?: string;
  clientes: TiendaCatalogoItem[];
  vendedores: VendedorCatalogoItem[];
  rutas: RutaCatalogoItem[];
  fetchedAt: string | null;
}

const CACHE_TTL_MS = 5 * 60 * 1000;
let cachedSnapshot: { data: CentroReadOnlyCatalogSnapshot; expiresAt: number } | null = null;
let cachedReadOnlyAccessToken: { token: string; expiresAt: number } | null = null;

function isExplicitOccidenteRow(row: Record<string, any>): boolean {
  const hint = [
    row.sucursal,
    row.sede,
    row.region,
    row.zona,
    row.estado,
    row.ciudad
  ]
    .filter(Boolean)
    .join(' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();

  if (!hint) return false;
  if (normalizeSucursal(row.sucursal) === 'OCCIDENTE') return true;
  if (/\b(OCCIDENTE|ZULIA|MARACAIBO|CABIMAS|OJEDA|FALCON|CORO|PUNTO FIJO|MACHIQUES)\b/.test(hint)) {
    return true;
  }
  return false;
}

async function selectAllReadOnly(
  client: SupabaseClient,
  candidateTables: string[],
  maxPages = 10
): Promise<{ table: string | null; rows: any[]; error: any }> {
  const pageSize = 1000;
  let lastPermissionError: any = null;

  for (const table of candidateTables) {
    const collected: any[] = [];
    let tableError: any = null;
    for (let page = 0; page < maxPages; page++) {
      const from = page * pageSize;
      const to = from + pageSize - 1;
      const { data, error } = await client
        .from(table)
        .select('*')
        .range(from, to);

      if (error) {
        tableError = error;
        break;
      }
      const batch = Array.isArray(data) ? data : [];
      collected.push(...batch);
      if (batch.length < pageSize) break;
    }

    if (!tableError) {
      return { table, rows: collected, error: null };
    }

    const code = String(tableError.code || '');
    if (code === '42501') {
      lastPermissionError = tableError;
    }
  }

  return { table: null, rows: [], error: lastPermissionError };
}

async function createReadOnlyClient(env: NodeJS.ProcessEnv): Promise<{
  client: SupabaseClient | null;
  configured: boolean;
  authError?: string;
}> {
  const rawUrl = String(env.CENTRO_READONLY_SUPABASE_URL || '').trim().replace(/\/rest\/v1\/?$/i, '').replace(/\/+$/, '');
  const apiKey = String(env.CENTRO_READONLY_SUPABASE_KEY || '').trim();
  if (!rawUrl || !apiKey) {
    return { client: null, configured: false };
  }

  const email = String(env.CENTRO_READONLY_SUPABASE_EMAIL || '').trim();
  const password = String(env.CENTRO_READONLY_SUPABASE_PASSWORD || '').trim();

  if (email && password) {
    if (cachedReadOnlyAccessToken && cachedReadOnlyAccessToken.expiresAt > Date.now() + 60_000) {
      const authedClient = createClient(rawUrl, apiKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: `Bearer ${cachedReadOnlyAccessToken.token}` } }
      });
      return { client: authedClient, configured: true };
    }

    const baseClient = createClient(rawUrl, apiKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
    const { data, error } = await baseClient.auth.signInWithPassword({ email, password });
    if (error || !data?.session?.access_token) {
      return {
        client: null,
        configured: true,
        authError: error?.message || 'No se pudo iniciar sesión de solo lectura en Supabase Centro'
      };
    }
    const ttlMs = Math.max(60_000, ((data.session.expires_in || 3600) - 120) * 1000);
    cachedReadOnlyAccessToken = {
      token: data.session.access_token,
      expiresAt: Date.now() + ttlMs
    };
    const authedClient = createClient(rawUrl, apiKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${data.session.access_token}` } }
    });
    return { client: authedClient, configured: true };
  }

  const client = createClient(rawUrl, apiKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  return { client, configured: true };
}

export function clearCentroReadOnlyCatalogCache(): void {
  cachedSnapshot = null;
}

export async function fetchCentroReadOnlyCatalog(
  env: NodeJS.ProcessEnv = process.env,
  options?: { forceRefresh?: boolean }
): Promise<CentroReadOnlyCatalogSnapshot> {
  if (!options?.forceRefresh && cachedSnapshot && cachedSnapshot.expiresAt > Date.now()) {
    return cachedSnapshot.data;
  }

  const { client, configured, authError } = await createReadOnlyClient(env);
  if (!configured) {
    return {
      configured: false,
      accessible: false,
      clientes: [],
      vendedores: [],
      rutas: [],
      fetchedAt: null
    };
  }

  if (!client) {
    return {
      configured: true,
      accessible: false,
      errorCode: 'AUTH_ERROR',
      errorMessage: authError || 'Error de autenticación en base de solo lectura Centro',
      clientes: [],
      vendedores: [],
      rutas: [],
      fetchedAt: null
    };
  }

  const [clientesRes, vendedoresRes, rutasRes] = await Promise.all([
    selectAllReadOnly(client, ['Clientes', 'clientes', 'Tiendas', 'tiendas']),
    selectAllReadOnly(client, ['Vendedores', 'vendedores', 'vendedores_fdv']),
    selectAllReadOnly(client, ['Rutas', 'rutas'])
  ]);

  const firstPermErr = clientesRes.error || vendedoresRes.error || rutasRes.error;

  const vendedoresMap = new Map<string, VendedorCatalogoItem>();
  for (const r of vendedoresRes.rows) {
    if (!r || r.activo === false || r.estatus === 'INACTIVO') continue;
    if (isExplicitOccidenteRow(r)) continue;
    const rawName = String(r.nombre ?? r.nombre_vendedor ?? r.vendedor ?? r.username ?? r.codigo ?? '').trim();
    if (!rawName) continue;
    const username = normalizeVendorName(rawName);
    const id = String(r.id ?? r.codigo ?? r.codigo_vendedor ?? username).trim();
    const ruta = String(r.ruta ?? r.ruta_oficial ?? r.zona ?? username).trim().toUpperCase();
    const rawRole = String(r.role ?? r.rol ?? 'VENDEDOR').toUpperCase().trim();
    const role: Role =
      rawRole === 'SUPERVISOR' || rawRole === 'COORDINADORA' ? (rawRole as Role) : 'VENDEDOR';

    if (!vendedoresMap.has(username)) {
      vendedoresMap.set(username, {
        id,
        codigo: r.codigo ? String(r.codigo).trim() : id,
        username,
        nombre: rawName.toUpperCase(),
        ruta,
        supervisor: r.supervisor ? String(r.supervisor).trim().toUpperCase() : undefined,
        email: r.email ? String(r.email).trim() : undefined,
        role,
        sucursal: 'CENTRO'
      });
    }
  }

  const clientesMap = new Map<string, TiendaCatalogoItem>();
  for (const r of clientesRes.rows) {
    if (!r || r.activo === false || r.estatus === 'INACTIVO') continue;
    if (isExplicitOccidenteRow(r)) continue;
    const codigo = String(r.codigo ?? r.codigo_cliente ?? r.cliente_codigo ?? r.id_cliente ?? r.id ?? '').trim();
    const nombre = String(
      r.nombre ?? r.razon_social ?? r.cliente ?? r.cliente_nombre ?? r.nombre_cliente ?? r.tienda ?? ''
    )
      .trim()
      .toUpperCase();
    if (!nombre) continue;
    const safeCode = codigo || `CEN-${nombre.replace(/[^A-Z0-9]+/g, '').slice(0, 10)}`;
    const dedupKey = `${safeCode.toUpperCase()}::${nombre}`;
    if (!clientesMap.has(dedupKey)) {
      clientesMap.set(dedupKey, {
        id: safeCode,
        codigo: safeCode,
        nombre,
        rif: r.rif ? String(r.rif).trim() : undefined,
        direccion: r.direccion ? String(r.direccion).trim() : undefined,
        ruta: r.ruta ? String(r.ruta).trim().toUpperCase() : undefined,
        vendedorId: r.vendedor_id ?? r.codigo_vendedor ?? r.id_vendedor ? String(r.vendedor_id ?? r.codigo_vendedor ?? r.id_vendedor).trim() : undefined,
        vendedorNombre: r.vendedor_nombre ?? r.vendedor ? String(r.vendedor_nombre ?? r.vendedor).trim().toUpperCase() : undefined,
        sucursal: 'CENTRO'
      });
    }
  }

  const rutasMap = new Map<string, RutaCatalogoItem>();
  for (const r of rutasRes.rows) {
    if (!r || r.activo === false) continue;
    if (isExplicitOccidenteRow(r)) continue;
    const codigo = String(r.codigo ?? r.id ?? r.nombre ?? r.ruta ?? '').trim().toUpperCase();
    const nombre = String(r.nombre ?? r.descripcion ?? r.ruta ?? codigo).trim().toUpperCase();
    if (!codigo && !nombre) continue;
    const key = codigo || nombre;
    if (!rutasMap.has(key)) {
      rutasMap.set(key, {
        id: key,
        codigo: key,
        nombre: nombre || key,
        supervisor: r.supervisor ? String(r.supervisor).trim().toUpperCase() : undefined,
        sucursal: 'CENTRO'
      });
    }
  }

  const clientes = Array.from(clientesMap.values()).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
  const vendedores = Array.from(vendedoresMap.values()).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
  const rutas = Array.from(rutasMap.values()).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));

  const accessible = !firstPermErr && (clientes.length > 0 || vendedores.length > 0 || Boolean(clientesRes.table) || Boolean(vendedoresRes.table));
  const snapshot: CentroReadOnlyCatalogSnapshot = {
    configured: true,
    accessible,
    ...(firstPermErr
      ? {
          errorCode: String(firstPermErr.code || 'READ_ERROR'),
          errorMessage: String(firstPermErr.message || 'Sin permisos SELECT en base externa Centro')
        }
      : {}),
    clientes,
    vendedores,
    rutas,
    fetchedAt: new Date().toISOString()
  };

  cachedSnapshot = {
    data: snapshot,
    expiresAt: Date.now() + (accessible ? CACHE_TTL_MS : 60_000)
  };
  return snapshot;
}
