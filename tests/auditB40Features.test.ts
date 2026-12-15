import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { db } from '../src/db/database';
import {
  supabaseSyncService,
  remoteSyncRevision,
  SYNC_TABLES,
} from '../src/services/supabaseSyncService';
import { authService } from '../src/services/authService';
import { accountService } from '../src/services/accountService';
import { productService } from '../src/services/productService';
import { transactionService } from '../src/services/transactionService';
import { shiftService } from '../src/services/shiftService';
import { APP_BUILD, APP_VERSION } from '../src/core/constants';
import { useAuthStore } from '../src/stores/authStore';
import { useSettingsStore } from '../src/stores/settingsStore';
import LoginView from '../src/views/LoginView.vue';
import SettingsView from '../src/views/SettingsView.vue';
import App from '../src/App.vue';
import SearchableSelect from '../src/components/SearchableSelect.vue';
import { waitFor, waitForText } from './helpers/testUtils';

interface CloudRow {
  table_name: string;
  row_id: string;
  data: Record<string, unknown>;
  updated_at: string;
  deleted: boolean;
}

interface RealtimeHandlerEntry {
  event: string;
  cb: (payload: { eventType: string; new: CloudRow; old: Partial<CloudRow> }) => void;
}

function createFakeCloudClient(options?: {
  initialRows?: CloudRow[];
  shouldFail?: () => boolean;
  onSelectHook?: () => Promise<void>;
}) {
  const store = new Map<string, CloudRow>();
  for (const row of options?.initialRows ?? []) {
    store.set(`${row.table_name}:${row.row_id}`, structuredClone(row));
  }

  let selectCallCount = 0;
  let upsertCallCount = 0;
  const realtimeHandlers: RealtimeHandlerEntry[] = [];

  function cloneRow(row: CloudRow): CloudRow {
    return structuredClone(row);
  }

  function makeQueryBuilder() {
    let filterEq: { col: string; val: unknown } | null = null;
    const orders: { col: string; ascending: boolean }[] = [];
    let rangeBounds: { from: number; to: number } | null = null;
    let limitCount: number | null = null;
    let isUpsert = false;
    let upsertPayload: CloudRow[] = [];

    const execute = async (): Promise<{ data: CloudRow[] | null; error: { message: string } | null }> => {
      if (options?.shouldFail?.()) {
        return { data: null, error: { message: 'Simulated network offline' } };
      }

      if (isUpsert) {
        upsertCallCount++;
        for (const item of upsertPayload) {
          store.set(`${item.table_name}:${item.row_id}`, cloneRow(item));
        }
        return { data: upsertPayload.map(cloneRow), error: null };
      }

      selectCallCount++;
      if (options?.onSelectHook) {
        await options.onSelectHook();
      }

      let rows = Array.from(store.values()).map(cloneRow);
      if (filterEq) {
        const { col, val } = filterEq;
        rows = rows.filter((r) => (r as unknown as Record<string, unknown>)[col] === val);
      }
      if (orders.length > 0) {
        rows.sort((a, b) => {
          for (const o of orders) {
            const av = String((a as unknown as Record<string, unknown>)[o.col] ?? '');
            const bv = String((b as unknown as Record<string, unknown>)[o.col] ?? '');
            if (av !== bv) {
              return o.ascending ? av.localeCompare(bv) : bv.localeCompare(av);
            }
          }
          return 0;
        });
      }
      if (rangeBounds) {
        rows = rows.slice(rangeBounds.from, rangeBounds.to + 1);
      } else if (limitCount !== null) {
        rows = rows.slice(0, limitCount);
      }
      return { data: rows, error: null };
    };

    const builder = {
      select(_cols?: string) {
        return builder;
      },
      eq(col: string, val: unknown) {
        filterEq = { col, val };
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orders.push({ col, ascending: opts?.ascending ?? true });
        return builder;
      },
      range(from: number, to: number) {
        rangeBounds = { from, to };
        return builder;
      },
      limit(count: number) {
        limitCount = count;
        return builder;
      },
      upsert(rows: CloudRow | CloudRow[], _opts?: { onConflict?: string }) {
        isUpsert = true;
        upsertPayload = Array.isArray(rows) ? rows : [rows];
        return builder;
      },
      then<TResult1 = { data: CloudRow[] | null; error: { message: string } | null }, TResult2 = never>(
        onfulfilled?:
          | ((value: { data: CloudRow[] | null; error: { message: string } | null }) => TResult1 | PromiseLike<TResult1>)
          | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ): Promise<TResult1 | TResult2> {
        return execute().then(onfulfilled, onrejected);
      },
    };

    return builder;
  }

  const channelObj = {
    on(
      _type: string,
      filter: { event?: string },
      cb: (payload: { eventType: string; new: CloudRow; old: Partial<CloudRow> }) => void
    ) {
      realtimeHandlers.push({ event: filter?.event ?? '*', cb });
      return channelObj;
    },
    subscribe(statusCb?: (status: string) => void) {
      statusCb?.('SUBSCRIBED');
      return channelObj;
    },
  };

  const client = {
    from(table: string) {
      if (table !== 'bk_sync') {
        throw new Error(`Unexpected table ${table}`);
      }
      return makeQueryBuilder();
    },
    channel(_name: string) {
      return channelObj;
    },
    removeChannel(_ch: unknown) {
      realtimeHandlers.length = 0;
      return Promise.resolve('ok');
    },
  } as unknown as SupabaseClient;

  return {
    client,
    store,
    getRow(tableName: string, rowId: string) {
      return store.get(`${tableName}:${rowId}`);
    },
    getAllRows(tableName?: string) {
      const all = Array.from(store.values());
      return tableName ? all.filter((r) => r.table_name === tableName) : all;
    },
    getSelectCallCount: () => selectCallCount,
    getUpsertCallCount: () => upsertCallCount,
    emitRealtime(row: CloudRow, eventType: 'INSERT' | 'UPDATE' = 'INSERT') {
      store.set(`${row.table_name}:${row.row_id}`, cloneRow(row));
      for (const h of realtimeHandlers) {
        h.cb({ eventType, new: cloneRow(row), old: {} });
      }
    },
  };
}

