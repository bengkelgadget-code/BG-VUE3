import { ref } from 'vue';
import { createClient, type SupabaseClient, type RealtimeChannel } from '@supabase/supabase-js';
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { db } from '../db/database';
import { AppError } from '../core/errors';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from '../config/supabase';

export const SYNC_TABLES = [
  'users',
  'accounts',
  'accountLedger',
  'products',
  'adminFeeRules',
  'transactions',
  'transactionItems',
  'shifts',
  'shiftHandovers',
  'stockMovements',
  'customers',
  'auditLogs',
  'appSettings',
  'brands',
] as const;

export type SyncTableName = (typeof SYNC_TABLES)[number];

export interface PendingTombstone {
  tableName: SyncTableName;
  rowId: string;
  deletedAt: number;
}

export interface SyncNowResult {
  pulled: number;
  deletedLocally: number;
  pushed: number;
  tombstoned: number;
  revived: number;
  at: number;
}

export type SyncScheduleReason = 'transaction' | 'master' | 'realtime' | 'immediate';

export interface SyncErrorLog {
  at: number;
  message: string;
}

interface CloudSyncRecord {
  table_name: string;
  row_id: string;
  data: Record<string, unknown>;
  updated_at?: string;
  deleted?: boolean;
}

const TOMBSTONE_STORAGE_KEY = 'buku_konter_sync_tombstones_v2';
const LAST_SYNC_STORAGE_KEY = 'buku_konter_sync_last_at';
const PAGE_SIZE = 1000;
const UPSERT_BATCH_SIZE = 100;
const RETRY_DELAYS_MS = [10_000, 30_000, 60_000, 120_000, 300_000];
const PERIODIC_SYNC_INTERVAL_MS = 60_000;

const DEBOUNCE_DELAYS_MS: Record<SyncScheduleReason, number> = {
  immediate: 0,
  realtime: 300,
  transaction: 1000,
  master: 3000,
};

/**
 * Counter reaktif yang bertambah setiap kali data baru dari cloud diterapkan ke Dexie lokal.
 * View yang sedang terbuka dapat memantau nilai ini untuk menyegarkan tampilan tanpa reload manual.
 */
export const remoteSyncRevision = ref(0);

function stableStringify(val: unknown): string {
  if (val === null || typeof val !== 'object') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return '[' + val.map((item) => stableStringify(item)).join(',') + ']';
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

function getRowTimestamp(table: SyncTableName, row: Record<string, unknown> | undefined): number {
  if (!row) return 0;
  if (typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt)) {
    return row.updatedAt;
  }
  if (table === 'shifts') {
    const closedAt =
      typeof row.closedAt === 'number' && Number.isFinite(row.closedAt) ? row.closedAt : 0;
    const openedAt =
      typeof row.openedAt === 'number' && Number.isFinite(row.openedAt) ? row.openedAt : 0;
    if (closedAt || openedAt) {
      return Math.max(closedAt, openedAt);
    }
  }
  if (typeof row.createdAt === 'number' && Number.isFinite(row.createdAt)) {
    return row.createdAt;
  }
  return 0;
}

function normalizeRemoteRow(
  table: SyncTableName,
  rowId: string,
  rawData: Record<string, unknown>
): Record<string, unknown> {
  const clean: Record<string, unknown> = { ...rawData };
  delete clean.__syncTombstoneV2;
  delete clean.deletedAt;

  if (table === 'appSettings') {
    const numericId = Number(clean.id ?? rowId);
    clean.id = Number.isFinite(numericId) && numericId > 0 ? numericId : 1;
  } else if (clean.id === undefined || clean.id === null || clean.id === '') {
    clean.id = rowId;
  }

  return clean;
}

function isExplicitB40Tombstone(rec: CloudSyncRecord): boolean {
  return Boolean(rec.data && rec.data.__syncTombstoneV2 === true);
}

function getRemoteRowTimestamp(
  table: SyncTableName,
  rec: CloudSyncRecord,
  localRow?: Record<string, unknown>
): number {
  const domainTs = getRowTimestamp(table, rec.data);
  if (domainTs > 0) return domainTs;

  if (rec.updated_at) {
    const parsed = Date.parse(rec.updated_at);
    if (Number.isFinite(parsed) && parsed > 0) {
      if (localRow) {
        const cleanRemote = normalizeRemoteRow(table, rec.row_id, rec.data);
        if (stableStringify(localRow) === stableStringify(cleanRemote)) {
          return getRowTimestamp(table, localRow);
        }
      }
      return parsed;
    }
  }
  return 0;
}

