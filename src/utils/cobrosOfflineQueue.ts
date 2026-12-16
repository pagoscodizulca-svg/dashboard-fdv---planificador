// Sistema de Validación, Almacenamiento Local (IndexedDB) y Cola de Sincronización Offline
// para Soportes de Pago (JPG, PNG, WEBP, HEIC y PDF) del Módulo de Cobros

export interface CobroRecord {
  id: string;
  sucursal?: string;
  vendedor: string;
  vendedorEmail?: string;
  ruta: string;
  metodo_pago: string;
  banco: string;
  monto: number;
  referencia: string;
  fecha_pago: string;
  titular: string;
  rif: string;
  tasa: number;
  codigo_cliente: string;
  nombre_cliente: string;
  factura: string;
  // Vista previa o dataUrl comprimida (imagen JPEG o documento PDF en base64)
  image?: string;
  fileDataUrl?: string;
  fileName?: string;
  fileMimeType?: string;
  fileSize?: number;
  // URL pública en Supabase Storage una vez sincronizado
  comprobante_url?: string;
  syncStatus: 'synced' | 'pending' | 'syncing' | 'error';
  syncError?: string;
  createdAt: string;
  syncedAt?: string;
}

const DB_NAME = 'fdv_cobros_offline_db';
const DB_VERSION = 2;
const STORE_NAME = 'cobros_queue';
const RELACIONES_STORE_NAME = 'relaciones_historial';

export interface RelacionCobrosRecord {
  id: string;
  sucursal?: string;
  fecha: string;
  vendedor: string;
  ruta?: string;
  cantidadPagos: number;
  montoTotal: number;
  pagos: CobroRecord[];
  syncStatus?: 'synced' | 'pending' | 'error';
  syncedAt?: string;
  reconstructed?: boolean;
}

const SHARE_DB_NAME = 'fdv_whatsapp_share_db';
const SHARE_DB_VERSION = 1;
const SHARE_STORE_NAME = 'shared_receipts';
const SHARE_RECORD_KEY = 'latest_shared_receipt';

export interface SharedWhatsAppReceipt {
  id: string;
  blob: Blob;
  name: string;
  type: string;
  size: number;
  title?: string;
  text?: string;
  url?: string;
  timestamp: number;
}

export const ALLOWED_IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'];
export const ALLOWED_PDF_EXTENSIONS = ['.pdf'];
export const MAX_RECEIPT_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB estricto para imagen o PDF
export const MAX_PDF_SIZE_BYTES = MAX_RECEIPT_SIZE_BYTES;
export const MAX_IMAGE_SIZE_BYTES = MAX_RECEIPT_SIZE_BYTES;

export interface FileValidationResult {
  valid: boolean;
  isPdf: boolean;
  isHeic: boolean;
  resolvedMime: string;
  error?: string;
}

export function validateReceiptFile(file: File): FileValidationResult {
  if (!file || file.size === 0) {
    return {
      valid: false,
      isPdf: false,
      isHeic: false,
      resolvedMime: '',
      error: 'El archivo seleccionado está vacío o no es válido.',
    };
  }

  const lowerName = (file.name || '').toLowerCase().trim();
  const rawType = (file.type || '').toLowerCase().trim();

  const isPdf =
    rawType === 'application/pdf' ||
    ALLOWED_PDF_EXTENSIONS.some((ext) => lowerName.endsWith(ext));

  const isHeic =
    rawType === 'image/heic' ||
    rawType === 'image/heif' ||
    lowerName.endsWith('.heic') ||
    lowerName.endsWith('.heif');

  const isImage =
    !isPdf &&
    (rawType.startsWith('image/') ||
      ALLOWED_IMAGE_EXTENSIONS.some((ext) => lowerName.endsWith(ext)));

  if (!isPdf && !isImage) {
    return {
      valid: false,
      isPdf: false,
      isHeic: false,
      resolvedMime: rawType,
      error: 'Formato inválido. Solo se aceptan imágenes (JPG, PNG, WEBP, HEIC) o documentos PDF.',
    };
  }

  if (file.size > MAX_RECEIPT_SIZE_BYTES) {
    const sizeMb = (file.size / (1024 * 1024)).toFixed(2);
    return {
      valid: false,
      isPdf,
      isHeic,
      resolvedMime: isPdf ? 'application/pdf' : rawType || 'image/jpeg',
      error: `El archivo (${isPdf ? 'PDF' : 'Imagen'}) pesa ${sizeMb} MB y supera el límite máximo permitido de 10 MB.`,
    };
  }

  let resolvedMime = rawType;
  if (isPdf) resolvedMime = 'application/pdf';
  else if (isHeic) resolvedMime = 'image/heic';
  else if (lowerName.endsWith('.png')) resolvedMime = 'image/png';
  else if (lowerName.endsWith('.webp')) resolvedMime = 'image/webp';
  else if (!resolvedMime || !resolvedMime.startsWith('image/')) resolvedMime = 'image/jpeg';

  return {
    valid: true,
    isPdf,
    isHeic,
    resolvedMime,
  };
}

function openSharedReceiptDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !('indexedDB' in window)) {
      reject(new Error('IndexedDB no disponible'));
      return;
    }
    const req = window.indexedDB.open(SHARE_DB_NAME, SHARE_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
        db.createObjectStore(SHARE_STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Error abriendo SHARE_DB'));
  });
}

export async function saveSharedReceiptToIDB(receipt: Omit<SharedWhatsAppReceipt, 'id'>): Promise<void> {
  try {
    const db = await openSharedReceiptDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SHARE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(SHARE_STORE_NAME);
      store.put({ ...receipt, id: SHARE_RECORD_KEY });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('[ShareIDB] Error guardando comprobante compartido en IndexedDB:', err);
  }
}

export async function consumeSharedReceiptFromIDB(): Promise<SharedWhatsAppReceipt | null> {
  try {
    const db = await openSharedReceiptDB();
    const record = await new Promise<SharedWhatsAppReceipt | null>((resolve, reject) => {
      const tx = db.transaction(SHARE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(SHARE_STORE_NAME);
      const getReq = store.get(SHARE_RECORD_KEY);
      getReq.onsuccess = () => {
        const result = getReq.result || null;
        if (result) {
          store.delete(SHARE_RECORD_KEY);
        }
        resolve(result);
      };
      getReq.onerror = () => reject(getReq.error);
    });
    db.close();
    return record;
  } catch (err) {
    console.warn('[ShareIDB] Error consumiendo comprobante compartido de IndexedDB:', err);
    return null;
  }
}

function openCobrosDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !('indexedDB' in window)) {
      reject(new Error('IndexedDB no disponible en este navegador'));
      return;
    }
    const req = window.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('syncStatus', 'syncStatus', { unique: false });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(RELACIONES_STORE_NAME)) {
        const relStore = db.createObjectStore(RELACIONES_STORE_NAME, { keyPath: 'id' });
        relStore.createIndex('vendedor', 'vendedor', { unique: false });
        relStore.createIndex('fecha', 'fecha', { unique: false });
        relStore.createIndex('syncStatus', 'syncStatus', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Error abriendo IndexedDB'));
  });
}

export async function saveCobroToLocalDB(record: CobroRecord): Promise<void> {
  try {
    const db = await openCobrosDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('[OfflineQueue] Error guardando cobro en IndexedDB:', err);
  }
}

export async function getAllCobrosFromLocalDB(): Promise<CobroRecord[]> {
  try {
    const db = await openCobrosDB();
    const records = await new Promise<CobroRecord[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return records.sort((a, b) =>
      String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    );
  } catch (err) {
    console.warn('[OfflineQueue] Error leyendo cobros de IndexedDB:', err);
    return [];
  }
}

export async function deleteCobroFromLocalDB(id: string): Promise<void> {
  try {
    const db = await openCobrosDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('[OfflineQueue] Error eliminando cobro de IndexedDB:', err);
  }
}

export async function clearCobrosFromLocalDB(): Promise<void> {
  try {
    const db = await openCobrosDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('[OfflineQueue] Error limpiando IndexedDB:', err);
  }
}

export async function syncCobroToCloud(
  record: CobroRecord,
  authHeaders: Record<string, string>
): Promise<{
  success: boolean;
  comprobante_url?: string;
  syncedAt?: string;
  error?: string;
}> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      success: false,
      error: 'Sin conexión a Internet. El cobro quedó guardado en la cola local y se subirá al recuperar señal.',
    };
  }

  try {
    const res = await fetch('/api/cobros/sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({
        id: record.id,
        sucursal: record.sucursal || undefined,
        vendedor: record.vendedor,
        vendedorEmail: record.vendedorEmail,
        ruta: record.ruta,
        metodo_pago: record.metodo_pago || 'Pago Móvil',
        banco: record.banco,
        monto: record.monto,
        referencia: record.referencia,
        fecha_pago: record.fecha_pago,
        titular: record.titular,
        rif: record.rif,
        tasa: record.tasa,
        codigo_cliente: record.codigo_cliente,
        nombre_cliente: record.nombre_cliente,
        factura: record.factura,
        fileDataUrl: record.fileDataUrl || record.image || undefined,
        fileName: record.fileName || undefined,
        fileMimeType: record.fileMimeType || undefined,
        createdAt: record.createdAt,
      }),
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `Error HTTP ${res.status} al sincronizar cobro`);
    }

    const data = await res.json();
    const updatedRecord: CobroRecord = {
      ...record,
      comprobante_url: data.comprobante_url || record.comprobante_url,
      syncStatus: 'synced',
      syncError: undefined,
      syncedAt: data.syncedAt || new Date().toISOString(),
    };
    await saveCobroToLocalDB(updatedRecord);

    return {
      success: true,
      comprobante_url: updatedRecord.comprobante_url,
      syncedAt: updatedRecord.syncedAt,
    };
  } catch (err: any) {
    const errMsg = err?.message || 'No se pudo sincronizar con la nube';
    await saveCobroToLocalDB({
      ...record,
      syncStatus: 'pending',
      syncError: errMsg,
    });
    return {
      success: false,
      error: errMsg,
    };
  }
}