interface PhoneSnapshot {
  tables: Record<string, unknown[]>;
  tombstonesRaw: string | null;
}

async function savePhoneState(): Promise<PhoneSnapshot> {
  const tables: Record<string, unknown[]> = {};
  for (const t of db.tables) {
    tables[t.name] = structuredClone(await t.toArray());
  }
  return {
    tables,
    tombstonesRaw: localStorage.getItem('buku_konter_sync_tombstones_v2'),
  };
}

async function loadPhoneState(snap: PhoneSnapshot): Promise<void> {
  await Promise.all(db.tables.map((t) => t.clear()));
  for (const t of db.tables) {
    const rows = snap.tables[t.name] ?? [];
    if (rows.length > 0) {
      await t.bulkAdd(structuredClone(rows));
    }
  }
  if (snap.tombstonesRaw === null) {
    localStorage.removeItem('buku_konter_sync_tombstones_v2');
  } else {
    localStorage.setItem('buku_konter_sync_tombstones_v2', snap.tombstonesRaw);
  }
}

async function resetLocalState() {
  supabaseSyncService.stopAutoSync();
  supabaseSyncService.setCustomClient(null);
  supabaseSyncService.setTestAutoSyncEnabled(false);
  supabaseSyncService.clearPendingTombstones();
  await Promise.all(db.tables.map((t) => t.clear()));
  localStorage.clear();
  remoteSyncRevision.value = 0;
}