function getErrorMessage(err: unknown): string {
  if (err instanceof AppError) return err.message;
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

export class SupabaseSyncService {
  private client: SupabaseClient | null = null;
  private hasCustomClient = false;
  private testAutoSyncEnabled = false;

  private syncInFlight: Promise<SyncNowResult> | null = null;
  private needsResync = false;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private debounceTargetAt = 0;

  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;
  private lastScheduledRetryDelayMs: number | null = null;

  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private realtimeChannel: RealtimeChannel | null = null;
  private autoSyncStarted = false;

  private visibilityHandler: (() => void) | null = null;
  private onlineHandler: (() => void) | null = null;
  private appStateListenerRemove: (() => Promise<void> | void) | null = null;

  private memoryTombstones: Map<string, PendingTombstone> = new Map();
  private recentOwnPushes: Map<string, number> = new Map();
  private errorLogs: SyncErrorLog[] = [];

  private getUrl(): string {
    return (
      (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_URL) ||
      SUPABASE_URL
    );
  }

  private getKey(): string {
    return (
      (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_ANON_KEY) ||
      SUPABASE_ANON_KEY
    );
  }

  private isTestEnv(): boolean {
    return Boolean(typeof import.meta !== 'undefined' && import.meta.env?.VITEST);
  }

  private canRunAutoSync(): boolean {
    if (!this.isConfigured()) return false;
    if (!this.isTestEnv()) return true;
    if (this.hasCustomClient || this.testAutoSyncEnabled) return true;
    const syncFn = this.syncNow as unknown as { mock?: unknown };
    return typeof syncFn?.mock === 'object' && syncFn.mock !== null;
  }

  public isConfigured(): boolean {
    const url = this.getUrl();
    const key = this.getKey();
    return Boolean(url && key);
  }

  public setCustomClient(client: SupabaseClient | null): void {
    this.client = client;
    this.hasCustomClient = Boolean(client);
  }

  public setTestAutoSyncEnabled(enabled: boolean): void {
    this.testAutoSyncEnabled = enabled;
  }

  public getErrorLogs(): SyncErrorLog[] {
    return [...this.errorLogs];
  }

  public getLastScheduledRetryDelayMs(): number | null {
    return this.lastScheduledRetryDelayMs;
  }

  private recordErrorLog(message: string): void {
    this.errorLogs.push({ at: Date.now(), message });
    if (this.errorLogs.length > 50) {
      this.errorLogs = this.errorLogs.slice(-50);
    }
    if (!this.isTestEnv()) {
      console.warn('[SupabaseSync]', message);
    }
  }

  private async getClient(): Promise<SupabaseClient> {
    if (this.client) return this.client;

    const url = this.getUrl();
    const key = this.getKey();

    if (!url || !key) {
      throw new AppError('Kredensial Supabase belum dikonfigurasi.');
    }

    this.client = createClient(url, key, {
      auth: { persistSession: false },
    });
    return this.client;
  }

  // --- Antrean Tombstone Eksplisit (b40) ---

  private loadPendingTombstones(): Map<string, PendingTombstone> {
    if (typeof localStorage !== 'undefined') {
      try {
        const raw = localStorage.getItem(TOMBSTONE_STORAGE_KEY);
        if (!raw) return new Map();
        const parsed = JSON.parse(raw) as PendingTombstone[];
        const map = new Map<string, PendingTombstone>();
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item && item.tableName && item.rowId) {
              map.set(`${item.tableName}:${item.rowId}`, item);
            }
          }
        }
        return map;
      } catch {
        return new Map();
      }
    }
    return new Map(this.memoryTombstones);
  }

  private savePendingTombstones(map: Map<string, PendingTombstone>): void {
    this.memoryTombstones = new Map(map);
    if (typeof localStorage !== 'undefined') {
      try {
        const arr = Array.from(map.values());
        if (arr.length === 0) {
          localStorage.removeItem(TOMBSTONE_STORAGE_KEY);
        } else {
          localStorage.setItem(TOMBSTONE_STORAGE_KEY, JSON.stringify(arr));
        }
      } catch {
        // Abaikan jika storage penuh
      }
    }
  }

  public recordDelete(tableName: SyncTableName, rowId: string | number, deletedAt = Date.now()): void {
    const idStr = String(rowId);
    if (!idStr) return;
    const map = this.loadPendingTombstones();
    const key = `${tableName}:${idStr}`;
    const existing = map.get(key);
    if (!existing || deletedAt >= existing.deletedAt) {
      map.set(key, { tableName, rowId: idStr, deletedAt });
      this.savePendingTombstones(map);
    }
  }

  public clearPendingTombstones(): void {
    this.savePendingTombstones(new Map());
  }

  public getPendingTombstones(): PendingTombstone[] {
    return Array.from(this.loadPendingTombstones().values());
  }

  // --- Operasi Koneksi & Pengambilan Data ---

  public async testConnection(): Promise<boolean> {
    try {
      const client = await this.getClient();
      const { error } = await client.from('bk_sync').select('table_name').limit(1);
      if (error) {
        throw new AppError('Gagal sinkronisasi: ' + (error.message || 'Tabel bk_sync belum dibuat'));
      }
      return true;
    } catch (err: unknown) {
      if (err instanceof AppError) throw err;
      throw new AppError('Gagal sinkronisasi: ' + getErrorMessage(err));
    }
  }

  private async fetchAllCloudRecords(client: SupabaseClient): Promise<CloudSyncRecord[]> {
    const allRecords: CloudSyncRecord[] = [];
    let from = 0;

    while (true) {
      const tableRef = client.from('bk_sync');
      let query: unknown = tableRef.select('table_name, row_id, data, updated_at, deleted');

      if (query && typeof (query as { order?: unknown }).order === 'function') {
        query = (query as { order: (col: string, opts: { ascending: boolean }) => unknown })
          .order('table_name', { ascending: true });
        if (query && typeof (query as { order?: unknown }).order === 'function') {
          query = (query as { order: (col: string, opts: { ascending: boolean }) => unknown })
            .order('row_id', { ascending: true });
        }
      }

      const rangedQuery = query as {
        range: (f: number, t: number) => Promise<{ data: unknown[] | null; error: { message?: string } | null }>;
      };

      const { data, error } = await rangedQuery.range(from, from + PAGE_SIZE - 1);

      if (error) {
        throw new AppError('Gagal sinkronisasi: ' + (error.message || 'Kesalahan membaca cloud'));
      }

      if (!data || data.length === 0) break;
      allRecords.push(...(data as CloudSyncRecord[]));
      if (data.length < PAGE_SIZE) break;
      from += PAGE_SIZE;
    }

    return allRecords;
  }

  private rememberOwnPush(tableName: string, rowId: string, iso: string): void {
    const epoch = Date.parse(iso);
    if (!Number.isFinite(epoch)) return;
    const now = Date.now();
    for (const [k, v] of this.recentOwnPushes.entries()) {
      if (now - v > 15_000) this.recentOwnPushes.delete(k);
    }
    this.recentOwnPushes.set(`${tableName}:${rowId}`, epoch);
  }

  private isOwnRealtimeEcho(record?: {
    table_name?: string;
    row_id?: string;
    updated_at?: string;
  }): boolean {
    if (!record?.table_name || !record?.row_id) return false;
    const pushedEpoch = this.recentOwnPushes.get(`${record.table_name}:${record.row_id}`);
    if (pushedEpoch === undefined) return false;
    if (!record.updated_at) return false;
    const evEpoch = Date.parse(record.updated_at);
    return Number.isFinite(evEpoch) && Math.abs(evEpoch - pushedEpoch) < 2000;
  }

  private async upsertActiveRows(
    client: SupabaseClient,
    items: Array<{ table: SyncTableName; row: Record<string, unknown>; ts: number }>
  ): Promise<number> {
    let pushed = 0;
    const fallbackNow = Date.now();

    for (let i = 0; i < items.length; i += UPSERT_BATCH_SIZE) {
      const batch = items.slice(i, i + UPSERT_BATCH_SIZE);
      const records = batch.map(({ table, row, ts }) => {
        const cleanData = { ...row };
        delete cleanData.__syncTombstoneV2;
        delete cleanData.deletedAt;
        const rowId = String(row.id);
        const updatedIso = new Date(ts > 0 ? ts : fallbackNow).toISOString();
        this.rememberOwnPush(table, rowId, updatedIso);
        return {
          table_name: table,
          row_id: rowId,
          data: cleanData,
          updated_at: updatedIso,
          deleted: false,
        };
      });

      const { error } = await client.from('bk_sync').upsert(records, {
        onConflict: 'table_name,row_id',
      });
      if (error) {
        throw new AppError('Gagal sinkronisasi: ' + error.message);
      }
      pushed += records.length;
    }

    return pushed;
  }

  private async upsertExplicitTombstones(
    client: SupabaseClient,
    tombstones: PendingTombstone[]
  ): Promise<number> {
    let sent = 0;
    for (let i = 0; i < tombstones.length; i += UPSERT_BATCH_SIZE) {
      const batch = tombstones.slice(i, i + UPSERT_BATCH_SIZE);
      const records = batch.map((t) => {
        const updatedIso = new Date(t.deletedAt).toISOString();
        this.rememberOwnPush(t.tableName, t.rowId, updatedIso);
        return {
          table_name: t.tableName,
          row_id: t.rowId,
          data: {
            id: t.rowId,
            __syncTombstoneV2: true,
            deletedAt: t.deletedAt,
          },
          updated_at: updatedIso,
          deleted: true,
        };
      });

      const { error } = await client.from('bk_sync').upsert(records, {
        onConflict: 'table_name,row_id',
      });
      if (error) {
        throw new AppError('Gagal sinkronisasi: ' + error.message);
      }
      sent += records.length;
    }
    return sent;
  }

  /**
   * Tarik & gabung data cloud ke Dexie lokal tanpa menghapus baris lokal yang hanya ada di HP ini.
   * Mengembalikan daftar baris lokal yang perlu diunggah/dihidupkan kembali di cloud.
   */
  private async pullAndMergeInternal(client: SupabaseClient): Promise<{
    pulled: number;
    deletedLocally: number;
    revived: number;
    rowsToPush: Array<{ table: SyncTableName; row: Record<string, unknown>; ts: number }>;
    tombstonesToPush: PendingTombstone[];
    supersededTombstoneKeys: string[];
  }> {
    const cloudRecords = await this.fetchAllCloudRecords(client);
    const pendingTombstones = this.loadPendingTombstones();
    const supersededTombstoneKeys: string[] = [];

    // Kelompokkan record cloud per table_name yang dikenal
    const remoteByTable = new Map<SyncTableName, Map<string, CloudSyncRecord>>();
    for (const t of SYNC_TABLES) {
      remoteByTable.set(t, new Map());
    }

    for (const rec of cloudRecords) {
      const tableName = rec.table_name as SyncTableName;
      const tableMap = remoteByTable.get(tableName);
      if (!tableMap || !rec.data) continue;
      tableMap.set(String(rec.row_id), rec);
    }

    const localChanges = new Map<
      SyncTableName,
      { toPut: Record<string, unknown>[]; toDelete: Array<string | number> }
    >();
    const rowsToPush: Array<{ table: SyncTableName; row: Record<string, unknown>; ts: number }> = [];
    const tombstonesToPush: PendingTombstone[] = [];

    let pulled = 0;
    let deletedLocally = 0;
    let revived = 0;

    for (const table of SYNC_TABLES) {
      const targetTable = (
        db as unknown as Record<string, { toArray: () => Promise<Record<string, unknown>[]> }>
      )[table];
      const localRows = await targetTable.toArray();
      const localMap = new Map<string, Record<string, unknown>>();
      for (const row of localRows) {
        localMap.set(String(row.id), row);
      }

      const remoteMap = remoteByTable.get(table)!;
      const toPut: Record<string, unknown>[] = [];
      const toDelete: Array<string | number> = [];

      // 1. Proses semua baris yang ada di cloud
      for (const [rowId, rec] of remoteMap.entries()) {
        const localRow = localMap.get(rowId);
        const tombKey = `${table}:${rowId}`;
        const pendingTomb = pendingTombstones.get(tombKey);

        if (rec.deleted === true) {
          if (!isExplicitB40Tombstone(rec)) {
            // Tugas 1.3: Tombstone warisan sebelum b40 TIDAK disebarkan sebagai penghapusan sah.
            if (localRow) {
              if (pendingTomb && pendingTomb.deletedAt > getRowTimestamp(table, localRow)) {
                // Hapus lokal terjadi lebih baru
              } else {
                rowsToPush.push({
                  table,
                  row: localRow,
                  ts: getRowTimestamp(table, localRow) || Date.now(),
                });
                revived++;
              }
            }
            // Bila HP ini tidak punya barisnya, abaikan
            continue;
          }

          // Tombstone eksplisit b40 yang sah
          const remoteDeletedAt =
            typeof rec.data.deletedAt === 'number'
              ? rec.data.deletedAt
              : Date.parse(rec.updated_at || '') || 0;

          if (localRow) {
            const localTs = getRowTimestamp(table, localRow);
            if (localTs > remoteDeletedAt) {
              // Edit lokal lebih baru dari penghapusan remote -> pertahankan & push
              rowsToPush.push({ table, row: localRow, ts: localTs });
            } else {
              // Penghapusan remote lebih baru/setara -> hapus di lokal
              toDelete.push(table === 'appSettings' ? Number(localRow.id) : rowId);
              deletedLocally++;
            }
          } else if (pendingTomb && pendingTomb.deletedAt <= remoteDeletedAt) {
            // Cloud sudah memiliki tombstone yang sama/lebih baru
            supersededTombstoneKeys.push(tombKey);
          }
          continue;
        }

        // Baris cloud aktif (deleted === false)
        const remoteTs = getRemoteRowTimestamp(table, rec, localRow);

        if (pendingTomb) {
          if (localRow) {
            // Baris sudah dibuat/dipulihkan kembali di lokal
            const localTs = getRowTimestamp(table, localRow);
            if (localTs >= pendingTomb.deletedAt) {
              supersededTombstoneKeys.push(tombKey);
            }
          } else {
            if (pendingTomb.deletedAt >= remoteTs) {
              // Penghapusan lokal eksplisit lebih baru dari versi cloud -> tahan insert & push tombstone
              continue;
            }
            // Edit di HP lain lebih baru dari waktu hapus lokal -> remote menang
            supersededTombstoneKeys.push(tombKey);
          }
        }

        const remoteRow = normalizeRemoteRow(table, rowId, rec.data);

        if (!localRow) {
          toPut.push(remoteRow);
          pulled++;
        } else {
          const localTs = getRowTimestamp(table, localRow);
          if (remoteTs > localTs) {
            toPut.push(remoteRow);
            pulled++;
          } else if (localTs > remoteTs) {
            rowsToPush.push({ table, row: localRow, ts: localTs });
          }
        }
      }

      // 2. Proses baris lokal yang belum ada di cloud sama sekali -> push ke cloud
      for (const [rowId, localRow] of localMap.entries()) {
        if (!remoteMap.has(rowId)) {
          const tombKey = `${table}:${rowId}`;
          const pendingTomb = pendingTombstones.get(tombKey);
          const localTs = getRowTimestamp(table, localRow);
          if (pendingTomb && localTs >= pendingTomb.deletedAt) {
            supersededTombstoneKeys.push(tombKey);
          }
          rowsToPush.push({ table, row: localRow, ts: localTs || Date.now() });
        }
      }

      if (toPut.length > 0 || toDelete.length > 0) {
        localChanges.set(table, { toPut, toDelete });
      }
    }

    // Kumpulkan tombstone lokal yang masih valid untuk dikirim ke cloud
    for (const [tombKey, tomb] of pendingTombstones.entries()) {
      if (supersededTombstoneKeys.includes(tombKey)) continue;
      const targetTable = (
        db as unknown as Record<string, { get: (id: unknown) => Promise<Record<string, unknown> | undefined> }>
      )[tomb.tableName];
      const lookupKey = tomb.tableName === 'appSettings' ? Number(tomb.rowId) : tomb.rowId;
      const stillExists = await targetTable.get(lookupKey);
      if (stillExists && getRowTimestamp(tomb.tableName, stillExists) >= tomb.deletedAt) {
        supersededTombstoneKeys.push(tombKey);
        continue;
      }
      if (!stillExists) {
        tombstonesToPush.push(tomb);
      }
    }

    // Terapkan seluruh pembaruan dari cloud secara atomik dalam satu transaksi Dexie
    if (localChanges.size > 0) {
      const tableList = SYNC_TABLES as unknown as string[];
      await db.transaction('rw', tableList, async () => {
        for (const [table, changes] of localChanges.entries()) {
          const targetTable = (
            db as unknown as Record<
              string,
              {
                bulkPut: (items: unknown[]) => Promise<unknown>;
                bulkDelete: (keys: unknown[]) => Promise<void>;
              }
            >
          )[table];
          if (changes.toPut.length > 0) {
            await targetTable.bulkPut(changes.toPut);
          }
          if (changes.toDelete.length > 0) {
            await targetTable.bulkDelete(changes.toDelete);
          }
        }
      });
    }

    // Bersihkan tombstone usang dari antrean lokal
    if (supersededTombstoneKeys.length > 0) {
      const updatedMap = this.loadPendingTombstones();
      for (const k of supersededTombstoneKeys) {
        updatedMap.delete(k);
      }
      this.savePendingTombstones(updatedMap);
    }

    if (pulled > 0 || deletedLocally > 0) {
      remoteSyncRevision.value++;
    }

    return {
      pulled,
      deletedLocally,
      revived,
      rowsToPush,
      tombstonesToPush,
      supersededTombstoneKeys,
    };
  }

  private async performSyncCycle(): Promise<SyncNowResult> {
    try {
      const client = await this.getClient();

      // 1. Pull & Merge lebih dulu (anti-timpa, anti-kosong)
      const mergeRes = await this.pullAndMergeInternal(client);

      // 2. Push baris lokal baru / lebih baru / hasil hidupkan kembali tombstone warisan
      let pushed = 0;
      if (mergeRes.rowsToPush.length > 0) {
        pushed = await this.upsertActiveRows(client, mergeRes.rowsToPush);
      }

      // 3. Push tombstone eksplisit b40
      let tombstoned = 0;
      if (mergeRes.tombstonesToPush.length > 0) {
        tombstoned = await this.upsertExplicitTombstones(client, mergeRes.tombstonesToPush);
        const map = this.loadPendingTombstones();
        for (const t of mergeRes.tombstonesToPush) {
          const key = `${t.tableName}:${t.rowId}`;
          const cur = map.get(key);
          if (cur && cur.deletedAt <= t.deletedAt) {
            map.delete(key);
          }
        }
        this.savePendingTombstones(map);
      }

      const at = Date.now();
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(LAST_SYNC_STORAGE_KEY, String(at));
      }

      this.retryAttempt = 0;
      this.lastScheduledRetryDelayMs = null;
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }

      return {
        pulled: mergeRes.pulled,
        deletedLocally: mergeRes.deletedLocally,
        pushed,
        tombstoned,
        revived: mergeRes.revived,
        at,
      };
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      this.recordErrorLog(msg);
      if (err instanceof AppError) throw err;
      throw new AppError('Gagal sinkronisasi: ' + msg);
    }
  }

  /**
   * Satu pintu sinkronisasi dua arah: pull-merge terlebih dahulu, lalu push.
   * Dilindungi mutex: pemicu saat sync berjalan menandai `needsResync` agar dijalankan sesudahnya.
   */
  public async syncNow(): Promise<SyncNowResult> {
    if (this.syncInFlight) {
      this.needsResync = true;
      return this.syncInFlight;
    }

    const runner = (async (): Promise<SyncNowResult> => {
      let lastResult!: SyncNowResult;
      do {
        this.needsResync = false;
        lastResult = await this.performSyncCycle();
      } while (this.needsResync);
      return lastResult;
    })();

    this.syncInFlight = runner;
    try {
      return await runner;
    } finally {
      this.syncInFlight = null;
    }
  }

  /**
   * Push lokal ke cloud TANPA tombstone-by-absence (Tugas 1.1 & 1.2).
   * Bila lokal kosong dan cloud berisi, tarik-gabung dulu agar tidak pernah menimpa cloud.
   */
  public async pushAll(): Promise<{ pushed: number; tombstoned: number; at: number }> {
    try {
      const client = await this.getClient();

      // Guard anti-kosong (Tugas 1.2): lokal kosong saat cloud berisi -> pull-merge dulu
      if ((await this.isLocalEmpty()) && (await this.hasCloudData())) {
        const syncRes = await this.syncNow();
        return {
          pushed: syncRes.pushed,
          tombstoned: syncRes.tombstoned,
          at: syncRes.at,
        };
      }

      const itemsToUpsert: Array<{ table: SyncTableName; row: Record<string, unknown>; ts: number }> = [];

      for (const table of SYNC_TABLES) {
        const rows = await (
          db as unknown as Record<string, { toArray: () => Promise<Record<string, unknown>[]> }>
        )[table].toArray();

        for (const row of rows) {
          itemsToUpsert.push({
            table,
            row,
            ts: getRowTimestamp(table, row) || Date.now(),
          });
        }
      }

      const pushed = await this.upsertActiveRows(client, itemsToUpsert);

      // Hanya kirim tombstone eksplisit dari antrean lokal (TIDAK ada tombstone-by-absence)
      const pendingTombs = this.getPendingTombstones();
      let tombstoned = 0;
      if (pendingTombs.length > 0) {
        tombstoned = await this.upsertExplicitTombstones(client, pendingTombs);
        this.clearPendingTombstones();
      }

      const at = Date.now();
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(LAST_SYNC_STORAGE_KEY, String(at));
      }

      return { pushed, tombstoned, at };
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      this.recordErrorLog(msg);
      if (err instanceof AppError) throw err;
      throw new AppError('Gagal sinkronisasi: ' + msg);
    }
  }

  /**
   * Tarik & gabung data cloud secara aman (non-destruktif).
   */
  public async pullAll(): Promise<{ pulled: number; at: number }> {
    try {
      const client = await this.getClient();
      const res = await this.pullAndMergeInternal(client);
      const at = Date.now();
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(LAST_SYNC_STORAGE_KEY, String(at));
      }
      return { pulled: res.pulled, at };
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      this.recordErrorLog(msg);
      if (err instanceof AppError) throw err;
      throw new AppError('Gagal sinkronisasi: ' + msg);
    }
  }

  public async hasCloudData(): Promise<boolean> {
    try {
      const client = await this.getClient();
      const { data, count, error } = await client
        .from('bk_sync')
        .select('table_name', { count: 'exact' })
        .eq('deleted', false)
        .limit(1);

      if (error) {
        throw new AppError('Gagal sinkronisasi: ' + error.message);
      }

      if (typeof count === 'number') {
        return count > 0;
      }
      return Boolean(data && data.length > 0);
    } catch (err: unknown) {
      if (err instanceof AppError) throw err;
      throw new AppError('Gagal sinkronisasi: ' + getErrorMessage(err));
    }
  }

  public async isLocalEmpty(): Promise<boolean> {
    const usersCount = await db.users.count();
    const txCount = await db.transactions.count();
    return usersCount === 0 && txCount === 0;
  }

  // --- Otomatisasi Sync di Belakang Layar (Debounce, Realtime, Resume, Online, Berkala, Backoff) ---

  private scheduleBackoffRetry(): void {
    if (!this.canRunAutoSync()) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const idx = Math.min(this.retryAttempt, RETRY_DELAYS_MS.length - 1);
    const delayMs = RETRY_DELAYS_MS[idx]!;
    this.retryAttempt = Math.min(this.retryAttempt + 1, RETRY_DELAYS_MS.length);
    this.lastScheduledRetryDelayMs = delayMs;

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.runBackgroundSync();
    }, delayMs);
  }

  public async runBackgroundSync(): Promise<SyncNowResult | null> {
    if (!this.canRunAutoSync()) return null;
    try {
      return await this.syncNow();
    } catch {
      this.scheduleBackoffRetry();
      return null;
    }
  }

  /**
   * Menunggu sync awal bila sedang berjalan (tanpa memicu resync duplikat),
   * atau menjalankan background sync bila belum ada yang berjalan.
   */
  public async ensureInitialSync(): Promise<SyncNowResult | null> {
    if (!this.canRunAutoSync()) return null;
    if (this.syncInFlight) {
      try {
        return await this.syncInFlight;
      } catch {
        return null;
      }
    }
    return await this.runBackgroundSync();
  }

  public scheduleSync(reason: SyncScheduleReason = 'master'): void {
    if (!this.canRunAutoSync()) return;

    const delayMs = DEBOUNCE_DELAYS_MS[reason] ?? 3000;
    const now = Date.now();
    const newTarget = now + delayMs;

    // Jika sudah ada timer transaksi yang lebih cepat dan masih lebih awal, jangan perlambat menjadi master
    if (this.debounceTimer && reason === 'master' && this.debounceTargetAt > 0 && this.debounceTargetAt <= newTarget) {
      return;
    }

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    this.debounceTargetAt = newTarget;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.debounceTargetAt = 0;
      void this.runBackgroundSync();
    }, delayMs);
  }

  public async subscribeRealtime(client?: SupabaseClient): Promise<void> {
    try {
      const targetClient = client || (await this.getClient());
      if (this.realtimeChannel) return;
      if (typeof (targetClient as unknown as { channel?: unknown }).channel !== 'function') return;

      const channel = targetClient
        .channel('bk_sync_changes')
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'bk_sync' },
          (payload: { new?: { table_name?: string; row_id?: string; updated_at?: string } }) => {
            if (this.isOwnRealtimeEcho(payload?.new)) return;
            this.scheduleSync('realtime');
          }
        );

      if (typeof channel?.subscribe === 'function') {
        channel.subscribe();
      }
      this.realtimeChannel = channel;
    } catch {
      // Realtime opsional: bila gagal, pemicu berkala & resume tetap aktif sebagai cadangan
    }
  }

  public startAutoSync(): void {
    if (this.autoSyncStarted) return;
    if (!this.canRunAutoSync()) return;
    this.autoSyncStarted = true;

    // 1. Visibility / Resume listener
    if (typeof document !== 'undefined') {
      this.visibilityHandler = () => {
        if (document.visibilityState === 'visible') {
          void this.runBackgroundSync();
        }
      };
      document.addEventListener('visibilitychange', this.visibilityHandler);
    }

    // 2. Koneksi internet kembali online
    if (typeof window !== 'undefined') {
      this.onlineHandler = () => {
        this.retryAttempt = 0;
        this.lastScheduledRetryDelayMs = null;
        if (this.retryTimer) {
          clearTimeout(this.retryTimer);
          this.retryTimer = null;
        }
        void this.runBackgroundSync();
      };
      window.addEventListener('online', this.onlineHandler);
    }

    // 3. Capacitor Native App resume
    try {
      if (Capacitor.isNativePlatform()) {
        const handlePromise = App.addListener('appStateChange', ({ isActive }) => {
          if (isActive) {
            void this.runBackgroundSync();
          }
        });
        void Promise.resolve(handlePromise).then((handle) => {
          this.appStateListenerRemove = () => handle.remove();
        }).catch(() => {});
      }
    } catch {
      // Abaikan jika plugin App tidak tersedia di web/test
    }

    // 4. Interval berkala 60 detik selama aplikasi terbuka
    this.periodicTimer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        void this.runBackgroundSync();
      }
    }, PERIODIC_SYNC_INTERVAL_MS);

    // 5. Subscribe Realtime (non-blocking)
    void this.subscribeRealtime();
  }

  public stopAutoSync(): void {
    this.autoSyncStarted = false;
    this.needsResync = false;
    this.retryAttempt = 0;
    this.lastScheduledRetryDelayMs = null;
    this.debounceTargetAt = 0;
    this.recentOwnPushes.clear();

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
    if (typeof document !== 'undefined' && this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    if (typeof window !== 'undefined' && this.onlineHandler) {
      window.removeEventListener('online', this.onlineHandler);
      this.onlineHandler = null;
    }
    if (this.appStateListenerRemove) {
      try {
        void this.appStateListenerRemove();
      } catch {
        // Abaikan
      }
      this.appStateListenerRemove = null;
    }
    if (this.realtimeChannel) {
      try {
        if (this.client && typeof (this.client as unknown as { removeChannel?: unknown }).removeChannel === 'function') {
          void this.client.removeChannel(this.realtimeChannel);
        } else if (typeof (this.realtimeChannel as unknown as { unsubscribe?: unknown }).unsubscribe === 'function') {
          void this.realtimeChannel.unsubscribe();
        }
      } catch {
        // Abaikan
      }
      this.realtimeChannel = null;
    }
  }
}

export const supabaseSyncService = new SupabaseSyncService();