export async function saveRelacionToLocalDB(relacion: RelacionCobrosRecord): Promise<void> {
  try {
    const db = await openCobrosDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(RELACIONES_STORE_NAME, 'readwrite');
      const store = tx.objectStore(RELACIONES_STORE_NAME);
      store.put(relacion);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('[OfflineQueue] Error guardando relación en IndexedDB:', err);
  }
}

export async function getAllRelacionesFromLocalDB(vendedorFilter?: string): Promise<RelacionCobrosRecord[]> {
  try {
    const db = await openCobrosDB();
    const records = await new Promise<RelacionCobrosRecord[]>((resolve, reject) => {
      const tx = db.transaction(RELACIONES_STORE_NAME, 'readonly');
      const store = tx.objectStore(RELACIONES_STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    });
    db.close();

    const normFilter = String(vendedorFilter || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');

    const filtered =
      normFilter && normFilter !== 'admin'
        ? records.filter((r) => {
            const rk = String(r.vendedor || '')
              .normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '')
              .toLowerCase()
              .replace(/[^a-z0-9]/g, '');
            return !rk || rk.includes(normFilter) || normFilter.includes(rk);
          })
        : records;

    return filtered.sort((a, b) => String(b.fecha || '').localeCompare(String(a.fecha || '')));
  } catch (err) {
    console.warn('[OfflineQueue] Error leyendo relaciones de IndexedDB:', err);
    return [];
  }
}

export async function syncRelacionToCloud(
  relacion: RelacionCobrosRecord,
  authHeaders: Record<string, string>
): Promise<{ success: boolean; relacion?: RelacionCobrosRecord; error?: string }> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    await saveRelacionToLocalDB({ ...relacion, syncStatus: 'pending' });
    return {
      success: false,
      error: 'Sin señal. La relación quedó resguardada en IndexedDB y se subirá al recuperar conexión.',
    };
  }

  try {
    const lightweightPagos = (relacion.pagos || []).map((p) => ({
      ...p,
      // No re-enviar binarios pesados si ya tiene comprobante_url en Supabase Storage
      image: p.comprobante_url ? undefined : p.image,
      fileDataUrl: p.comprobante_url ? undefined : p.fileDataUrl,
    }));

    const res = await fetch('/api/cobros/relaciones', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({
        ...relacion,
        pagos: lightweightPagos,
      }),
    });

    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.error || `HTTP ${res.status}`);
    }

    const data = await res.json();
    const syncedRel: RelacionCobrosRecord = {
      ...relacion,
      syncStatus: 'synced',
      syncedAt: data?.syncedAt || new Date().toISOString(),
    };
    await saveRelacionToLocalDB(syncedRel);
    return { success: true, relacion: syncedRel };
  } catch (err: any) {
    await saveRelacionToLocalDB({ ...relacion, syncStatus: 'pending' });
    return { success: false, error: err?.message || 'Error sincronizando relación en la nube' };
  }
}

export async function fetchRelacionesFromCloud(
  vendedor: string | undefined,
  authHeaders: Record<string, string>
): Promise<RelacionCobrosRecord[]> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return [];
  }
  try {
    const q = vendedor ? `?vendedor=${encodeURIComponent(vendedor)}` : '';
    const res = await fetch(`/api/cobros/relaciones${q}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...authHeaders,
      },
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.relaciones) ? data.relaciones : [];
  } catch {
    return [];
  }
}

export async function hydrateRelacionImagesFromCloud(
  pagos: CobroRecord[],
  authHeaders: Record<string, string>
): Promise<CobroRecord[]> {
  const needsHydration = (pagos || []).some(
    (p) => !p.image && !(p.fileDataUrl && p.fileDataUrl.startsWith('data:image/')) && Boolean(p.comprobante_url)
  );
  if (!needsHydration) return pagos;

  try {
    const items = pagos
      .filter((p) => !p.image && Boolean(p.comprobante_url))
      .map((p) => ({
        id: p.id,
        comprobante_url: p.comprobante_url,
        fileMimeType: p.fileMimeType,
      }));
    if (items.length === 0) return pagos;

    const res = await fetch('/api/cobros/hydrate-images', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({ items }),
    });
    if (!res.ok) return pagos;
    const data = await res.json();
    const map = data?.imagesById || {};
    return pagos.map((p) => {
      const hydrated = map[p.id];
      if (!hydrated) return p;
      return {
        ...p,
        image: hydrated.image || p.image,
        fileDataUrl: hydrated.fileDataUrl || p.fileDataUrl,
      };
    });
  } catch {
    return pagos;
  }
}