describe('Audit b40 — Sinkronisasi Otomatis Multi-HP & Spasi Dropdown', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    await resetLocalState();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await flushPromises();
    await new Promise((r) => setTimeout(r, 20));
    await flushPromises();
    await resetLocalState();
  });

  it('3.1 HP A punya transaksi X, HP B kosong transaksi -> B sync otomatis -> X tetap ada di cloud & muncul di B', async () => {
    const cloud = createFakeCloudClient();
    supabaseSyncService.setCustomClient(cloud.client);

    const owner = await authService.createOwner('Owner Utama', '123456');
    const kasId = await accountService.addAccount({
      name: 'Kas Kecil',
      type: 'kas',
      initialBalance: 1_000_000,
    });
    const briId = await accountService.addAccount({
      name: 'Bank BRI',
      type: 'bank',
      initialBalance: 5_000_000,
    });
    const shiftId = await shiftService.openShift({
      userId: owner.id,
      kasAwalFisik: 1_000_000,
    });

    const txId = await transactionService.addTransaction(
      {
        layanan: 'transfer',
        nominal: 250_000,
        fee: 5_000,
        feePaidBy: 'cash',
        feeManualOverride: true,
        paymentMethod: 'tunai',
        date: Date.now(),
        sourceAccountId: briId,
        paymentAccountId: kasId,
        referenceNo: '1234567890',
        note: 'Transaksi X dari HP A',
      },
      { actorUserId: owner.id, shiftId }
    );

    await supabaseSyncService.syncNow();
    const cloudTxBefore = cloud.getRow('transactions', txId);
    expect(cloudTxBefore).toBeDefined();
    expect(cloudTxBefore?.deleted).toBe(false);

    // Simulasi HP B yang belum punya transaksi sama sekali (tapi sudah buka app / punya lokal kosong di tabel transaksi)
    await Promise.all([
      db.transactions.clear(),
      db.transactionItems.clear(),
      db.accountLedger.clear(),
      db.shifts.clear(),
      db.users.clear(),
      db.accounts.clear(),
      db.customers.clear(),
    ]);
    supabaseSyncService.clearPendingTombstones();

    expect(await db.transactions.count()).toBe(0);

    // B membuka aplikasi / menjalankan syncNow tanpa menekan tombol apa pun
    await supabaseSyncService.syncNow();

    // X tidak dihapus di cloud dan muncul di HP B
    const cloudTxAfter = cloud.getRow('transactions', txId);
    expect(cloudTxAfter?.deleted).toBe(false);
    const localTxOnB = await db.transactions.get(txId);
    expect(localTxOnB).toBeDefined();
    expect(localTxOnB?.nominal).toBe(250_000);
    expect(localTxOnB?.fee).toBe(5_000);
    expect(localTxOnB?.referenceNo).toBe('1234567890');
    expect(localTxOnB?.note).toBe('Transaksi X dari HP A');
  });

  it('3.2 HP A dan B membuat transaksi berbeda saat offline -> setelah online & sync, cloud dan kedua HP berisi KEDUA transaksi', async () => {
    const cloud = createFakeCloudClient();
    supabaseSyncService.setCustomClient(cloud.client);

    // Setup awal bersama di A -> sync -> clone ke B
    const owner = await authService.createOwner('Owner', '123456');
    const kasId = await accountService.addAccount({
      name: 'Kas Kecil',
      type: 'kas',
      initialBalance: 2_000_000,
    });
    const briId = await accountService.addAccount({
      name: 'Bank BRI',
      type: 'bank',
      initialBalance: 10_000_000,
    });
    const shiftAId = await shiftService.openShift({
      userId: owner.id,
      kasAwalFisik: 2_000_000,
    });
    await supabaseSyncService.syncNow();

    const snapAInitial = await savePhoneState();
    const snapBInitial = structuredClone(snapAInitial);

    // Offline di HP A: buat transaksi A1
    let offline = true;
    const flakyCloud = createFakeCloudClient({
      initialRows: cloud.getAllRows(),
      shouldFail: () => offline,
    });
    supabaseSyncService.setCustomClient(flakyCloud.client);

    const txA1 = await transactionService.addTransaction(
      {
        layanan: 'transfer',
        nominal: 100_000,
        fee: 3_000,
        feePaidBy: 'cash',
        feeManualOverride: true,
        paymentMethod: 'tunai',
        date: Date.now(),
        sourceAccountId: briId,
        paymentAccountId: kasId,
        referenceNo: '111111',
      },
      { actorUserId: owner.id, shiftId: shiftAId }
    );
    const snapAWithTx = await savePhoneState();

    // Offline di HP B: buat transaksi B1
    await loadPhoneState(snapBInitial);
    const txB1 = await transactionService.addTransaction(
      {
        layanan: 'transfer',
        nominal: 200_000,
        fee: 5_000,
        feePaidBy: 'cash',
        feeManualOverride: true,
        paymentMethod: 'tunai',
        date: Date.now(),
        sourceAccountId: briId,
        paymentAccountId: kasId,
        referenceNo: '222222',
      },
      { actorUserId: owner.id, shiftId: shiftAId }
    );
    const snapBWithTx = await savePhoneState();

    // Kembali online
    offline = false;

    // A sync dulu
    await loadPhoneState(snapAWithTx);
    await supabaseSyncService.syncNow();
    const snapAAfterSync1 = await savePhoneState();

    // B sync (pull A1 + push B1)
    await loadPhoneState(snapBWithTx);
    await supabaseSyncService.syncNow();
    const bTxs = await db.transactions.toArray();
    expect(bTxs.map((t) => t.id).sort()).toEqual([txA1, txB1].sort());

    // A sync lagi (pull B1)
    await loadPhoneState(snapAAfterSync1);
    await supabaseSyncService.syncNow();
    const aTxs = await db.transactions.toArray();
    expect(aTxs.map((t) => t.id).sort()).toEqual([txA1, txB1].sort());

    // Cloud berisi kedua transaksi aktif
    expect(flakyCloud.getRow('transactions', txA1)?.deleted).toBe(false);
    expect(flakyCloud.getRow('transactions', txB1)?.deleted).toBe(false);
  });

  it('3.3 Baris sama diubah di dua HP -> waktu ubah terbaru menang dan konsisten di kedua HP', async () => {
    const cloud = createFakeCloudClient();
    supabaseSyncService.setCustomClient(cloud.client);

    let nowMs = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    const owner = await authService.createOwner('Owner', '123456');
    const prodId = await productService.addProduct(
      {
        name: 'Voucher Tsel 3GB',
        category: 'voucher',
        operator: 'Telkomsel',
        modal: 10_000,
        hargaJual: 12_000,
        stock: 10,
        stockMin: 2,
        isActive: true,
      },
      { actorUserId: owner.id }
    );
    await supabaseSyncService.syncNow();
    const baseSnap = await savePhoneState();

    // HP A ubah lebih awal (now + 1000) -> harga 15.000
    nowMs = 1_700_000_001_000;
    await productService.updateProduct(prodId, { hargaJual: 15_000 }, { actorUserId: owner.id });
    const snapA = await savePhoneState();

    // HP B ubah lebih baru (now + 5000) -> harga 22.000
    await loadPhoneState(baseSnap);
    nowMs = 1_700_000_005_000;
    await productService.updateProduct(prodId, { hargaJual: 22_000 }, { actorUserId: owner.id });
    const snapB = await savePhoneState();

    // A sync dulu -> cloud 15.000
    await loadPhoneState(snapA);
    nowMs = 1_700_000_006_000;
    await supabaseSyncService.syncNow();
    const snapAAfter1 = await savePhoneState();

    // B sync -> B lebih baru (t=5000 > t=1000) -> B menang & push 22.000 ke cloud
    await loadPhoneState(snapB);
    await supabaseSyncService.syncNow();
    expect((await db.products.get(prodId))?.hargaJual).toBe(22_000);

    // A sync lagi -> A menerima 22.000
    await loadPhoneState(snapAAfter1);
    await supabaseSyncService.syncNow();
    expect((await db.products.get(prodId))?.hargaJual).toBe(22_000);
    expect(cloud.getRow('products', prodId)?.data.hargaJual).toBe(22_000);
  });

  it('3.4 Hapus eksplisit di A menghapus di B; tidak-ada di B tidak menghapus A/cloud; tombstone warisan pra-b40 tidak menghapus lokal & dihidupkan kembali', async () => {
    let nowMs = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    const cloud = createFakeCloudClient();
    supabaseSyncService.setCustomClient(cloud.client);

    const owner = await authService.createOwner('Owner', '123456');
    const prodDeleteId = await productService.addProduct(
      {
        name: 'Produk Dihapus Eksplisit',
        category: 'aksesoris',
        operator: 'Robot',
        modal: 10_000,
        hargaJual: 15_000,
        stock: 5,
        stockMin: 1,
        isActive: true,
      },
      { actorUserId: owner.id }
    );
    const prodKeepId = await productService.addProduct(
      {
        name: 'Produk Tetap Ada',
        category: 'aksesoris',
        operator: 'Robot',
        modal: 20_000,
        hargaJual: 30_000,
        stock: 5,
        stockMin: 1,
        isActive: true,
      },
      { actorUserId: owner.id }
    );
    const prodLegacyId = await productService.addProduct(
      {
        name: 'Produk Legacy Pra-b40',
        category: 'voucher',
        operator: 'XL',
        modal: 12_000,
        hargaJual: 15_000,
        stock: 3,
        stockMin: 1,
        isActive: true,
      },
      { actorUserId: owner.id }
    );

    await supabaseSyncService.syncNow();
    const snapA = await savePhoneState();

    // Siapkan HP B punya semua produk awalnya
    const snapB = structuredClone(snapA);

    // Inject tombstone warisan pra-b40 di cloud (tanpa __syncTombstoneV2) untuk prodLegacyId
    // dan juga satu baris ghost yang tidak ada di A maupun B
    cloud.store.set(`products:${prodLegacyId}`, {
      table_name: 'products',
      row_id: prodLegacyId,
      data: {
        ...(await db.products.get(prodLegacyId))!,
        updatedAt: nowMs - 10_000,
      },
      updated_at: new Date(nowMs + 1000).toISOString(),
      deleted: true,
    });
    cloud.store.set('products:ghost-legacy-only', {
      table_name: 'products',
      row_id: 'ghost-legacy-only',
      data: { id: 'ghost-legacy-only', name: 'Ghost' },
      updated_at: new Date(nowMs + 1000).toISOString(),
      deleted: true,
    });

    // Di HP A: hapus eksplisit prodDeleteId pada t + 2000
    await loadPhoneState(snapA);
    nowMs = 1_700_000_002_000;
    await productService.deleteProduct(prodDeleteId, { actorUserId: owner.id });

    // A sync:
    // - prodDeleteId dikirim sebagai tombstone eksplisit V2
    // - prodLegacyId yang masih ada di A dihidupkan kembali (`deleted: false`)
    // - ghost-legacy-only diabaikan (tidak ditambahkan ke A)
    const resA = await supabaseSyncService.syncNow();
    expect(resA.tombstoned).toBeGreaterThanOrEqual(1);
    expect(resA.revived).toBeGreaterThanOrEqual(1);
    expect(cloud.getRow('products', prodDeleteId)?.deleted).toBe(true);
    expect(cloud.getRow('products', prodDeleteId)?.data.__syncTombstoneV2).toBe(true);
    expect(cloud.getRow('products', prodLegacyId)?.deleted).toBe(false);
    expect(await db.products.get(prodLegacyId)).toBeDefined();
    expect(await db.products.get('ghost-legacy-only')).toBeUndefined();

    // Di HP B: hapus prodKeepId HANYA lewat clear lokal tanpa recordDelete (simulasi B tidak punya baris tsb)
    await loadPhoneState(snapB);
    await db.products.delete(prodKeepId);
    supabaseSyncService.clearPendingTombstones();

    // B sync:
    // - prodDeleteId ikut terhapus di B karena tombstone eksplisit V2 lebih baru
    // - prodKeepId yang sekadar tidak ada di B TIDAK menghapus cloud, justru ditarik kembali ke B
    const resB = await supabaseSyncService.syncNow();
    expect(resB.deletedLocally).toBeGreaterThanOrEqual(1);
    expect(await db.products.get(prodDeleteId)).toBeUndefined();
    expect(cloud.getRow('products', prodKeepId)?.deleted).toBe(false);
    expect(await db.products.get(prodKeepId)).toBeDefined();
  });

  it('3.5a Debounce transaksi (<=1-2 dtk, non-blocking) dan coalesce dua pemicu cepat', async () => {
    const cloud = createFakeCloudClient();
    supabaseSyncService.setCustomClient(cloud.client);

    const owner = await authService.createOwner('Owner', '123456');
    const kasId = await accountService.addAccount({
      name: 'Kas Kecil',
      type: 'kas',
      initialBalance: 1_000_000,
    });
    const briId = await accountService.addAccount({
      name: 'Bank BRI',
      type: 'bank',
      initialBalance: 5_000_000,
    });
    const shiftId = await shiftService.openShift({
      userId: owner.id,
      kasAwalFisik: 1_000_000,
    });

    supabaseSyncService.stopAutoSync();

    // 1. Simpan transaksi tidak menunggu sync & otomatis masuk cloud dalam <= 2 detik
    const t0 = Date.now();
    const txId = await transactionService.addTransaction(
      {
        layanan: 'transfer',
        nominal: 150_000,
        fee: 5_000,
        feePaidBy: 'cash',
        feeManualOverride: true,
        paymentMethod: 'tunai',
        date: Date.now(),
        sourceAccountId: briId,
        paymentAccountId: kasId,
        referenceNo: '987654',
      },
      { actorUserId: owner.id, shiftId }
    );
    const saveElapsedMs = Date.now() - t0;
    expect(txId).toBeTruthy();
    expect(saveElapsedMs).toBeLessThan(800);
    expect(cloud.getRow('transactions', txId)).toBeUndefined();

    await waitFor(
      () => {
        expect(cloud.getRow('transactions', txId)?.deleted).toBe(false);
      },
      { timeout: 2500, interval: 50 }
    );
    expect(Date.now() - t0).toBeLessThan(2500);

    // 2. Uji coalesce & jadwal debounce dengan fake timers (syncNow dimock agar tidak menyentuh IndexedDB)
    supabaseSyncService.stopAutoSync();
    vi.useFakeTimers();
    const syncSpy = vi.spyOn(supabaseSyncService, 'syncNow').mockResolvedValue({
      pulled: 0,
      deletedLocally: 0,
      pushed: 0,
      tombstoned: 0,
      revived: 0,
      at: Date.now(),
    });

    supabaseSyncService.scheduleSync('transaction');
    await vi.advanceTimersByTimeAsync(200);
    supabaseSyncService.scheduleSync('transaction');
    await vi.advanceTimersByTimeAsync(750);
    expect(syncSpy).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(300);
    expect(syncSpy).toHaveBeenCalledTimes(1);
  });

  it('3.5b Mutex mencegah sync bersamaan dan menandai needsResync untuk siklus susulan', async () => {
    let releaseSelect: (() => void) | null = null;
    let aborted = false;
    let activeSyncs = 0;
    let maxConcurrent = 0;
    let callIdx = 0;
    const lockCloud = createFakeCloudClient({
      onSelectHook: async () => {
        callIdx++;
        if (callIdx <= 2 && !aborted) {
          activeSyncs++;
          maxConcurrent = Math.max(maxConcurrent, activeSyncs);
          await new Promise<void>((resolve) => {
            releaseSelect = resolve;
          });
          activeSyncs--;
        }
      },
    });
    supabaseSyncService.setCustomClient(lockCloud.client);

    const originalSync = supabaseSyncService.syncNow.bind(supabaseSyncService);
    let syncTotalCalls = 0;
    const countSpy = vi.spyOn(supabaseSyncService, 'syncNow').mockImplementation(async () => {
      syncTotalCalls++;
      return originalSync();
    });

    const p1 = supabaseSyncService.runBackgroundSync();
    let p2: Promise<unknown> | null = null;
    let stage = 'init';
    try {
      stage = 'wait-call-1';
      await waitFor(
        () => {
          expect(releaseSelect, `stage=${stage}, callIdx=${callIdx}, syncTotal=${syncTotalCalls}`).not.toBeNull();
        },
        { timeout: 1000, interval: 10 }
      );

      stage = 'call-p2';
      p2 = supabaseSyncService.runBackgroundSync();
      expect(maxConcurrent).toBe(1);
      expect(syncTotalCalls).toBe(2);

      // Lepas siklus 1 -> harus memicu siklus ke-2 secara berurutan (bukan paralel)
      stage = 'release-1';
      const r1 = releaseSelect!;
      releaseSelect = null;
      r1();
      stage = 'wait-call-2';
      await waitFor(
        () => {
          expect(releaseSelect, `stage=${stage}, callIdx=${callIdx}, syncTotal=${syncTotalCalls}`).not.toBeNull();
        },
        { timeout: 1000, interval: 10 }
      );
      expect(maxConcurrent).toBe(1);

      stage = 'release-2';
      const r2 = releaseSelect!;
      releaseSelect = null;
      r2();
      await Promise.all([p1, p2]);
      expect(maxConcurrent).toBe(1);
      expect(callIdx).toBe(2);
    } finally {
      aborted = true;
      if (releaseSelect) {
        (releaseSelect as () => void)();
        releaseSelect = null;
      }
      countSpy.mockRestore();
    }
  });

  it('3.5c Realtime perubahan bk_sync dari HP lain memicu sync dan mengabaikan echo push sendiri', async () => {
    const rtCloud = createFakeCloudClient();
    supabaseSyncService.setCustomClient(rtCloud.client);

    const owner = await authService.createOwner('Owner RT', '123456');
    supabaseSyncService.stopAutoSync();
    await supabaseSyncService.syncNow();
    const pushedOwnerRow = rtCloud.getRow('users', owner.id)!;
    expect(pushedOwnerRow).toBeDefined();

    vi.useFakeTimers();
    await supabaseSyncService.subscribeRealtime(rtCloud.client);
    const rtSpy = vi.spyOn(supabaseSyncService, 'syncNow').mockResolvedValue({
      pulled: 1,
      deletedLocally: 0,
      pushed: 0,
      tombstoned: 0,
      revived: 0,
      at: Date.now(),
    });

    // 1. Echo push sendiri harus diabaikan
    rtCloud.emitRealtime(pushedOwnerRow, 'UPDATE');
    await vi.advanceTimersByTimeAsync(400);
    expect(rtSpy).toHaveBeenCalledTimes(0);

    // 2. Perubahan dari HP lain memicu sync
    rtCloud.emitRealtime({
      table_name: 'transactions',
      row_id: 'tx-from-other-phone',
      data: {
        id: 'tx-from-other-phone',
        layanan: 'pemasukan_lain',
        nominal: 50_000,
        fee: 0,
        isHutang: false,
        status: 'lunas',
        createdBy: owner.id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      updated_at: new Date().toISOString(),
      deleted: false,
    });

    await vi.advanceTimersByTimeAsync(350);
    expect(rtSpy).toHaveBeenCalledTimes(1);
  });

  it('3.6 HP baru data kosong + cloud berisi -> ditarik otomatis sebelum login tanpa tombol; cloud kosong -> link buat akun tampil', async () => {
    // Kasus A: Cloud punya akun owner, HP baru lokal kosong
    const cloudWithOwner = createFakeCloudClient({
      initialRows: [
        {
          table_name: 'users',
          row_id: 'owner-cloud-1',
          data: {
            id: 'owner-cloud-1',
            name: 'Bos Cloud',
            role: 'owner',
            pinHash: 'dummy-hash',
            isActive: true,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
          },
          updated_at: new Date(1_700_000_000_000).toISOString(),
          deleted: false,
        },
      ],
    });
    supabaseSyncService.setCustomClient(cloudWithOwner.client);

    const routerA = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/login', component: LoginView },
        { path: '/setup-owner', component: { template: '<div>setup</div>' } },
        { path: '/', component: { template: '<div>home</div>' } },
      ],
    });
    await routerA.push('/login');
    await routerA.isReady();

    const wrapperA = mount(LoginView, {
      global: { plugins: [createPinia(), routerA] },
    });

    await waitForText(wrapperA, 'Bos Cloud', 3000);
    expect(wrapperA.text()).toContain('Bos Cloud');
    expect(wrapperA.find('[data-testid="btn-restore-cloud"]').exists()).toBe(false);
    expect(wrapperA.text()).not.toContain('Pulihkan Akun dari Cloud');
    wrapperA.unmount();

    // Kasus B: HP baru + cloud kosong -> link buat akun owner tersedia
    await resetLocalState();
    const emptyCloud = createFakeCloudClient();
    supabaseSyncService.setCustomClient(emptyCloud.client);

    const routerB = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/login', component: LoginView },
        { path: '/setup-owner', component: { template: '<div>setup</div>' } },
        { path: '/', component: { template: '<div>home</div>' } },
      ],
    });
    await routerB.push('/login');
    await routerB.isReady();

    const wrapperB = mount(LoginView, {
      global: { plugins: [createPinia(), routerB] },
    });

    await waitFor(
      () => {
        expect(wrapperB.find('[data-testid="link-create-account"]').exists()).toBe(true);
      },
      { timeout: 3000, interval: 25 }
    );
    expect(wrapperB.find('[data-testid="btn-restore-cloud"]').exists()).toBe(false);
    wrapperB.unmount();
  });

  it('3.7 Sync gagal -> catat error log & jadwalkan retry backoff (10s -> 30s -> 60s), aplikasi lokal tetap jalan tanpa dialog', async () => {
    const failingCloud = createFakeCloudClient({ shouldFail: () => true });
    supabaseSyncService.setCustomClient(failingCloud.client);

    const owner = await authService.createOwner('Owner Lokal', '123456');
    const kasId = await accountService.addAccount({
      name: 'Kas Kecil',
      type: 'kas',
      initialBalance: 500_000,
    });
    const shiftId = await shiftService.openShift({
      userId: owner.id,
      kasAwalFisik: 500_000,
    });

    await supabaseSyncService.runBackgroundSync();
    expect(supabaseSyncService.getLastScheduledRetryDelayMs()).toBe(10_000);
    await supabaseSyncService.runBackgroundSync();
    expect(supabaseSyncService.getLastScheduledRetryDelayMs()).toBe(30_000);
    await supabaseSyncService.runBackgroundSync();
    expect(supabaseSyncService.getLastScheduledRetryDelayMs()).toBe(60_000);
    expect(supabaseSyncService.getErrorLogs().length).toBeGreaterThanOrEqual(3);

    // Transaksi lokal tetap berhasil penuh walau sync gagal terus
    const txId = await transactionService.addTransaction(
      {
        layanan: 'pemasukan_lain',
        nominal: 75_000,
        fee: 0,
        feePaidBy: 'cash',
        feeManualOverride: false,
        paymentMethod: 'tunai',
        date: Date.now(),
        paymentAccountId: kasId,
        note: 'Offline tetap aman',
      },
      { actorUserId: owner.id, shiftId }
    );
    expect((await db.transactions.get(txId))?.nominal).toBe(75_000);
  });

  it('3.8 UI Pengaturan, LoginView, dan App.vue bebas kartu/tombol/toggle/dialog sync', async () => {
    const cloud = createFakeCloudClient();
    supabaseSyncService.setCustomClient(cloud.client);

    const owner = await authService.createOwner('Owner UI', '123456');
    const pinia = createPinia();
    setActivePinia(pinia);
    const authStore = useAuthStore();
    const settingsStore = useSettingsStore();
    authStore.currentUser = owner;
    await settingsStore.loadSettings();

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div>home</div>' } },
        { path: '/settings', component: SettingsView },
        { path: '/login', component: LoginView },
        { path: '/setup-owner', component: { template: '<div>setup</div>' } },
        { path: '/users', component: { template: '<div>users</div>' } },
        { path: '/masters', component: { template: '<div>masters</div>' } },
        { path: '/accounts', component: { template: '<div>accounts</div>' } },
        { path: '/fee-rules', component: { template: '<div>fee-rules</div>' } },
        { path: '/customers', component: { template: '<div>customers</div>' } },
        { path: '/audit-logs', component: { template: '<div>audit-logs</div>' } },
        { path: '/transactions', component: { template: '<div>transactions</div>' } },
        { path: '/shifts', component: { template: '<div>shifts</div>' } },
      ],
    });
    await router.push('/settings');
    await router.isReady();

    const settingsWrapper = mount(SettingsView, {
      global: { plugins: [pinia, router] },
    });
    await flushPromises();
    const settingsText = settingsWrapper.text();
    expect(settingsText).not.toMatch(
      /Sinkronisasi Supabase|Sinkronkan Sekarang|Tarik Data dari Cloud|Test Koneksi|Sinkronisasi otomatis|cloudAutoSync/i
    );
    expect(settingsText).toContain(`Versi ${APP_VERSION} (Build ${APP_BUILD})`);
    settingsWrapper.unmount();

    const appWrapper = mount(App, {
      global: { plugins: [pinia, router] },
    });
    await flushPromises();
    expect(appWrapper.text()).not.toContain('Tarik Data Sekarang');
    expect(localStorage.getItem('buku_konter_sync_offered')).toBeNull();
    appWrapper.unmount();
  });

  it('3.9 Versi aplikasi & konstanta sinkron di b40 (version_code=40, version_name=0.2.0-b40)', () => {
    expect(APP_VERSION).toBe('0.2.0-b40');
    expect(APP_BUILD).toBe(40);
    expect(SYNC_TABLES.length).toBe(14);

    const pkgJson = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
    );
    const versionJson = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'version.json'), 'utf8')
    );
    expect(pkgJson.version).toBe('0.2.0');
    expect(versionJson.version_code).toBe(40);
    expect(versionJson.version_name).toBe('0.2.0-b40');
    expect(versionJson.min_apk_version_code).toBe(18);
    expect(versionJson.changelog).toBe(
      'Sinkronisasi otomatis di belakang layar (multi-HP aman, tanpa tombol)'
    );
  });

  it('Tugas 4: SearchableSelect compositionend tidak memilih saat query berakhiran spasi, dan tetap memilih saat Enter tanpa spasi', async () => {
    const wrapper = mount(SearchableSelect, {
      props: {
        modelValue: '',
        options: [
          { value: 'transfer', label: 'Transfer' },
          { value: 'tarik_tunai', label: 'Tarik Tunai' },
          { value: 'kas-1', label: 'Kas Kecil' },
          { value: 'kas-2', label: 'Kas Besar' },
        ],
        placeholder: '-- Pilih --',
        searchPlaceholder: 'Cari...',
      },
      attachTo: document.body,
    });

    await wrapper.find('.searchable-select-trigger').trigger('click');
    await flushPromises();
    const input = wrapper.find('.search-box-input');
    expect(input.exists()).toBe(true);

    // 1. User mengetik "bank " lalu keyboard virtual mengirim compositionend dengan spasi di akhir
    await input.trigger('keydown', { key: 'Unidentified', keyCode: 229 });
    await input.setValue('bank ');
    const spaceCompEvent = new CompositionEvent('compositionend', { data: 'bank ' });
    input.element.dispatchEvent(spaceCompEvent);
    await flushPromises();

    // Dropdown tetap terbuka dan tidak memilih
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    expect(wrapper.find('.search-box-input').exists()).toBe(true);

    // 2. Ketik "kas " + spasi -> tetap tidak memilih
    await input.trigger('keydown', { key: 'Unidentified', keyCode: 229 });
    await input.setValue('kas ');
    input.element.dispatchEvent(new CompositionEvent('compositionend', { data: 'kas ' }));
    await flushPromises();
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    expect(wrapper.find('.search-box-input').exists()).toBe(true);

    // 3. Lanjut ketik "kas kecil" + Enter/komposisi tanpa spasi akhir -> memilih Kas Kecil
    await input.trigger('keydown', { key: 'Unidentified', keyCode: 229 });
    await input.setValue('kas kecil');
    input.element.dispatchEvent(new CompositionEvent('compositionend', { data: 'kecil' }));
    await flushPromises();
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['kas-1']);

    // 4. Buka ulang dropdown: ketik "tra" lalu komposisi diakhiri Enter (keyCode 229 + compositionend tanpa trailing spasi)
    await wrapper.find('.searchable-select-trigger').trigger('click');
    await flushPromises();
    const input2 = wrapper.find('.search-box-input');
    await input2.trigger('keydown', { key: 'Unidentified', keyCode: 229 });
    await input2.setValue('tra');
    input2.element.dispatchEvent(new CompositionEvent('compositionend', { data: 'tra' }));
    await flushPromises();

    expect(wrapper.emitted('update:modelValue')?.[1]).toEqual(['transfer']);
    wrapper.unmount();
  });
});
